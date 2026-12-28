import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAppServerClient } from "../src/codex/appServerClient.js";
import { JsonRpcStdioTransport } from "../src/codex/jsonRpcTransport.js";
import { OfflineCodexWakeHelper } from "../src/codex/offlineCodexWake.js";
import { CodexSessionManager } from "../src/codex/sessionManager.js";
import { processClaudeHookEvent } from "../src/hooks/claudeHook.js";
import { BridgeCore } from "../src/server/bridgeCore.js";
import { createClaudeDesktopMcpServer } from "../src/server/claudeDesktopServer.js";
import { createCodexReverseStdioServer } from "../src/server/codexReverseStdio.js";
import { resolveClaudeBinary } from "../src/shared/claudeBinary.js";
import {
  listClaudeSessions,
  readClaudeSessionTranscript,
  resolveClaudeSessionId,
} from "../src/shared/claudeSessions.js";
import { StateStore } from "../src/shared/stateStore.js";
import { HoshiFlowAgySidecar } from "../src/sidecar/agySidecar.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLAUDE_HOOK_BUNDLE_PATH = path.resolve(__dirname, "..", "dist", "hoshi-flow-claude-hook.mjs");

const MOCK_CODEX_SCRIPT = `
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let threadSeq = 1;
let turnSeq = 1;
const threads = new Map();
const startedTurns = [];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock-codex/0.5", codexHome: "/tmp", platformFamily: "windows", platformOs: "windows" } });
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
    const id = "cccccccc-cccc-4ccc-8ccc-00000000000" + (threadSeq++);
    const thread = {
      id,
      preview: "mock",
      ephemeral: false,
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
    startedTurns.push({ threadId, promptText });
    send({ id: msg.id, result: { turn: { id: turnId, items: [], status: "inProgress", error: null } } });
    setTimeout(() => {
      send({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: { type: "agentMessage", id: "item_" + turnId, text: "CODEX_ACK: " + promptText.slice(0, 120) },
        },
      });
      send({
        method: "turn/completed",
        params: {
          threadId,
          turn: { id: turnId, items: [], status: "completed", error: null },
        },
      });
    }, 15);
    return;
  }
  if (msg.id !== undefined) {
    send({ id: msg.id, result: {} });
  }
});
`;

/**
 * Creates a deterministic mock Claude CLI script (.mjs) that:
 * - logs every invocation (argv, cwd, stdin, env flags, start/end timestamps) to logFile
 * - optionally writes a real JSONL transcript into projectsDir so --resume & readClaudeSessionTranscript work
 * - optionally simulates Claude already posting a peer message to state.json before exiting
 * - optionally sleeps for delayMs (to verify per-session serialization)
 * - optionally fails with exitCode 1
 */
function createMockClaudeScript(
  dir: string,
  opts: {
    logFile: string;
    projectsDir?: string;
    delayMs?: number;
    fail?: boolean;
    selfPostReply?: boolean;
    replyPrefix?: string;
  },
): string {
  const scriptPath = path.join(dir, `mock-claude-${Math.random().toString(36).slice(2, 8)}.mjs`);
  const code = `
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("2.1.999-mock (Claude Code)\\n");
  process.exit(0);
}

const startedAt = Date.now();
let stdinText = "";
for await (const chunk of process.stdin) {
  stdinText += chunk.toString("utf8");
}

const idxSession = args.indexOf("--session-id");
const idxResume = args.indexOf("--resume");
const sessionId =
  idxSession >= 0 ? args[idxSession + 1] :
  idxResume >= 0 ? args[idxResume + 1] : "00000000-0000-4000-8000-000000000000";

const delayMs = ${opts.delayMs ?? 10};
if (delayMs > 0) {
  await new Promise((r) => setTimeout(r, delayMs));
}

const endedAt = Date.now();
const record = {
  args,
  cwd: process.cwd(),
  stdin: stdinText,
  sessionId,
  resumed: idxResume >= 0,
  wakeChildFlag: process.env.HOSHI_FLOW_CLAUDE_WAKE_CHILD || null,
  peerIdEnv: process.env.HOSHI_FLOW_PEER_ID || null,
  startedAt,
  endedAt,
};
fs.appendFileSync(${JSON.stringify(opts.logFile)}, JSON.stringify(record) + "\\n", "utf8");

const projectsDir = ${JSON.stringify(opts.projectsDir ?? "")};
if (projectsDir) {
  const projDir = path.join(projectsDir, "mock-project");
  fs.mkdirSync(projDir, { recursive: true });
  const jsonlPath = path.join(projDir, sessionId + ".jsonl");
  const userLine = JSON.stringify({
    type: "user",
    uuid: "u-" + startedAt,
    cwd: process.cwd(),
    message: { role: "user", content: stdinText.slice(0, 300) },
  });
  const asstLine = JSON.stringify({
    type: "assistant",
    uuid: "a-" + endedAt,
    cwd: process.cwd(),
    message: {
      role: "assistant",
      model: "claude-sonnet-5-mock",
      content: [
        { type: "thinking", thinking: "SECRET_INTERNAL_THINKING_DO_NOT_LEAK" },
        { type: "text", text: ${JSON.stringify(opts.replyPrefix ?? "MOCK_CLAUDE_REPLY")}+": "+sessionId.slice(0, 8) },
      ],
    },
  });
  fs.appendFileSync(jsonlPath, userLine + "\\n" + asstLine + "\\n", "utf8");
}

if (${Boolean(opts.selfPostReply)}) {
  const dataDir = process.env.HOSHI_FLOW_DATA_DIR;
  if (dataDir) {
    const statePath = path.join(dataDir, "state.json");
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const fromMatch = stdinText.match(/from ([^\\s(]+)/);
    const replyToMatch = stdinText.match(/reply_to_id="([^"]+)"/);
    raw.peerMessages.push({
      id: "pmsg_self_" + Date.now(),
      seq: raw.nextPeerSeq++,
      createdAt: new Date().toISOString(),
      from: "claude:" + sessionId,
      to: fromMatch ? fromMatch[1] : "orchestrator",
      kind: "reply",
      priority: "normal",
      title: "Direct MCP reply from Claude",
      message: "Claude already called send_peer_message directly.",
      replyToId: replyToMatch ? replyToMatch[1] : undefined,
      deliveryStatus: "queued",
      readBy: [],
    });
    fs.writeFileSync(statePath, JSON.stringify(raw, null, 2), "utf8");
  }
}

if (${Boolean(opts.fail)}) {
  process.stderr.write("Simulated Claude CLI execution failure\\n");
  process.exit(1);
}

const output = {
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: sessionId,
  result: ${JSON.stringify(opts.replyPrefix ?? "MOCK_CLAUDE_REPLY")} + " (" + (idxResume >= 0 ? "resumed" : "started") + ") " + sessionId.slice(0, 8),
};
process.stdout.write(JSON.stringify(output) + "\\n");
`;
  fs.writeFileSync(scriptPath, code, "utf8");
  return scriptPath;
}

function readLogLines(logFile: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()!()).catch(() => undefined);
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Claude Binary Discovery & Session Transcripts", () => {
  it("resolves env override, explicit disable flag, and highest-version Claude Desktop bundled binary", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-claude-bin-"));
    tmpDirs.push(dir);

    const mockJs = path.join(dir, "mock-claude.mjs");
    fs.writeFileSync(mockJs, "process.exit(0);\n", "utf8");
    const envRes = resolveClaudeBinary({ HOSHI_FLOW_CLAUDE_BIN: mockJs });
    expect(envRes).toEqual({
      command: process.execPath,
      prefixArgs: [mockJs],
      source: "env",
    });

    expect(resolveClaudeBinary({ HOSHI_FLOW_DISABLE_CLAUDE_WAKE: "1" })).toBeNull();

    // Simulate Claude Desktop bundled layout: <appData>/claude-code/<ver>/<hash>/claude(.exe)
    const appDir = path.join(dir, "ClaudeDesktop");
    const exeName = process.platform === "win32" ? "claude.exe" : "claude";
    const oldExe = path.join(appDir, "claude-code", "2.1.100", "aaa111", exeName);
    const newExe = path.join(appDir, "claude-code", "2.1.354", "bbb222", exeName);
    fs.mkdirSync(path.dirname(oldExe), { recursive: true });
    fs.mkdirSync(path.dirname(newExe), { recursive: true });
    fs.writeFileSync(oldExe, "old", "utf8");
    fs.writeFileSync(newExe, "new", "utf8");

    const bundled = resolveClaudeBinary({
      PATH: "",
      Path: "",
      CLAUDE_DESKTOP_CONFIG_DIR: appDir,
      HOME: dir,
      USERPROFILE: dir,
    });
    expect(bundled?.source).toBe("claude_desktop_bundled");
    expect(bundled?.command).toBe(newExe);
  });

  it("discovers Claude JSONL sessions, disambiguates prefixes, and strips thinking/sidechains from transcripts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-claude-sess-"));
    tmpDirs.push(dir);
    const projectsDir = path.join(dir, "projects");
    const projA = path.join(projectsDir, "C--dev-demo");
    fs.mkdirSync(projA, { recursive: true });

    const id1 = "aaaa1111-1111-4111-8111-111111111111";
    const id2 = "aaaa1112-2222-4222-8222-222222222222";
    fs.writeFileSync(
      path.join(projA, `${id1}.jsonl`),
      [
        JSON.stringify({
          type: "user",
          uuid: "u1",
          cwd: dir,
          message: { role: "user", content: "Audit the snowpass localization files" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          cwd: dir,
          message: {
            role: "assistant",
            model: "claude-opus-5-5",
            content: [
              { type: "thinking", thinking: "PRIVATE_THOUGHT_MUST_NOT_LEAK" },
              { type: "text", text: "Found 2 missing translation keys in zh-TW.json." },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "side1",
          isSidechain: true,
          message: { role: "user", content: "SIDECHAIN_NOISE" },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(projA, `${id2}.jsonl`),
      JSON.stringify({
        type: "user",
        uuid: "u2",
        cwd: dir,
        message: { role: "user", content: "Another session" },
      }) + "\n",
      "utf8",
    );

    const env = { HOSHI_FLOW_CLAUDE_PROJECTS_DIR: projectsDir };
    const listed = listClaudeSessions({ env });
    expect(listed).toHaveLength(2);
    expect(listed.some((s) => s.sessionId === id1 && s.title.includes("snowpass"))).toBe(true);

    expect(resolveClaudeSessionId("aaaa1111", env)).toBe(id1);
    expect(() => resolveClaudeSessionId("aaaa111", env)).toThrow(/ambiguous/i);

    const packet = readClaudeSessionTranscript(id1, 6, env);
    expect(packet).not.toBeNull();
    expect(packet?.platform).toBe("claude");
    expect(packet?.model).toBe("claude-opus-5-5");
    expect(packet?.handoffSummaryText).toContain("Found 2 missing translation keys");
    expect(packet?.handoffSummaryText).not.toContain("PRIVATE_THOUGHT_MUST_NOT_LEAK");
    expect(packet?.handoffSummaryText).not.toContain("SIDECHAIN_NOISE");
  });
});

describe("Claude Auto-Wake, Continuity, Live Waiter, Auto-Reply & Hooks", () => {
  function createBridge(dir: string, env: NodeJS.ProcessEnv) {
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
    const core = new BridgeCore(manager, { env, defaultCwd: dir });
    cleanups.push(async () => {
      core.close();
      await manager.close();
    });
    return { store, manager, core };
  }

  it("wakes claude:desktop with read-only sandbox flags, infers cwd, resumes on follow-up, spawns new:claude, and auto-replies back to sender", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-claude-wake-"));
    tmpDirs.push(dir);
    const projectsDir = path.join(dir, "claude-projects");
    const repoSubdir = path.join(dir, "sample-repo");
    fs.mkdirSync(path.join(repoSubdir, ".git"), { recursive: true });
    const targetFile = path.join(repoSubdir, "src", "locales.json");
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, '{"hello":"world"}\n', "utf8");

    const logFile = path.join(dir, "claude-calls.jsonl");
    const mockClaude = createMockClaudeScript(dir, {
      logFile,
      projectsDir,
      replyPrefix: "REVIEW_COMPLETE",
    });

    // Spin up a mock AGY sidecar /wake server so we verify Claude's auto-reply wakes AGY back!
    const wokenAgyPayloads: Array<Record<string, unknown>> = [];
    const mockSidecar = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c.toString()));
      req.on("end", () => {
        if (req.url === "/wake") {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          wokenAgyPayloads.push(parsed);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ woken: true, conversationId: parsed.conversationId, method: "sidecar" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => mockSidecar.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => mockSidecar.close(() => r())));
    const sidecarPort = (mockSidecar.address() as { port: number }).port;

    const env: NodeJS.ProcessEnv = {
      HOSHI_FLOW_CLAUDE_BIN: mockClaude,
      HOSHI_FLOW_CLAUDE_PROJECTS_DIR: projectsDir,
    };
    const { store, core } = createBridge(dir, env);
    store.writeAgyLsRuntime({
      lsAddress: "127.0.0.1:59999",
      csrfToken: "mock-csrf",
      sidecarUrl: `http://127.0.0.1:${sidecarPort}`,
      sidecarToken: "mock-sidecar-token",
      source: "sidecar",
    });

    const senderAgy = "agy:4d54e91e-274a-4a67-b556-b0944c49ed54";

    // 1. First task to claude:desktop (read-only + model + effort + file -> inferred repoSubdir cwd!)
    const first = await core.sendPeerMessage({
      fromSession: senderAgy,
      to: "claude:desktop",
      kind: "task",
      title: "Snowpass L10N Review",
      message: "Inspect locales.json for missing keys.",
      files: [targetFile],
      model: "sonnet",
      effort: "high",
      sandbox: "read-only",
      waitSeconds: 10,
    });

    expect(first.ok).toBe(true);
    expect(first.delivery).toBe("delivered_live");
    expect(first.claudeWake?.woken).toBe(true);
    expect(first.claudeWake?.method).toBe("claude_cli");
    expect(first.claudeWake?.status).toBe("completed");
    expect(first.claudeWake?.replyText).toContain("REVIEW_COMPLETE");
    const firstSessionId = first.claudeWake!.sessionId!;
    expect(first.targetPeer).toBe(`claude:${firstSessionId}`);

    // Verify CLI invocation arguments & inferred cwd & wake child guard
    const callsAfterFirst = readLogLines(logFile);
    expect(callsAfterFirst).toHaveLength(1);
    const args1 = callsAfterFirst[0].args as string[];
    expect(args1).toContain("--session-id");
    expect(args1).toContain(firstSessionId);
    expect(args1).toContain("--permission-mode");
    expect(args1).toContain("dontAsk");
    expect(args1).toContain("--disallowedTools");
    expect(args1).toContain("--model");
    expect(args1).toContain("sonnet");
    expect(args1).toContain("--effort");
    expect(args1).toContain("high");
    expect(callsAfterFirst[0].wakeChildFlag).toBe("1");
    expect(path.resolve(String(callsAfterFirst[0].cwd)).toLowerCase()).toBe(
      path.resolve(repoSubdir).toLowerCase(),
    );
    expect(String(callsAfterFirst[0].stdin)).toContain("Snowpass L10N Review");

    // Verify temp MCP config was cleaned up after child exit
    const tempMcpDir = path.join(dir, "claude-wake-mcp");
    if (fs.existsSync(tempMcpDir)) {
      expect(fs.readdirSync(tempMcpDir)).toHaveLength(0);
    }

    // Verify auto-reply was sent back to senderAgy AND woke AGY via sidecar!
    await new Promise((r) => setTimeout(r, 80));
    expect(wokenAgyPayloads.length).toBeGreaterThanOrEqual(1);
    expect(wokenAgyPayloads[0].conversationId).toBe("4d54e91e-274a-4a67-b556-b0944c49ed54");
    expect(String(wokenAgyPayloads[0].message)).toContain("REVIEW_COMPLETE");

    // Verify getSessionContext("claude:desktop") reads the real JSONL transcript via alias binding!
    const ctx = await core.getSessionContext("claude:desktop", 6);
    expect(ctx.platform).toBe("claude");
    expect(ctx.sessionId).toBe(firstSessionId);
    expect(ctx.handoffSummaryText).toContain("REVIEW_COMPLETE");
    expect(ctx.handoffSummaryText).not.toContain("SECRET_INTERNAL_THINKING_DO_NOT_LEAK");

    // 2. Follow-up message to claude:desktop -> MUST --resume the same sessionId!
    const followUp = await core.sendPeerMessage({
      fromSession: senderAgy,
      to: "claude:desktop",
      kind: "message",
      title: "Follow-up question",
      message: "Did you check plural forms too?",
      waitSeconds: 10,
    });
    expect(followUp.delivery).toBe("delivered_live");
    expect(followUp.claudeWake?.sessionId).toBe(firstSessionId);
    expect(followUp.claudeWake?.resumed).toBe(true);

    const callsAfterFollowUp = readLogLines(logFile);
    expect(callsAfterFollowUp).toHaveLength(2);
    expect(callsAfterFollowUp[1].resumed).toBe(true);
    expect(callsAfterFollowUp[1].sessionId).toBe(firstSessionId);

    // 3. new:claude -> MUST create a brand-new distinct sessionId!
    const fresh = await core.sendPeerMessage({
      fromSession: senderAgy,
      to: "new:claude",
      kind: "task",
      title: "Independent Security Audit",
      message: "Run a separate audit.",
      waitSeconds: 10,
    });
    expect(fresh.delivery).toBe("delivered_live");
    expect(fresh.claudeWake?.sessionId).toBeTruthy();
    expect(fresh.claudeWake?.sessionId).not.toBe(firstSessionId);
    expect(fresh.claudeWake?.resumed).toBe(false);
  });

  it("does not duplicate auto-reply when Claude already called send_peer_message directly", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-claude-norep-"));
    tmpDirs.push(dir);
    const logFile = path.join(dir, "calls.jsonl");
    const mockClaude = createMockClaudeScript(dir, { logFile, selfPostReply: true });
    const { store, core } = createBridge(dir, { HOSHI_FLOW_CLAUDE_BIN: mockClaude });

    const sender = "agy:11111111-1111-4111-8111-111111111111";
    const res = await core.sendPeerMessage({
      fromSession: sender,
      to: "claude:desktop",
      kind: "task",
      title: "Direct MCP reply test",
      message: "Reply via MCP tool.",
      waitSeconds: 10,
    });
    expect(res.delivery).toBe("delivered_live");
    await new Promise((r) => setTimeout(r, 80));

    const repliesToSender = store
      .readState()
      .peerMessages.filter((m) => m.to === sender && m.kind === "reply");
    expect(repliesToSender).toHaveLength(1);
    expect(repliesToSender[0].title).toBe("Direct MCP reply from Claude");
  });

  it("serializes concurrent messages to the same Claude session and short-circuits active long-poll waiters", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-claude-queue-"));
    tmpDirs.push(dir);
    const logFile = path.join(dir, "calls.jsonl");
    const mockClaude = createMockClaudeScript(dir, { logFile, delayMs: 120 });
    const { core } = createBridge(dir, { HOSHI_FLOW_CLAUDE_BIN: mockClaude });

    // A. Active long-poll waiter on claude:desktop short-circuits without spawning CLI!
    const waiter = core.getPeerMessages({
      sessionRef: "claude:desktop",
      unreadOnly: true,
      waitSeconds: 5,
    });
    await new Promise((r) => setTimeout(r, 60));

    const liveDelivered = await core.sendPeerMessage({
      fromSession: "agy:11111111-1111-4111-8111-111111111111",
      to: "claude:desktop",
      kind: "sync",
      title: "Live Waiter Ping",
      message: "Deliver directly to polling Claude Desktop.",
    });
    expect(liveDelivered.delivery).toBe("delivered_live");
    expect(liveDelivered.claudeWake?.method).toBe("live_waiter");
    const waiterRes = await waiter;
    expect(waiterRes.messages).toHaveLength(1);
    expect(readLogLines(logFile)).toHaveLength(0);

    // B. Two concurrent wakes to the same explicit Claude UUID run strictly sequentially!
    const targetUuid = "77777777-7777-4777-8777-777777777777";
    const [r1, r2] = await Promise.all([
      core.sendPeerMessage({
        fromSession: "orchestrator",
        to: `claude:${targetUuid}`,
        kind: "message",
        title: "Turn 1",
        message: "First turn",
        waitSeconds: 10,
      }),
      core.sendPeerMessage({
        fromSession: "orchestrator",
        to: `claude:${targetUuid}`,
        kind: "message",
        title: "Turn 2",
        message: "Second turn",
        waitSeconds: 10,
      }),
    ]);
    expect(r1.delivery).toBe("delivered_live");
    expect(r2.delivery).toBe("delivered_live");
    expect(r2.claudeWake?.queuedBehindActiveTurn).toBe(true);

    const calls = readLogLines(logFile);
    expect(calls).toHaveLength(2);
    expect(Number(calls[1].startedAt)).toBeGreaterThanOrEqual(Number(calls[0].endedAt) - 5);
  });

  it("rolls back to queued_for_claude on CLI error and honors deliver_live=false and self-wake guard", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-claude-fail-"));
    tmpDirs.push(dir);
    const logFile = path.join(dir, "calls.jsonl");
    const failingMock = createMockClaudeScript(dir, { logFile, fail: true });
    const { store, core } = createBridge(dir, { HOSHI_FLOW_CLAUDE_BIN: failingMock });

    const failed = await core.sendPeerMessage({
      fromSession: "agy:11111111-1111-4111-8111-111111111111",
      to: "claude:desktop",
      kind: "task",
      title: "Will Fail",
      message: "Trigger error rollback.",
      waitSeconds: 5,
    });
    expect(failed.delivery).toBe("queued_for_claude");
    expect(failed.claudeWake?.woken).toBe(false);
    expect(store.findPeerMessageById(failed.message.id)?.deliveryStatus).toBe("queued");

    const noWake = await core.sendPeerMessage({
      fromSession: "agy:11111111-1111-4111-8111-111111111111",
      to: "claude:desktop",
      kind: "message",
      title: "Queue only",
      message: "Do not spawn.",
      deliverLive: false,
    });
    expect(noWake.delivery).toBe("queued_for_claude");

    const selfMsg = await core.sendPeerMessage({
      fromSession: "claude:desktop",
      to: "claude:desktop",
      kind: "message",
      title: "Self note",
      message: "Do not self-wake.",
    });
    expect(selfMsg.delivery).toBe("queued_for_claude");
  });

  it("live-wakes Claude workflow owners AND Codex downstream assignees on updateWorkflowTask", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-wf-allwake-"));
    tmpDirs.push(dir);
    const logFile = path.join(dir, "claude-wf-calls.jsonl");
    const mockClaude = createMockClaudeScript(dir, { logFile });
    const { core } = createBridge(dir, { HOSHI_FLOW_CLAUDE_BIN: mockClaude });

    const wf = await core.createWorkflow({
      title: "3-Way Auto-Wake Workflow",
      goal: "Verify owner + downstream unblock auto-wake across Claude and Codex",
      owner: "claude:desktop",
      tasks: [
        { taskId: "step1", title: "Step 1 (AGY)", assignee: "agy:11111111-1111-4111-8111-111111111111" },
        { taskId: "step2", title: "Step 2 (Codex)", assignee: "dev", dependsOn: ["step1"] },
      ],
    });

    const updated = await core.updateWorkflowTask({
      workflowId: wf.workflow.workflowId,
      taskId: "step1",
      status: "done",
      resultSummary: "Step 1 complete.",
      updatedBy: "agy:11111111-1111-4111-8111-111111111111",
    });

    expect(updated.newlyUnblockedTaskIds).toEqual(["step2"]);
    // Wait briefly for non-blocking Claude owner wake child to finish logging.
    await new Promise((r) => setTimeout(r, 250));

    const claudeCalls = readLogLines(logFile);
    expect(claudeCalls.length).toBeGreaterThanOrEqual(1);
    expect(String(claudeCalls[0].stdin)).toContain("step1 done");

    // Codex downstream notification must have been delivered live!
    const codexNotif = updated.notifications.find((n) => n.to.startsWith("codex:"));
    expect(codexNotif?.deliveryStatus).toBe("delivered_live");
  });

  it("runs Claude Code lifecycle hook (SessionStart / UserPromptSubmit / Stop) and bundled script safely", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-claude-hook-"));
    tmpDirs.push(dir);
    const store = new StateStore(dir);
    const sid = "88888888-8888-4888-8888-888888888888";

    const startOut = processClaudeHookEvent(
      { hook_event_name: "SessionStart", session_id: sid, cwd: dir },
      store,
      {},
    ) as { hookSpecificOutput?: { additionalContext?: string } };
    expect(startOut.hookSpecificOutput?.additionalContext).toContain(`claude:${sid}`);
    expect(store.readState().peers[`claude:${sid}`]?.cwd).toBe(dir);

    // Wake child env guard returns {}
    expect(
      processClaudeHookEvent(
        { hook_event_name: "UserPromptSubmit", session_id: sid, cwd: dir },
        store,
        { HOSHI_FLOW_CLAUDE_WAKE_CHILD: "1" },
      ),
    ).toEqual({});

    store.appendPeerMessage({
      from: "agy:11111111-1111-4111-8111-111111111111",
      to: `claude:${sid}`,
      kind: "message",
      priority: "normal",
      title: "Normal mail",
      message: "Hello Claude Code!",
    });

    const promptOut = processClaudeHookEvent(
      { hook_event_name: "UserPromptSubmit", session_id: sid },
      store,
      {},
    ) as { hookSpecificOutput?: { additionalContext?: string } };
    expect(promptOut.hookSpecificOutput?.additionalContext).toContain("Normal mail");

    // Claimed once -> second UserPromptSubmit is empty.
    expect(
      processClaudeHookEvent({ hook_event_name: "UserPromptSubmit", session_id: sid }, store, {}),
    ).toEqual({});

    // High-priority task triggers Stop block ONCE and respects stop_hook_active=true.
    store.appendPeerMessage({
      from: "agy:11111111-1111-4111-8111-111111111111",
      to: `claude:${sid}`,
      kind: "task",
      priority: "high",
      title: "Urgent Stop Task",
      message: "Handle before stopping.",
    });
    expect(
      processClaudeHookEvent(
        { hook_event_name: "Stop", session_id: sid, stop_hook_active: true },
        store,
        {},
      ),
    ).toEqual({});

    const stopOut = processClaudeHookEvent(
      { hook_event_name: "Stop", session_id: sid, stop_hook_active: false },
      store,
      {},
    ) as { decision?: string; reason?: string };
    expect(stopOut.decision).toBe("block");
    expect(stopOut.reason).toContain("Urgent Stop Task");

    if (fs.existsSync(CLAUDE_HOOK_BUNDLE_PATH)) {
      const safeOut = execFileSync(process.execPath, [CLAUDE_HOOK_BUNDLE_PATH], {
        input: "{invalid",
        env: { ...process.env, HOSHI_FLOW_DATA_DIR: dir },
        encoding: "utf8",
        timeout: 5000,
      });
      expect(JSON.parse(safeOut)).toEqual({});
    }
  });
});

describe("Offline Fallback Auto-Wake (Codex Stdio, Claude MCP, Offline Codex & Sidecar new:agy)", () => {
  it("wakes Claude directly from offline codexReverseStdio and offline claudeDesktopServer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-offline-wake-"));
    tmpDirs.push(dir);
    const logFile = path.join(dir, "offline-claude.jsonl");
    const mockClaude = createMockClaudeScript(dir, { logFile, replyPrefix: "OFFLINE_CLAUDE_OK" });
    const env: NodeJS.ProcessEnv = {
      HOSHI_FLOW_CLAUDE_BIN: mockClaude,
      HOSHI_FLOW_DATA_DIR: dir,
    };

    // 1. Codex stdio proxy (live hub offline) -> wakes Claude directly!
    const codexSrv = createCodexReverseStdioServer(dir, env);
    const [c1, s1] = InMemoryTransport.createLinkedPair();
    const codexClient = new Client({ name: "codex-offline-test", version: "0.5.0" });
    await Promise.all([codexSrv.connect(s1), codexClient.connect(c1)]);
    cleanups.push(async () => {
      await Promise.allSettled([codexClient.close(), codexSrv.close()]);
    });

    const codexToClaude = await codexClient.callTool({
      name: "send_peer_message",
      arguments: {
        from_session: "codex:12345678-1234-4123-8123-123456789012",
        to: "claude:desktop",
        kind: "task",
        title: "Offline Codex -> Claude",
        message: "Verify direct offline Claude wake from Codex stdio.",
        wait_seconds: 10,
      },
    });
    const sc1 = codexToClaude.structuredContent as Record<string, unknown>;
    expect(sc1?.mode).toBe("direct_claude_cli");
    expect(sc1?.delivery).toBe("delivered_live");

    // 2. Claude MCP server (live hub offline) -> wakes new:claude sibling directly!
    const claudeSrv = createClaudeDesktopMcpServer({ dataDir: dir, env });
    const [c2, s2] = InMemoryTransport.createLinkedPair();
    const claudeClient = new Client({ name: "claude-offline-test", version: "0.5.0" });
    await Promise.all([claudeSrv.connect(s2), claudeClient.connect(c2)]);
    cleanups.push(async () => {
      await Promise.allSettled([claudeClient.close(), claudeSrv.close()]);
    });

    const claudeToClaude = await claudeClient.callTool({
      name: "send_peer_message",
      arguments: {
        to: "new:claude",
        kind: "task",
        title: "Offline Claude -> New Claude",
        message: "Run parallel review in fresh Claude session.",
        wait_seconds: 10,
      },
    });
    const sc2 = claudeToClaude.structuredContent as Record<string, unknown>;
    expect(sc2?.mode).toBe("direct_claude_cli");
    expect(sc2?.delivery).toBe("delivered_live");

    // 3. OfflineCodexWakeHelper wakes Codex directly when live hub is offline!
    const store = new StateStore(dir);
    const offlineCodex = new OfflineCodexWakeHelper(store, env, () => {
      const client = new CodexAppServerClient({
        binaryPath: process.execPath,
        transportFactory: () =>
          new JsonRpcStdioTransport({
            command: process.execPath,
            args: ["-e", MOCK_CODEX_SCRIPT],
          }),
      });
      return new CodexSessionManager(client, store, dir);
    });
    cleanups.push(() => offlineCodex.close());

    const codexWake = await offlineCodex.tryDeliver({
      from: "claude:desktop",
      to: "dev",
      kind: "task",
      priority: "high",
      title: "Offline Claude -> Codex dev",
      message: "Run unit tests directly via local Codex App Server.",
      waitSeconds: 5,
      fallbackMode: "standalone_store",
    });
    expect(codexWake?.mode).toBe("direct_codex_app_server");
    expect(codexWake?.delivery).toBe("delivered_live");
    expect(codexWake?.codexWake?.method).toBe("offline_app_server");
    expect(codexWake?.sendResult?.reply?.replyText).toContain("Offline Claude -> Codex dev");
  }, 15_000);

  it("sweeps queued new:agy messages in HoshiFlowAgySidecar and registers the spawned conversation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-sidecar-newagy-"));
    tmpDirs.push(dir);
    const store = new StateStore(dir);
    const spawnedId = "99999999-9999-4999-8999-999999999999";

    const mockLs = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c.toString()));
      req.on("end", () => {
        if (req.url === "/product.v1.ConversationService/CreateConversation") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conversation: { id: spawnedId } }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => mockLs.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => mockLs.close(() => r())));
    const lsPort = (mockLs.address() as { port: number }).port;

    const sidecar = new HoshiFlowAgySidecar({
      store,
      env: {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "mock-token",
        ANTIGRAVITY_PROJECT_ID: "proj_mock",
      },
      refreshIntervalMs: 0,
      sweepIntervalMs: 0,
    });
    await sidecar.start();
    cleanups.push(() => sidecar.close());

    // Queue a new:agy message created AFTER sidecar started.
    const msg = store.appendPeerMessage({
      from: "claude:desktop",
      to: "new:agy",
      kind: "task",
      priority: "high",
      title: "Spawn fresh AGY chat",
      message: "Start a new AGY conversation for documentation.",
      deliveryStatus: "queued",
    });

    const wokenCount = await sidecar.sweepQueuedAgyMessages();
    expect(wokenCount).toBe(1);
    expect(store.findPeerMessageById(msg.id)?.deliveryStatus).toBe("delivered_live");
    expect(store.readState().peers[`agy:${spawnedId}`]?.platform).toBe("agy");
  });
});
