import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAppServerClient } from "../src/codex/appServerClient.js";
import { JsonRpcStdioTransport } from "../src/codex/jsonRpcTransport.js";
import { CodexSessionManager } from "../src/codex/sessionManager.js";
import { processAgyHookEvent } from "../src/hooks/agyHook.js";
import { BridgeCore } from "../src/server/bridgeCore.js";
import { StateStore } from "../src/shared/stateStore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_BUNDLE_PATH = path.resolve(__dirname, "..", "dist", "hoshi-flow-hook.mjs");

const MOCK_CODEX_SCRIPT = `
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let threadSeq = 1;
let turnSeq = 1;
const threads = new Map();

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock-codex/0.3", codexHome: "/tmp", platformFamily: "windows", platformOs: "windows" } });
    return;
  }
  if (msg.method === "thread/list") {
    send({ id: msg.id, result: { data: Array.from(threads.values()), nextCursor: null } });
    return;
  }
  if (msg.method === "thread/loaded/list" || msg.method === "model/list") {
    send({ id: msg.id, result: { data: [], nextCursor: null } });
    return;
  }
  if (msg.method === "thread/start") {
    const id = "00000000-0000-4000-8000-00000000000" + (threadSeq++);
    const thread = {
      id,
      preview: "mock",
      ephemeral: Boolean(msg.params?.ephemeral),
      modelProvider: "openai",
      createdAt: Math.floor(Date.now() / 1000),
      updatedAt: Math.floor(Date.now() / 1000),
      status: { type: "idle" },
      path: null,
      cwd: msg.params?.cwd || "/workspace",
      cliVersion: "0.173.0",
      source: "appServer",
      name: null,
      turns: [],
    };
    threads.set(id, thread);
    send({
      id: msg.id,
      result: {
        thread,
        model: msg.params?.model || "gpt-6.2-sol",
        modelProvider: "openai",
        cwd: thread.cwd,
        approvalPolicy: "on-request",
        sandbox: { type: "workspaceWrite" },
        reasoningEffort: "high",
      },
    });
    return;
  }
  if (msg.method === "thread/resume") {
    const id = msg.params.threadId;
    const thread = threads.get(id) || {
      id,
      preview: "resumed",
      ephemeral: false,
      modelProvider: "openai",
      createdAt: Math.floor(Date.now() / 1000),
      updatedAt: Math.floor(Date.now() / 1000),
      status: { type: "idle" },
      path: null,
      cwd: "/workspace",
      cliVersion: "0.173.0",
      source: "appServer",
      name: null,
      turns: [],
    };
    threads.set(id, thread);
    send({
      id: msg.id,
      result: {
        thread,
        model: msg.params?.model || "gpt-6.2-sol",
        modelProvider: "openai",
        cwd: thread.cwd,
        approvalPolicy: "on-request",
        sandbox: { type: "workspaceWrite" },
        reasoningEffort: "high",
      },
    });
    return;
  }
  if (msg.method === "turn/start") {
    const turnId = "turn_" + (turnSeq++);
    const promptText = msg.params?.input?.[0]?.text || "";
    const threadId = msg.params.threadId;
    send({ id: msg.id, result: { turn: { id: turnId, items: [], status: "inProgress", error: null } } });
    setTimeout(() => {
      send({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: { type: "agentMessage", id: "item_" + turnId, text: "ACK: " + promptText.slice(0, 120) },
        },
      });
      send({
        method: "turn/completed",
        params: {
          threadId,
          turn: { id: turnId, items: [], status: "completed", error: null },
        },
      });
    }, 20);
    return;
  }
  if (msg.id !== undefined) {
    send({ id: msg.id, result: {} });
  }
});
`;

const tmpDirs: string[] = [];

function createTestCore(): { dir: string; store: StateStore; manager: CodexSessionManager; core: BridgeCore } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-peer-"));
  tmpDirs.push(dir);
  const store = new StateStore(dir);
  const client = new CodexAppServerClient({
    binaryPath: process.execPath,
    transportFactory: () =>
      new JsonRpcStdioTransport({
        command: process.execPath,
        args: ["-e", MOCK_CODEX_SCRIPT],
      }),
  });
  const manager = new CodexSessionManager(client, store, dir);
  const core = new BridgeCore(manager, { env: {} });
  return { dir, store, manager, core };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Same-Origin Peer Bus & Multi-Agent Workflow Engine", () => {
  it("routes AGY <-> AGY peer messages, wakes long-poll waiters, and tracks per-recipient read state", async () => {
    const { manager, core } = createTestCore();
    const convA = "11111111-1111-4111-8111-111111111111";
    const convB = "22222222-2222-4222-8222-222222222222";
    const convC = "33333333-3333-4333-8333-333333333333";

    try {
      // Start a waiter for convB before convA sends a message.
      const waiterPromise = core.getPeerMessages({
        sessionRef: `agy:${convB}`,
        unreadOnly: true,
        waitSeconds: 5,
      });

      await new Promise((r) => setTimeout(r, 80));

      const sent = await core.sendPeerMessage({
        fromSession: `agy:${convA}`,
        to: `agy:${convB}`,
        kind: "task",
        title: "Sync schema review",
        message: "Please review the peer message schema in types.ts",
        files: ["src/shared/types.ts"],
      });

      expect(sent.ok).toBe(true);
      expect(sent.delivery).toBe("queued_for_agy");
      expect(sent.targetPeer).toBe(`agy:${convB}`);

      const waited = await waiterPromise;
      expect(waited.timedOutWait).toBe(false);
      expect(waited.messages).toHaveLength(1);
      expect(waited.messages[0].from).toBe(`agy:${convA}`);
      expect(waited.messages[0].title).toBe("Sync schema review");

      // Broadcast message should be readable independently by both convB and convC.
      const bc = await core.sendPeerMessage({
        fromSession: `agy:${convA}`,
        to: "broadcast",
        kind: "sync",
        title: "Milestone 1 ready",
        message: "Shared types are green.",
      });
      expect(bc.delivery).toBe("broadcast_queued");

      // convB acknowledges up to bc.seq; convC must still see the broadcast unread.
      const ackB = await core.getPeerMessages({
        sessionRef: `agy:${convB}`,
        ackUpToSeq: bc.message.seq,
        unreadOnly: true,
      });
      expect(ackB.ackedCount).toBe(2);
      expect(ackB.messages).toHaveLength(0);

      const readC = await core.getPeerMessages({
        sessionRef: `agy:${convC}`,
        unreadOnly: true,
      });
      expect(readC.messages.some((m) => m.id === bc.message.id)).toBe(true);
    } finally {
      await manager.close();
    }
  });

  it("dispatches Codex <-> Codex peer messages live via send_peer_message", async () => {
    const { manager, core } = createTestCore();
    try {
      const sent = await core.sendPeerMessage({
        fromSession: "codex:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        to: "review",
        kind: "task",
        title: "Peer review request",
        message: "Inspect recent diff for lock handling.",
        waitSeconds: 3,
      });

      expect(sent.ok).toBe(true);
      expect(sent.delivery).toBe("delivered_live");
      expect(sent.targetPeer).toMatch(/^codex:/);
      expect(sent.sendResult?.reply?.replyText).toContain("Peer review request");
    } finally {
      await manager.close();
    }
  });

  it("enforces workflow DAG dependencies, dispatches with upstream context, and auto-notifies unblocked assignees", async () => {
    const { manager, core } = createTestCore();
    const ownerAgy = "44444444-4444-4444-8444-444444444444";
    const reviewerAgy = "55555555-5555-4555-8555-555555555555";

    try {
      const created = await core.createWorkflow({
        title: "Implement Peer Bus",
        goal: "Enable AGY <-> AGY messaging and stateful workflows",
        template: "feature_dev",
        owner: `agy:${ownerAgy}`,
      });

      expect(created.ok).toBe(true);
      expect(created.workflow.tasks.map((t) => t.taskId)).toEqual([
        "plan",
        "implement",
        "review",
        "test",
        "finalize",
      ]);
      expect(created.readyTaskIds).toEqual(["plan"]);

      // Dispatching "implement" while "plan" is still pending must fail unless force=true.
      await expect(
        core.dispatchWorkflowTask({
          workflowId: created.workflow.workflowId,
          taskId: "implement",
        }),
      ).rejects.toThrow(/incomplete dependencies: plan/i);

      // Assign an AGY peer to "review" to verify automatic unblock notification later.
      await core.updateWorkflowTask({
        workflowId: created.workflow.workflowId,
        taskId: "review",
        assignee: `agy:${reviewerAgy}`,
      });

      // Mark "plan" done -> unblocks "implement".
      const afterPlan = await core.updateWorkflowTask({
        workflowId: created.workflow.workflowId,
        taskId: "plan",
        status: "done",
        resultSummary: "Designed PeerMessage and WorkflowRun schemas.",
        files: ["src/shared/types.ts"],
        updatedBy: `agy:${ownerAgy}`,
      });
      expect(afterPlan.newlyUnblockedTaskIds).toEqual(["implement"]);

      // Now dispatch "implement" -> goes live to Codex dev role with upstream plan summary.
      const dispatched = await core.dispatchWorkflowTask({
        workflowId: created.workflow.workflowId,
        taskId: "implement",
        waitSeconds: 3,
      });
      expect(dispatched.task.status).toBe("in_progress");
      expect(dispatched.dispatchResult.delivery).toBe("delivered_live");
      expect(dispatched.dispatchResult.message.message).toContain(
        "Designed PeerMessage and WorkflowRun schemas.",
      );
      expect(dispatched.dispatchResult.message.files).toContain("src/shared/types.ts");

      // Mark "implement" done -> unblocks "review" and "test" and notifies reviewerAgy directly!
      const afterImpl = await core.updateWorkflowTask({
        workflowId: created.workflow.workflowId,
        taskId: "implement",
        status: "done",
        resultSummary: "Implemented peer bus and workflow engine.",
        files: ["src/server/bridgeCore.ts"],
        updatedBy: dispatched.dispatchResult.targetPeer,
      });
      expect(afterImpl.newlyUnblockedTaskIds).toEqual(expect.arrayContaining(["review", "test"]));

      const reviewerMail = await core.getPeerMessages({
        sessionRef: `agy:${reviewerAgy}`,
        unreadOnly: true,
      });
      expect(
        reviewerMail.messages.some(
          (m) => m.to === `agy:${reviewerAgy}` && m.taskId === "review" && m.kind === "sync",
        ),
      ).toBe(true);

      // Finish remaining tasks -> workflow auto-completes.
      await core.updateWorkflowTask({ workflowId: created.workflow.workflowId, taskId: "review", status: "done" });
      await core.updateWorkflowTask({ workflowId: created.workflow.workflowId, taskId: "test", status: "done" });
      const finalRes = await core.updateWorkflowTask({
        workflowId: created.workflow.workflowId,
        taskId: "finalize",
        status: "done",
      });
      expect(finalRes.workflow.status).toBe("completed");
      expect(finalRes.progressPct).toBe(100);
    } finally {
      await manager.close();
    }
  });

  it("cleans up archived workflow peers/messages, expires stale pending questions, and tracks session inbox read state", async () => {
    const { store, manager, core } = createTestCore();
    const ownerAgy = "abababab-abab-4bab-8bab-abababababab";

    try {
      // 1. Archiving a workflow must strip workflowIds from peers and close queued workflow messages.
      const wf = await core.createWorkflow({
        title: "Temporary Workflow",
        goal: "Verify archive cleanup",
        owner: `agy:${ownerAgy}`,
      });
      expect(store.readState().peers[`agy:${ownerAgy}`]?.workflowIds).toContain(
        wf.workflow.workflowId,
      );

      await core.updateWorkflowTask({
        workflowId: wf.workflow.workflowId,
        taskId: "",
        workflowStatus: "archived",
      });
      expect(store.readState().peers[`agy:${ownerAgy}`]?.workflowIds).toBeUndefined();
      const remainingUnread = store.listPeerMessages({
        workflowId: wf.workflow.workflowId,
        unreadOnly: true,
      }).messages;
      expect(remainingUnread).toHaveLength(0);

      // 2. Stale pending questions (>24h) auto-expire on listPendingRequests.
      store.savePendingQuestion({
        requestId: "req_stale_old",
        sessionId: "00000000-0000-4000-8000-000000000099",
        kind: "orchestrator_question",
        source: "dynamic_tool",
        summary: "Old question from 3 days ago",
        payload: { question: "Old?" },
        createdAt: new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString(),
        status: "pending",
      });
      expect(manager.listPendingRequests()).toHaveLength(0);
      expect(store.getPendingQuestion("req_stale_old")?.status).toBe("timed_out");

      // 3. Session-scoped dismissal & inbox read tracking work cleanly.
      const sid = "00000000-0000-4000-8000-000000000088";
      store.savePendingQuestion({
        requestId: "req_active_session",
        sessionId: sid,
        kind: "orchestrator_question",
        source: "reverse_mcp",
        summary: "Fresh question",
        payload: { question: "Fresh?" },
        createdAt: new Date().toISOString(),
        status: "pending",
      });
      store.appendMessage({
        direction: "codex_to_agy",
        source: "dynamic_tool",
        fromSessionId: sid,
        kind: "finding",
        title: "Review finding",
        message: "Sample finding",
      });
      expect(store.listMessages({ unreadOnly: true }).messages).toHaveLength(1);
      expect(store.dismissPendingQuestionsForSession(sid)).toBe(1);
      expect(store.markSessionMessagesRead(sid)).toBe(1);
      expect(store.listMessages({ unreadOnly: true }).messages).toHaveLength(0);
      expect(manager.listPendingRequests(sid)).toHaveLength(0);
    } finally {
      await manager.close();
    }
  });
});

describe("Antigravity Lifecycle Hook (SessionStart / PreInvocation / Stop)", () => {
  it("registers AGY peer, injects queued messages once, and guards Stop continuation", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-hook-"));
    tmpDirs.push(dir);
    const store = new StateStore(dir);
    const convId = "66666666-6666-4666-8666-666666666666";

    // 1. SessionStart registers peer and injects canonical ID.
    const startOut = processAgyHookEvent(
      {
        hookEventName: "SessionStart",
        conversationId: convId,
        cwd: "/workspace/demo",
      },
      store,
    );
    expect(Array.isArray(startOut.injectSteps)).toBe(true);
    const startText = JSON.stringify(startOut.injectSteps);
    expect(startText).toContain(`agy:${convId}`);
    expect(store.readState().peers[`agy:${convId}`]?.cwd).toBe("/workspace/demo");

    // 2. PreInvocation with no queued mail returns {}.
    const emptyPre = processAgyHookEvent(
      { hookEventName: "PreInvocation", conversationId: convId },
      store,
    );
    expect(emptyPre).toEqual({});

    // 3. Queue a peer message -> PreInvocation claims and injects it ONCE.
    store.appendPeerMessage({
      from: "agy:77777777-7777-4777-8777-777777777777",
      to: `agy:${convId}`,
      kind: "message",
      priority: "normal",
      title: "Hello from sibling AGY",
      message: "Backend API contract is finalized.",
    });

    const firstPre = processAgyHookEvent(
      { hookEventName: "PreInvocation", conversationId: convId },
      store,
    );
    const firstSteps = firstPre.injectSteps as Array<{
      systemMessage: { systemMessage: string };
    }>;
    expect(firstSteps).toHaveLength(1);
    expect(firstSteps[0].systemMessage.systemMessage).toContain("Hello from sibling AGY");
    expect(Object.keys(firstSteps[0].systemMessage)).toEqual(["systemMessage"]);

    // Second PreInvocation must not re-deliver the same message.
    const secondPre = processAgyHookEvent(
      { hookEventName: "PreInvocation", conversationId: convId },
      store,
    );
    expect(secondPre).toEqual({});

    // 4. Stop hook ignores normal-priority mail, continues ONCE on high-priority task, and respects continuationActive & cancellation.
    store.appendPeerMessage({
      from: "agy:77777777-7777-4777-8777-777777777777",
      to: `agy:${convId}`,
      kind: "message",
      priority: "normal",
      title: "Low priority FYI",
      message: "Just FYI.",
    });
    expect(
      processAgyHookEvent(
        {
          hookEventName: "Stop",
          conversationId: convId,
          terminationReason: "NO_TOOL_CALL",
          continuationActive: false,
        },
        store,
      ),
    ).toEqual({});

    store.appendPeerMessage({
      from: "codex:88888888-8888-4888-8888-888888888888",
      to: `agy:${convId}`,
      kind: "task",
      priority: "high",
      title: "Urgent review blocker",
      message: "Need architectural confirmation before merge.",
    });

    // Guard: USER_CANCELED must never continue.
    expect(
      processAgyHookEvent(
        {
          hookEventName: "Stop",
          conversationId: convId,
          terminationReason: "USER_CANCELED",
          continuationActive: false,
        },
        store,
      ),
    ).toEqual({});

    // Guard: continuationActive === true must never loop.
    expect(
      processAgyHookEvent(
        {
          hookEventName: "Stop",
          conversationId: convId,
          terminationReason: "NO_TOOL_CALL",
          continuationActive: true,
        },
        store,
      ),
    ).toEqual({});

    // Valid Stop continuation claims urgent task and asks agent to continue once.
    const stopContinue = processAgyHookEvent(
      {
        hookEventName: "Stop",
        conversationId: convId,
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
      },
      store,
    );
    expect(stopContinue.decision).toBe("continue");
    expect(String(stopContinue.reason)).toContain("Urgent review blocker");
  });

  it("executes bundled dist/hoshi-flow-hook.mjs cleanly via stdin/stdout when built", () => {
    if (!fs.existsSync(HOOK_BUNDLE_PATH)) {
      return;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-hook-bin-"));
    tmpDirs.push(dir);
    const store = new StateStore(dir);
    const convId = "99999999-9999-4999-8999-999999999999";

    store.appendPeerMessage({
      from: "agy:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      to: `agy:${convId}`,
      kind: "sync",
      priority: "high",
      title: "CLI Hook Delivery Check",
      message: "Verified end-to-end subprocess hook.",
    });

    const stdout = execFileSync(process.execPath, [HOOK_BUNDLE_PATH], {
      input: JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: convId,
      }),
      env: { ...process.env, HOSHI_FLOW_DATA_DIR: dir },
      encoding: "utf8",
      timeout: 5000,
    });
    const parsed = JSON.parse(stdout) as { injectSteps?: unknown[] };
    expect(Array.isArray(parsed.injectSteps)).toBe(true);
    expect(stdout).toContain("CLI Hook Delivery Check");

    // Malformed stdin must fail-safe to {} with exit code 0.
    const safeOut = execFileSync(process.execPath, [HOOK_BUNDLE_PATH], {
      input: "{not-valid-json",
      env: { ...process.env, HOSHI_FLOW_DATA_DIR: dir },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(JSON.parse(safeOut)).toEqual({});
  });
});
