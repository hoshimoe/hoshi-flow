import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAppServerClient } from "../src/codex/appServerClient.js";
import { JsonRpcStdioTransport } from "../src/codex/jsonRpcTransport.js";
import { CodexSessionManager } from "../src/codex/sessionManager.js";
import { BridgeCore } from "../src/server/bridgeCore.js";
import {
  listAgyConversations,
  readAgyConversationTranscript,
} from "../src/shared/agyConversations.js";
import { normalizeModelAlias, resolveRoleConfig } from "../src/shared/roles.js";
import { StateStore } from "../src/shared/stateStore.js";

const MOCK_CORE_SERVER = `
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let counter = 0;
let turnCounter = 0;
const threads = new Map();

rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock/0.2", codexHome: "/tmp", platformFamily: "windows", platformOs: "windows" } });
    return;
  }
  if (msg.method === "initialized") return;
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
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }],
          },
          {
            id: "gpt-6-astra",
            model: "gpt-6-astra",
            displayName: "gpt-6-astra",
            isDefault: false,
            defaultReasoningEffort: "high",
            supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }, { reasoningEffort: "max" }],
          },
          {
            id: "gpt-6.2-astra",
            model: "gpt-6.2-astra",
            displayName: "gpt-6.2-astra",
            isDefault: false,
            defaultReasoningEffort: "xhigh",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }],
          },
        ],
        nextCursor: null,
      },
    });
    return;
  }
  if (msg.method === "thread/list") {
    const wantArchived = Boolean(msg.params && msg.params.archived);
    const list = Array.from(threads.values())
      .filter((t) => Boolean(t.archived) === wantArchived)
      .map((t) => ({
        id: t.id,
        name: t.name,
        preview: t.preview,
        cwd: t.cwd,
        model: t.model,
        modelProvider: "openai",
        createdAt: 1700000000,
        updatedAt: 1700000100,
        status: { type: t.loaded ? "idle" : "notLoaded" },
        source: "appServer",
      }));
    send({ id: msg.id, result: { data: list, nextCursor: null } });
    return;
  }
  if (msg.method === "thread/loaded/list") {
    send({ id: msg.id, result: { data: Array.from(threads.values()).filter((t) => t.loaded).map((t) => t.id), nextCursor: null } });
    return;
  }
  if (msg.method === "thread/start") {
    counter += 1;
    const id = counter === 1 ? "aa112233-0000-4000-8000-000000000001" : "bb445566-0000-4000-8000-00000000000" + counter;
    const t = {
      id,
      name: null,
      preview: "",
      cwd: msg.params.cwd || "/workspace/demo",
      model: msg.params.model || "gpt-6.2-sol",
      loaded: true,
      archived: false,
      turns: [],
    };
    threads.set(id, t);
    send({
      id: msg.id,
      result: {
        thread: { id, name: null, preview: "", cwd: t.cwd, model: t.model, modelProvider: "openai", createdAt: 1700000000, updatedAt: 1700000000, status: { type: "idle" }, source: "appServer" },
        model: t.model,
        cwd: t.cwd,
      },
    });
    return;
  }
  if (msg.method === "thread/read") {
    const t = threads.get(msg.params.threadId);
    send({
      id: msg.id,
      result: {
        thread: {
          id: t.id,
          name: t.name,
          preview: t.preview,
          cwd: t.cwd,
          model: t.model,
          modelProvider: "openai",
          createdAt: 1700000000,
          updatedAt: 1700000100,
          status: { type: t.loaded ? "idle" : "notLoaded" },
          source: "appServer",
          turns: t.turns,
        },
      },
    });
    return;
  }
  if (msg.method === "thread/resume") {
    const t = threads.get(msg.params.threadId);
    if (t) t.loaded = true;
    send({
      id: msg.id,
      result: {
        thread: { id: msg.params.threadId, name: t?.name || null, preview: t?.preview || "", cwd: t?.cwd || "/workspace/demo", model: t?.model || "gpt-6.2-sol", modelProvider: "openai", createdAt: 1700000000, updatedAt: 1700000100, status: { type: "idle" }, source: "appServer" },
        model: t?.model || "gpt-6.2-sol",
        cwd: t?.cwd || "/workspace/demo",
      },
    });
    return;
  }
  if (msg.method === "thread/unsubscribe") {
    const t = threads.get(msg.params.threadId);
    if (t) t.loaded = false;
    send({ id: msg.id, result: { status: "unsubscribed" } });
    return;
  }
  if (msg.method === "thread/archive") {
    const t = threads.get(msg.params.threadId);
    if (t) { t.archived = true; t.loaded = false; }
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "thread/unarchive") {
    const t = threads.get(msg.params.threadId);
    if (t) t.archived = false;
    send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
    return;
  }
  if (msg.method === "turn/start") {
    const t = threads.get(msg.params.threadId);
    const turnId = "turn_" + (++turnCounter);
    const prompt = msg.params.input?.[0]?.text || "";
    const modelUsed = msg.params.model || t?.model || "gpt-6.2-sol";
    const effortUsed = msg.params.effort || "none";
    const reply = "ECHO[" + modelUsed + "/" + effortUsed + "]: " + prompt.slice(0, 1200);
    if (t) {
      t.model = modelUsed;
      t.preview = prompt.slice(0, 80);
      t.turns.push({
        id: turnId,
        status: "completed",
        error: null,
        startedAt: 1700000000,
        completedAt: 1700000001,
        durationMs: 1000,
        items: [
          { type: "userMessage", id: "u_" + turnCounter, content: [{ type: "text", text: prompt }] },
          { type: "agentMessage", id: "a_" + turnCounter, text: reply },
        ],
      });
    }
    send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
    setTimeout(() => {
      send({ method: "item/completed", params: { threadId: msg.params.threadId, turnId, item: { type: "agentMessage", id: "a_" + turnCounter, text: reply } } });
      send({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
    }, 15);
    return;
  }
  send({ id: msg.id, result: {} });
});
`;

const tmpDirs: string[] = [];

function writeAgyConversationFixture(
  brainDir: string,
  convId: string,
  userText: string,
  assistantText: string,
): void {
  const logPath = path.join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const lines = [
    JSON.stringify({ type: "SYSTEM_MESSAGE", content: "hidden system" }),
    JSON.stringify({ type: "USER_INPUT", content: `<USER_REQUEST>\n${userText}\n</USER_REQUEST>` }),
    JSON.stringify({ type: "PLANNER_RESPONSE", thinking: "secret thought", content: assistantText }),
  ];
  fs.writeFileSync(logPath, lines.join("\n") + "\n", "utf8");
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Model aliases, Effort precedence, AGY reader, and Cross-Session Handoff", () => {
  it("normalizes model aliases and resolves effort precedence accurately", () => {
    expect(normalizeModelAlias("6astra")).toBe("gpt-6-astra");
    expect(normalizeModelAlias("6-astra")).toBe("gpt-6-astra");
    expect(normalizeModelAlias("6.2astra")).toBe("gpt-6.2-astra");
    expect(normalizeModelAlias("6.2sol")).toBe("gpt-6.2-sol");
    expect(normalizeModelAlias("gpt-6-astra")).toBe("gpt-6-astra");

    // 1. Built-in role preset default
    const baseDev = resolveRoleConfig("dev");
    expect(baseDev.model).toBe("gpt-6.2-sol");
    expect(baseDev.effort).toBe("high");

    // 2. Role default override beats preset
    const withRoleOverride = resolveRoleConfig("dev", {}, {
      roleDefaults: { dev: { effort: "medium" } },
    });
    expect(withRoleOverride.effort).toBe("medium");

    // 3. Model default effort beats role default
    const withModelDefault = resolveRoleConfig(
      "dev",
      { model: "6astra" },
      {
        modelDefaultEfforts: { "gpt-6-astra": "xhigh" },
        roleDefaults: { dev: { effort: "medium" } },
      },
    );
    expect(withModelDefault.model).toBe("gpt-6-astra");
    expect(withModelDefault.effort).toBe("xhigh");

    // 4. Per-call effort beats model default and role default
    const withPerCall = resolveRoleConfig(
      "dev",
      { model: "6astra", effort: "max" },
      {
        modelDefaultEfforts: { "gpt-6-astra": "xhigh" },
        roleDefaults: { dev: { effort: "low" } },
      },
    );
    expect(withPerCall.effort).toBe("max");
  });

  it("lists and reads local AGY brain transcripts without leaking thinking or system messages", async () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-brain-"));
    tmpDirs.push(brainDir);

    const idA = "11112222-3333-4444-5555-666677778888";
    const idB = "11112222-9999-4444-5555-666677778888";
    writeAgyConversationFixture(brainDir, idA, "設計新版快取架構", "已完成快取設計並規劃三階段實作。");
    writeAgyConversationFixture(brainDir, idB, "排查登入逾時", "定位到 token refresh race condition。");

    const env = { ANTIGRAVITY_BRAIN_DIR: brainDir };
    const list = await listAgyConversations({ env, limit: 10 });
    expect(list).toHaveLength(2);
    expect(list.some((c) => c.conversationId === idA && c.shortId === "11112222")).toBe(true);

    const packet = await readAgyConversationTranscript(idA, 5, env);
    expect(packet.platform).toBe("agy");
    expect(packet.recentTurns).toHaveLength(1);
    expect(packet.recentTurns[0].user).toBe("設計新版快取架構");
    expect(packet.recentTurns[0].assistant).toBe("已完成快取設計並規劃三階段實作。");
    expect(packet.handoffSummaryText).not.toContain("secret thought");
    expect(packet.handoffSummaryText).not.toContain("hidden system");
  });

  it("persists model/role defaults, resolves cross-platform refs, and executes AGY <-> Codex handoffs", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-bridge-core-"));
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-bridge-brain-"));
    tmpDirs.push(dataDir, brainDir);

    const agyId = "c0ffee12-3456-4abc-9def-0123456789ab";
    const agyAmb1 = "deadbeef-0001-4abc-9def-0123456789ab";
    const agyAmb2 = "deadbeef-0002-4abc-9def-0123456789ab";
    writeAgyConversationFixture(brainDir, agyId, "規劃資料庫遷移腳本", "結論：先做雙寫再切換讀取。");
    writeAgyConversationFixture(brainDir, agyAmb1, "衝突測試 A", "A");
    writeAgyConversationFixture(brainDir, agyAmb2, "衝突測試 B", "B");

    const store = new StateStore(dataDir);
    const client = new CodexAppServerClient({
      binaryPath: process.execPath,
      transportFactory: () =>
        new JsonRpcStdioTransport({
          command: process.execPath,
          args: ["-e", MOCK_CORE_SERVER],
          defaultTimeoutMs: 5000,
        }),
    });
    const manager = new CodexSessionManager(client, store, "/workspace/demo", {
      idleUnsubscribeMs: 50,
    });
    const core = new BridgeCore(manager, { env: { ANTIGRAVITY_BRAIN_DIR: brainDir } });

    try {
      // Configure model default effort using shorthand alias
      const cfg = await core.configureModelDefaults({
        model: "6astra",
        defaultEffort: "xhigh",
      });
      expect(cfg.modelDefaultEfforts["gpt-6-astra"]).toBe("xhigh");
      expect(cfg.models.find((m) => m.model === "gpt-6-astra")?.supportedReasoningEfforts).toContain("xhigh");

      // Ambiguous prefix must throw a clear error
      await expect(core.resolveAnySessionRef("deadbeef")).rejects.toThrow(/ambiguous/i);

      // Handoff from AGY conversation prefix to new Codex dev session using 6astra (inherits model default xhigh)
      const handoffRes = await core.handoffSession({
        sourceSession: "c0ffee12",
        action: "handoff",
        targetRole: "dev",
        model: "6astra",
        instructions: "請開始實作雙寫遷移模組",
        waitSeconds: 5,
      });
      expect(handoffRes.sourcePlatform).toBe("agy");
      expect(handoffRes.sourceSessionId).toBe(agyId);
      expect(handoffRes.targetPlatform).toBe("codex");
      expect(handoffRes.model).toBe("gpt-6-astra");
      expect(handoffRes.effort).toBe("xhigh");
      expect(handoffRes.sendResult?.reply?.replyText).toContain("ECHO[gpt-6-astra/xhigh]");
      expect(handoffRes.sendResult?.reply?.replyText).toContain("雙寫");

      // Independent Codex -> Codex review by 8-char prefix with per-call effort override
      const codexPrefix = handoffRes.targetSessionId!.slice(0, 8);
      const reviewRes = await core.handoffSession({
        sourceSession: codexPrefix,
        action: "review",
        model: "6astra",
        effort: "max",
        instructions: "嚴格檢查並發與回滾安全",
        waitSeconds: 5,
      });
      expect(reviewRes.sourcePlatform).toBe("codex");
      expect(reviewRes.targetRole).toBe("review");
      expect(reviewRes.targetSessionId).not.toBe(handoffRes.targetSessionId);
      expect(reviewRes.effort).toBe("max");
      expect(reviewRes.sendResult?.reply?.replyText).toContain("ECHO[gpt-6-astra/max]");

      // Clear model default effort with null
      const cleared = await core.configureModelDefaults({
        model: "gpt-6-astra",
        defaultEffort: null,
      });
      expect(cleared.modelDefaultEfforts["gpt-6-astra"]).toBeUndefined();
    } finally {
      await manager.close();
    }
  });
});
