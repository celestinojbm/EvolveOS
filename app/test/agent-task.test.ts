/**
 * One task end to end, with a TEST ADAPTER instead of a real node: contract →
 * permission check → failure → recovery → verified, immutable result.
 *
 * Phase 0 has no agent runtime and this adds none: the adapter is a local
 * callback inside `runGuardedAgentInvocation`, the only invocation boundary.
 * Every step uses the existing single writers and the existing event types. No
 * Hermes, n8n or HomeLab node is contacted; nothing here proves they work.
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasActiveRole, startSession } from "../src/lib/auth.js";
import { validateEventConvention } from "../src/lib/audit-conventions.js";
import { fileDecisionRecord, getDecisionRecord, type DecisionRecordInput } from "../src/lib/dr.js";
import { canonicalize, verifyChainInDb } from "../src/lib/eventlog.js";
import {
  engageSystemStop,
  getSystemStopState,
  releaseSystemStop,
  runGuardedAgentInvocation,
  SystemStoppedError,
} from "../src/lib/stop.js";
import { approveDR, makeDR, runId, setupActors, type Actors } from "./helpers.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/evolveos";
const schema = JSON.parse(
  readFileSync(new URL("../../schemas/task-contract.schema.json", import.meta.url), "utf8"),
) as object;
const validContract = new Ajv2020({ strict: false }).compile(schema);

type Contract = ReturnType<typeof contract>;
const contract = (issuer: string) => ({
  id: "TC-2027-900",
  issuer,
  acceptor: "VALIDATOR",
  status: "accepted",
  body: {
    objective: "Count the rows of a synthetic sheet and recommend whether to proceed.",
    constraints: ["Synthetic data only"],
    envelope_slice: {
      spend_cap: 0,
      tool_allowlist: ["sheet-count"],
      data_classes: ["C0"],
      action_types: ["analysis", "document"],
      reversibility_ceiling: "R1",
    },
    deadline: "2027-02-12T18:00:00Z",
    acceptance_criteria: ["The count matches an independent count of the same input"],
    escalation_path: [issuer],
  },
});
const INPUT = ["a", "b", "", "c", "d"];

/** Stand-in for a worker node. `off` is a node that does not answer. */
class TestNode {
  off = false;
  calls = 0;
  run(tool: string, rows: string[]): { count: number } {
    this.calls += 1;
    if (this.off) throw new Error("node-unreachable");
    if (tool !== "sheet-count") throw new Error(`unknown tool ${tool}`);
    return { count: rows.filter(Boolean).length };
  }
}

/** The envelope is checked BEFORE the node is reached. */
async function runTask(client: pg.Client, task: Contract, node: TestNode, tool: string, rows: string[]) {
  if (!validContract(task)) throw new Error("invalid task contract");
  if (!(await hasActiveRole(client, task.issuer, "operator"))) throw new Error("issuer is not an operator");
  if (!task.body.envelope_slice.tool_allowlist.includes(tool)) throw new Error("tool outside the envelope");
  return runGuardedAgentInvocation(client, () => node.run(tool, rows));
}

describe("one task from request to verified result", () => {
  let client: pg.Client;
  let actors: Actors;
  let session: string;

  beforeAll(async () => {
    client = new pg.Client({ connectionString: DATABASE_URL });
    await client.connect();
    actors = await setupActors(client, "task");
    const { grantRole } = await import("../src/lib/auth.js");
    await grantRole(client, { userId: actors.proposer, role: "operator", grantedBy: "admin" });
    session = (await startSession(client, { userId: actors.approver })).id;
  });
  afterAll(async () => {
    if ((await getSystemStopState(client)).isStopped) {
      await releaseSystemStop(client, { actorId: actors.approver, sessionId: session, rationale: "test cleanup" });
    }
    await client.end();
  });

  const drCount = async () =>
    Number((await client.query("SELECT count(*) n FROM decision_records WHERE filed_by = $1", [actors.proposer])).rows[0].n);

  it("refuses what the contract does not allow, without reaching the node", async () => {
    const node = new TestNode();
    const task = contract(actors.proposer);
    await expect(runTask(client, task, node, "send-email", INPUT)).rejects.toThrow("outside the envelope");
    await expect(runTask(client, contract(actors.approver), node, "sheet-count", INPUT)).rejects.toThrow("not an operator");
    await expect(runTask(client, { ...task, id: "x" }, node, "sheet-count", INPUT)).rejects.toThrow("invalid task contract");
    expect(node.calls).toBe(0);
  });

  it("fails cleanly, stops, recovers, and files one verified result", async () => {
    const node = new TestNode();
    const task = contract(actors.proposer);
    const before = await drCount();

    // 1. The node is off: the error surfaces and nothing is left half done.
    node.off = true;
    await expect(runTask(client, task, node, "sheet-count", INPUT)).rejects.toThrow("node-unreachable");
    expect(await drCount()).toBe(before);

    // 2. A human stops the system: the node is not even called.
    await engageSystemStop(client, { actorId: actors.approver, sessionId: session, reason: "test node down" });
    node.off = false;
    const calls = node.calls;
    await expect(runTask(client, task, node, "sheet-count", INPUT)).rejects.toBeInstanceOf(SystemStoppedError);
    expect(node.calls).toBe(calls);

    // 3. The approver restarts it and the same task finishes.
    await releaseSystemStop(client, { actorId: actors.approver, sessionId: session, rationale: "test node back" });
    const result = await runTask(client, task, node, "sheet-count", INPUT);

    // 4. The acceptance criterion is checked independently of the node.
    let independent = 0;
    for (const row of INPUT) if (row !== "") independent += 1;
    expect(result.count).toBe(independent);

    // 5. The result is filed once, bound to the exact contract, and approved by someone else.
    const taskDigest = createHash("sha256").update(canonicalize(task)).digest("hex");
    const doc = makeDR({ gateId: "G-03", proposer: actors.proposer, approver: actors.approver, reversibility: "R1" });
    doc.title = `Result of ${task.id} (${runId})`;
    doc.decision = `Counted ${result.count} rows. Contract sha256 ${taskDigest}. Test adapter, synthetic data.`;
    const filed = await fileDecisionRecord(client, { document: doc as DecisionRecordInput, filedBy: actors.proposer });
    await approveDR(client, actors, { drId: filed.id, digest: filed.digest });
    expect(await drCount()).toBe(before + 1);

    // 6. After a "restart" (a new connection) the record still verifies and the log tells the story in order.
    const fresh = new pg.Client({ connectionString: DATABASE_URL });
    await fresh.connect();
    try {
      expect((await getDecisionRecord(fresh, filed.id))?.document.decision).toContain(taskDigest);
      expect((await verifyChainInDb(fresh)).ok).toBe(true);
      const { rows } = await fresh.query(
        "SELECT * FROM events WHERE actor_id = ANY($1) AND event_type = ANY($2) ORDER BY seq",
        [[actors.proposer, actors.approver], ["system.stop_engaged", "system.stop_released", "decision_record.filed", "approval.recorded"]],
      );
      expect(rows.map((r) => r.event_type)).toEqual([
        "system.stop_engaged",
        "system.stop_released",
        "decision_record.filed",
        "approval.recorded",
      ]);
      for (const row of rows) {
        const record = { ...row, seq: undefined, timestamp: new Date(row.timestamp).toISOString() };
        expect(validateEventConvention(record)).toEqual([]);
      }
    } finally {
      await fresh.end();
    }
  });
});
