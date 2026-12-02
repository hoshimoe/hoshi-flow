import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAppServerClient } from "../src/codex/appServerClient.js";
import { JsonRpcStdioTransport } from "../src/codex/jsonRpcTransport.js";
import { CodexSessionManager } from "../src/codex/sessionManager.js";
import { StateStore } from "../src/shared/stateStore.js";

const MOCK_APP_SERVER_SCRIPT = `
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let threadCounter = 0;
let turnCounter = 0;
const threads = new Map();
const pendingClientReplies = new Map();
const unsubscribedIds = [];

function askClient(id, method, params) {
  return new Promise((resolve) => {
    pendingClientReplies.set(id, resolve);
    send({ id, method, params });
  });
}

rl.on("line", async (line) => {
  const msg = JSON.parse(line);

  // Incoming response to a server-initiated request
  if (msg.id !== undefined && msg.method === undefined) {
    const waiter = pendingClientReplies.get(msg.id);
    if (waiter) {
      pendingClientReplies.delete(msg.id);
      waiter(msg);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock-codex/0.171", codexHome: "/tmp", platformFamily: "windows", platformOs: "windows" } });
    return;
  }
  if (msg.method === "initialized") return;

  if (msg.method === "thread/list") {
    const wantArchived = Boolean(msg.params && msg.params.archived);
    const list = Array.from(threads.values())
      .filter((t) => Boolean(t.archived) === wantArchived)
      .map((t) => ({
        id: t.id, name: t.name, preview: t.preview, cwd: t.cwd, model: t.model,
        modelProvider: "openai", createdAt: 1700000000, updatedAt: 1700000001,
        status: { type: t.loaded ? "idle" : "notLoaded" }, source: "appServer",
      }));
    send({ id: msg.id, result: { data: list, nextCursor: null } });
    return;
  }

  if (msg.method === "thread/loaded/list") {
    const ids = Array.from(threads.values()).filter((t) => t.loaded).map((t) => t.id);
    send({ id: msg.id, result: { data: ids, nextCursor: null } });
    return;
  }

  if (msg.method === "model/list") {
    send({
      id: msg.id,
      result: {
        data: [
          {
            id: "gpt-6.2-sol",
            model: "gpt-6.2-sol",
            displayName: "gpt-6.2-sol",
            isDefault: true,
            defaultReasoningEffort: "high",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          },
          {
            id: "gpt-6-astra",
            model: "gpt-6-astra",
            displayName: "gpt-6-astra",
            isDefault: false,
            defaultReasoningEffort: "high",
            supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "xhigh" }],
          },
        ],
        nextCursor: null,
      },
    });
    return;
  }

  if (msg.method === "thread/start") {
    const id = "thr_0000" + (++threadCounter);
    const t = {
      id,
      name: null,
      preview: "",
      cwd: msg.params.cwd || "/workspace/demo",
      model: msg.params.model || "gpt-6.2-sol",
      sandbox: msg.params.sandbox || "workspace-write",
      dynamicTools: msg.params.dynamicTools || [],
      loaded: true,
      archived: false,
      activeTurnId: null,
    };
    threads.set(id, t);
    send({ id: msg.id, result: { thread: { ...t, modelProvider: "openai", createdAt: 1700000000, updatedAt: 1700000000, status: { type: "idle" }, source: "appServer" }, model: t.model, cwd: t.cwd } });
    return;
  }

  if (msg.method === "thread/unsubscribe") {
    const t = threads.get(msg.params.threadId);
    if (t) t.loaded = false;
    unsubscribedIds.push(msg.params.threadId);
    send({ id: msg.id, result: { status: "unsubscribed" } });
    return;
  }

  if (msg.method === "thread/archive") {
    const t = threads.get(msg.params.threadId);
    if (t) {
      t.archived = true;
      t.loaded = false;
    }
    send({ id: msg.id, result: {} });
    return;
  }

  if (msg.method === "thread/unarchive") {
    const t = threads.get(msg.params.threadId);
    if (t) t.archived = false;
    send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
    return;
  }

  if (msg.method === "thread/name/set") {
    const t = threads.get(msg.params.threadId);
    if (t) t.name = msg.params.name;
    send({ id: msg.id, result: {} });
    return;
  }

  if (msg.method === "thread/resume") {
    const t = threads.get(msg.params.threadId);
    if (t) t.loaded = true;
    send({ id: msg.id, result: { thread: { id: msg.params.threadId, name: t?.name || null, preview: "", cwd: t?.cwd || "/workspace/demo", model: t?.model || "gpt-6.2-sol", modelProvider: "openai", createdAt: 1700000000, updatedAt: 1700000000, status: { type: "idle" }, source: "appServer" }, model: t?.model || "gpt-6.2-sol", cwd: t?.cwd || "/workspace/demo" } });
    return;
  }

  if (msg.method === "turn/start") {
    const threadId = msg.params.threadId;
    const text = msg.params.input?.[0]?.text || "";
    const turnId = "turn_" + (++turnCounter);
    const t = threads.get(threadId);
    if (t) t.activeTurnId = turnId;
    send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [], error: null, startedAt: 1700000000, completedAt: null, durationMs: null } } });
    send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", items: [] } } });

    if (text.includes("LONG_TURN")) {
      send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "item_1", delta: "Working..." } });
      return;
    }

    if (text.includes("ASK_ORCHESTRATOR")) {
      setTimeout(async () => {
        const res = await askClient("srv_ask_1", "item/tool/call", {
          threadId,
          turnId,
          callId: "call_1",
          namespace: null,
          tool: "ask_orchestrator",
          arguments: { question: "Use SQLite or JSON?", options: ["SQLite", "JSON"], wait_seconds: 10 },
        });
        const parsed = JSON.parse(res.result.contentItems[0].text);
        const finalMsg = "Orchestrator decided: " + parsed.reply;
        send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "item_ask", text: finalMsg } } });
        if (t) t.activeTurnId = null;
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
      }, 20);
      return;
    }

    if (text.includes("NEED_APPROVAL")) {
      setTimeout(async () => {
        const res = await askClient("srv_app_1", "item/commandExecution/requestApproval", {
          threadId,
          turnId,
          itemId: "cmd_1",
          command: "npm test",
        });
        const finalMsg = "Approval outcome: " + res.result.decision;
        send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "item_app", text: finalMsg } } });
        if (t) t.activeTurnId = null;
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
      }, 20);
      return;
    }

    setTimeout(async () => {
      await askClient("srv_notify_1", "item/tool/call", {
        threadId,
        turnId,
        callId: "call_notify",
        namespace: null,
        tool: "notify_orchestrator",
        arguments: { kind: "progress", title: "Halfway", message: "Processed: " + text },
      });
      send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "item_1", delta: "Done: " } });
      send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "item_1", delta: text } });
      send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "item_1", text: "Done: " + text } } });
      if (t) t.activeTurnId = null;
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
    }, 20);
    return;
  }

  if (msg.method === "turn/steer") {
    const threadId = msg.params.threadId;
    const expectedTurnId = msg.params.expectedTurnId;
    const text = msg.params.input?.[0]?.text || "";
    const t = threads.get(threadId);
    if (!t || t.activeTurnId !== expectedTurnId) {
      send({ id: msg.id, error: { code: -32000, message: "No active turn matching expectedTurnId" } });
      return;
    }
    send({ id: msg.id, result: { turnId: expectedTurnId } });
    setTimeout(() => {
      send({ method: "item/completed", params: { threadId, turnId: expectedTurnId, item: { type: "agentMessage", id: "item_steer", text: "Steered: " + text } } });
      t.activeTurnId = null;
      send({ method: "turn/completed", params: { threadId, turn: { id: expectedTurnId, status: "completed", items: [], error: null } } });
    }, 20);
    return;
  }

  if (msg.method === "review/start") {
    const threadId = msg.params.threadId;
    const turnId = "turn_" + (++turnCounter);
    send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
    setTimeout(() => {
      send({ method: "item/completed", params: { threadId, turnId, item: { type: "exitedReviewMode", id: "rev_1", review: "LGTM with 1 minor note" } } });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
    }, 20);
    return;
  }

  send({ id: msg.id, result: {} });
});
`;

const tmpDirs: string[] = [];

function createTestHarness(idleUnsubscribeMs = 1500) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-bridge-sm-"));
  tmpDirs.push(dir);
  const store = new StateStore(dir);
  const client = new CodexAppServerClient({
    binaryPath: process.execPath,
    transportFactory: () =>
      new JsonRpcStdioTransport({
        command: process.execPath,
        args: ["-e", MOCK_APP_SERVER_SCRIPT],
        defaultTimeoutMs: 5000,
      }),
  });
  const manager = new CodexSessionManager(client, store, "/workspace/demo", {
    idleUnsubscribeMs,
  });
  return { store, client, manager };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("CodexSessionManager", () => {
  it("starts role-bound dev session, receives dynamicTools notify_orchestrator, and returns completed reply", async () => {
    const { manager, store } = createTestHarness();
    try {
      const sent = await manager.sendMessage({
        role: "dev",
        message: "Implement feature X",
        waitSeconds: 5,
      });
      expect(sent.action).toBe("started");
      expect(sent.model).toBe("gpt-6.2-sol");
      expect(sent.sandbox).toBe("workspace-write");
      expect(sent.reply?.turnStatus).toBe("completed");
      expect(sent.reply?.replyText).toBe("Done: Implement feature X");
      expect(store.getRoleBinding("dev")).toBe(sent.sessionId);

      const { messages } = store.listMessages({ sessionId: sent.sessionId });
      expect(messages.some((m) => m.title === "Halfway" && m.source === "dynamic_tool")).toBe(true);
    } finally {
      await manager.close();
    }
  });

  it("auto-steers an active turn via turn/steer with expectedTurnId", async () => {
    const { manager } = createTestHarness();
    try {
      const first = await manager.sendMessage({
        role: "test",
        message: "LONG_TURN run full suite",
        waitSeconds: 0,
      });
      expect(first.action).toBe("started");

      const steered = await manager.sendMessage({
        role: "test",
        message: "Focus on unit tests only",
        waitSeconds: 5,
      });
      expect(steered.action).toBe("steered");
      expect(steered.sessionId).toBe(first.sessionId);
      expect(steered.reply?.replyText).toBe("Steered: Focus on unit tests only");
    } finally {
      await manager.close();
    }
  });

  it("handles blocking ask_orchestrator and command approval round-trips", async () => {
    const { manager } = createTestHarness();
    try {
      const askSent = await manager.sendMessage({
        role: "dev",
        message: "ASK_ORCHESTRATOR",
        waitSeconds: 0,
      });

      // Wait for ask_orchestrator pending request to wake getReply
      const mid = await manager.getReply({ sessionId: askSent.sessionId, waitSeconds: 5 });
      expect(mid.pendingRequests).toHaveLength(1);
      expect(mid.pendingRequests[0].kind).toBe("orchestrator_question");

      const ansRes = manager.respondCodexRequest({
        requestId: mid.pendingRequests[0].requestId,
        reply: "Use JSON atomic store",
      });
      expect(ansRes.ok).toBe(true);
      expect(ansRes.deliveredLive).toBe(true);

      const finalAsk = await manager.getReply({ sessionId: askSent.sessionId, waitSeconds: 5 });
      expect(finalAsk.turnStatus).toBe("completed");
      expect(finalAsk.replyText).toContain("Use JSON atomic store");

      // Command approval round-trip
      await manager.sendMessage({
        sessionId: askSent.sessionId,
        message: "NEED_APPROVAL",
        waitSeconds: 0,
      });
      const pendingApproval = await manager.getReply({
        sessionId: askSent.sessionId,
        waitSeconds: 5,
      });
      expect(pendingApproval.pendingRequests).toHaveLength(1);
      expect(pendingApproval.pendingRequests[0].kind).toBe("command_approval");

      manager.respondCodexRequest({
        requestId: pendingApproval.pendingRequests[0].requestId,
        decision: "accept",
      });
      const finalApproval = await manager.getReply({
        sessionId: askSent.sessionId,
        waitSeconds: 5,
      });
      expect(finalApproval.replyText).toBe("Approval outcome: accept");
    } finally {
      await manager.close();
    }
  });

  it("supports native review/start on read-only gpt-6.2-astra review sessions", async () => {
    const { manager } = createTestHarness();
    try {
      const rev = await manager.sendMessage({
        role: "review",
        mode: "review",
        message: "Check concurrency bugs",
        waitSeconds: 5,
      });
      expect(rev.action).toBe("review_started");
      expect(rev.model).toBe("gpt-6.2-astra");
      expect(rev.effort).toBe("xhigh");
      expect(rev.sandbox).toBe("read-only");
      expect(rev.reply?.replyText).toBe("LGTM with 1 minor note");
    } finally {
      await manager.close();
    }
  });

  it("auto-unsubscribes idle threads to release writer locks, supports archive/unarchive, and auto-unarchives on prefix resume", async () => {
    const { manager, client, store } = createTestHarness(60);
    try {
      const sent = await manager.sendMessage({
        role: "dev",
        model: "6astra",
        effort: "xhigh",
        message: "Complex refactor",
        waitSeconds: 5,
      });
      expect(sent.model).toBe("gpt-6-astra");
      expect(sent.effort).toBe("xhigh");
      expect(store.getRoleBinding("dev")).toBe(sent.sessionId);

      // Wait past idleUnsubscribeMs so thread/unsubscribe runs and unloads thread
      await new Promise((r) => setTimeout(r, 140));
      const loadedAfterIdle = await client.threadLoadedList();
      expect(loadedAfterIdle).not.toContain(sent.sessionId);

      // Archive session -> unbinds role and moves to archived list
      const archived = await manager.archiveSession({ role: "dev" });
      expect(archived.archived).toBe(true);
      expect(archived.unboundRoles).toContain("dev");
      expect(store.getRoleBinding("dev")).toBeUndefined();

      const activeList = await manager.listSessions({ includeArchived: false });
      expect(activeList.some((s) => s.sessionId === sent.sessionId)).toBe(false);

      const withArchived = await manager.listSessions({ includeArchived: true });
      expect(withArchived.some((s) => s.sessionId === sent.sessionId && s.archived)).toBe(true);

      // Resume archived session via 7-char prefix -> auto-unarchives and executes turn
      const resumed = await manager.sendMessage({
        sessionId: sent.sessionId.slice(0, 7),
        message: "Continue after archive",
        waitSeconds: 5,
      });
      expect(resumed.sessionId).toBe(sent.sessionId);
      expect(resumed.action).toBe("resumed");
      expect(resumed.reply?.replyText).toBe("Done: Continue after archive");

      const afterResumeList = await manager.listSessions({ includeArchived: false });
      expect(afterResumeList.some((s) => s.sessionId === sent.sessionId)).toBe(true);
    } finally {
      await manager.close();
    }
  });
});
