import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeSessionManager } from "../src/claude/claudeSessionManager.js";
import { CodexAppServerClient } from "../src/codex/appServerClient.js";
import { JsonRpcStdioTransport } from "../src/codex/jsonRpcTransport.js";
import { CodexSessionManager } from "../src/codex/sessionManager.js";
import { processCodexHookEvent } from "../src/hooks/codexHook.js";
import { BridgeCore } from "../src/server/bridgeCore.js";
import { resolveClaudeBinary } from "../src/shared/claudeBinary.js";
import { inspectCodexExternalTurn, isCodexWriterLockError } from "../src/shared/codexRollout.js";
import { StateStore } from "../src/shared/stateStore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CODEX_HOOK_BUNDLE_PATH = path.resolve(__dirname, "..", "dist", "hoshi-flow-codex-hook.mjs");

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

function createPathVersionShim(dir: string, versionText: string): { binDir: string; exePath: string } {
  const binDir = path.join(dir, "path-bin");
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === "win32") {
    const exePath = path.join(binDir, "claude.cmd");
    fs.writeFileSync(exePath, `@echo off\r\necho ${versionText}\r\n`, "utf8");
    return { binDir, exePath };
  }
  const exePath = path.join(binDir, "claude");
  fs.writeFileSync(exePath, `#!/bin/sh\necho "${versionText}"\n`, { encoding: "utf8", mode: 0o755 });
  return { binDir, exePath };
}

describe("Claude Binary Version Preference & Activity-Aware Timeout", () => {
  it("prefers newer Claude Desktop bundled binary over older PATH CLI, and keeps newer PATH CLI", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-claude-ver-"));
    tmpDirs.push(dir);

    const appDir = path.join(dir, "ClaudeDesktop");
    const exeName = process.platform === "win32" ? "claude.exe" : "claude";
    const bundledExe = path.join(appDir, "claude-code", "2.1.355", "hash1", exeName);
    fs.mkdirSync(path.dirname(bundledExe), { recursive: true });
    fs.writeFileSync(bundledExe, "bundled", "utf8");

    // 1. Older PATH (2.1.322) vs newer bundled (2.1.355) -> pick bundled.
    const olderShim = createPathVersionShim(path.join(dir, "older"), "2.1.322 (Claude Code)");
    const pickedBundled = resolveClaudeBinary({
      PATH: olderShim.binDir,
      Path: olderShim.binDir,
      CLAUDE_DESKTOP_CONFIG_DIR: appDir,
      HOME: dir,
      USERPROFILE: dir,
    });
    expect(pickedBundled?.source).toBe("claude_desktop_bundled");
    expect(pickedBundled?.command).toBe(bundledExe);

    // 2. Newer PATH (2.2.10) vs older bundled (2.1.355) -> keep PATH.
    const newerShim = createPathVersionShim(path.join(dir, "newer"), "2.2.10 (Claude Code)");
    const pickedPath = resolveClaudeBinary({
      PATH: newerShim.binDir,
      Path: newerShim.binDir,
      CLAUDE_DESKTOP_CONFIG_DIR: appDir,
      HOME: dir,
      USERPROFILE: dir,
    });
    expect(pickedPath?.source).toBe("path");
    expect(pickedPath?.command).toBe(newerShim.exePath);
  });

  it("keeps active Claude CLI alive via transcript growth past idle timeout, and kills truly idle or max-duration runs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-claude-timeout-"));
    tmpDirs.push(dir);
    const projectsDir = path.join(dir, "projects");
    const projSubdir = path.join(projectsDir, "proj-a");
    fs.mkdirSync(projSubdir, { recursive: true });

    const store = new StateStore(dir);

    // The watchdog starts at spawn, before a cold Windows Node process reads
    // stdin. Scale the mock cadence and both deadlines together so the same
    // number of idle windows elapse in each scenario.
    const scale = process.platform === "win32" ? 6 : 2;
    const deadline = (ms: number) => String(ms * scale);
    const mockScript = path.join(dir, "mock-claude-heartbeat.mjs");
    fs.writeFileSync(
      mockScript,
      `
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("2.1.999-mock (Claude Code)\\n");
  process.exit(0);
}
for await (const _chunk of process.stdin) { /* drain */ }

const idxS = args.indexOf("--session-id");
const idxR = args.indexOf("--resume");
const sid = idxS >= 0 ? args[idxS + 1] : idxR >= 0 ? args[idxR + 1] : "11111111-1111-4111-8111-111111111111";
const mode = process.env.MOCK_MODE || "heartbeat";
const jsonl = path.join(${JSON.stringify(projSubdir)}, sid + ".jsonl");

if (mode === "heartbeat") {
  for (let i = 0; i < 8; i += 1) {
    fs.appendFileSync(jsonl, JSON.stringify({ type: "assistant", step: i, ts: Date.now() }) + "\\n");
    await new Promise((r) => setTimeout(r, ${120 * scale}));
  }
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: sid, result: "HEARTBEAT_DONE" }) + "\\n");
  process.exit(0);
}

if (mode === "infinite_heartbeat") {
  setInterval(() => {
    fs.appendFileSync(jsonl, JSON.stringify({ type: "assistant", ts: Date.now() }) + "\\n");
  }, ${80 * scale});
  await new Promise((r) => setTimeout(r, 60_000));
}

// hang silently with active timer handle
await new Promise((r) => setTimeout(r, 60_000));
`,
      "utf8",
    );

    // Case 1: Transcript growth alone keeps the child alive for >2 idle windows.
    const mgrHeartbeat = new ClaudeSessionManager(store, {
      env: {
        HOSHI_FLOW_CLAUDE_BIN: mockScript,
        HOSHI_FLOW_CLAUDE_PROJECTS_DIR: projectsDir,
        HOSHI_FLOW_CLAUDE_IDLE_TIMEOUT_MS: deadline(450),
        HOSHI_FLOW_CLAUDE_MAX_DURATION_MS: deadline(5000),
        MOCK_MODE: "heartbeat",
      },
      defaultCwd: dir,
    });
    cleanups.push(() => mgrHeartbeat.close());

    const msg1 = store.appendPeerMessage({
      from: "agy:aaaa1111-1111-4111-8111-111111111111",
      to: "claude:11111111-1111-4111-8111-111111111111",
      kind: "task",
      priority: "high",
      title: "Heartbeat task",
      message: "Run long active analysis",
    });
    const res1 = await mgrHeartbeat.wakeOrDispatch({
      targetPeer: "claude:11111111-1111-4111-8111-111111111111",
      message: msg1,
      waitSeconds: 20,
    });
    expect(res1.woken, res1.error).toBe(true);
    expect(res1.status).toBe("completed");
    expect(res1.replyText).toBe("HEARTBEAT_DONE");

    // Case 2: Truly idle hung process hits inactivity timeout!
    const mgrIdle = new ClaudeSessionManager(store, {
      env: {
        HOSHI_FLOW_CLAUDE_BIN: mockScript,
        HOSHI_FLOW_CLAUDE_PROJECTS_DIR: projectsDir,
        HOSHI_FLOW_CLAUDE_IDLE_TIMEOUT_MS: deadline(350),
        HOSHI_FLOW_CLAUDE_MAX_DURATION_MS: deadline(4000),
        MOCK_MODE: "hang",
      },
      defaultCwd: dir,
    });
    cleanups.push(() => mgrIdle.close());

    const msg2 = store.appendPeerMessage({
      from: "agy:aaaa1111-1111-4111-8111-111111111111",
      to: "claude:22222222-2222-4222-8222-222222222222",
      kind: "task",
      priority: "high",
      title: "Idle hang task",
      message: "Hang silently",
    });
    const res2 = await mgrIdle.wakeOrDispatch({
      targetPeer: "claude:22222222-2222-4222-8222-222222222222",
      message: msg2,
      waitSeconds: 5,
    });
    expect(res2.woken).toBe(false);
    expect(res2.error).toContain("of inactivity");

    // Case 3: Infinite heartbeat hits max duration ceiling!
    const mgrMax = new ClaudeSessionManager(store, {
      env: {
        HOSHI_FLOW_CLAUDE_BIN: mockScript,
        HOSHI_FLOW_CLAUDE_PROJECTS_DIR: projectsDir,
        HOSHI_FLOW_CLAUDE_IDLE_TIMEOUT_MS: deadline(350),
        HOSHI_FLOW_CLAUDE_MAX_DURATION_MS: deadline(750),
        MOCK_MODE: "infinite_heartbeat",
      },
      defaultCwd: dir,
    });
    cleanups.push(() => mgrMax.close());

    const msg3 = store.appendPeerMessage({
      from: "agy:aaaa1111-1111-4111-8111-111111111111",
      to: "claude:33333333-3333-4333-8333-333333333333",
      kind: "task",
      priority: "high",
      title: "Max duration task",
      message: "Loop forever",
    });
    const res3 = await mgrMax.wakeOrDispatch({
      targetPeer: "claude:33333333-3333-4333-8333-333333333333",
      message: msg3,
      waitSeconds: 12,
    });
    expect(res3.woken).toBe(false);
    expect(res3.error).toContain("maximum duration limit");
  }, 40_000);
});

describe("Codex External Writer Detection, Live Waiter Short-Circuit & Lifecycle Hooks", () => {
  it("distinguishes active external rollout turns from genuinely aborted turns, and polls until completion", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-codex-ext-"));
    tmpDirs.push(dir);
    const codexHome = path.join(dir, ".codex");
    const dayDir = path.join(codexHome, "sessions", "2026", "12", "24");
    fs.mkdirSync(dayDir, { recursive: true });

    const extThreadId = "01a2a783-c93c-7b42-a5d1-6b0f67c00627";
    const abortedThreadId = "01a2a783-0000-7000-8000-000000000002";
    const extRollout = path.join(dayDir, `rollout-2026-12-24T19-06-01-${extThreadId}.jsonl`);
    const abortedRollout = path.join(dayDir, `rollout-2026-12-24T19-06-01-${abortedThreadId}.jsonl`);

    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      extRollout,
      `${JSON.stringify({
        timestamp: nowIso,
        type: "event_msg",
        payload: { type: "item_completed", thread_id: extThreadId, turn_id: "turn_ext_1" },
      })}\n`,
      "utf8",
    );
    fs.writeFileSync(
      abortedRollout,
      `${JSON.stringify({
        timestamp: nowIso,
        type: "event_msg",
        payload: { type: "turn_aborted", thread_id: abortedThreadId, turn_id: "turn_abort_1" },
      })}\n`,
      "utf8",
    );

    // Direct helper checks
    const extCheck = inspectCodexExternalTurn({ threadId: extThreadId, codexHome, turnId: "turn_ext_1" });
    expect(extCheck.found).toBe(true);
    expect(extCheck.terminal).toBe("open");
    expect(extCheck.externallyInProgress).toBe(true);

    const abortedCheck = inspectCodexExternalTurn({
      threadId: abortedThreadId,
      codexHome,
      turnId: "turn_abort_1",
    });
    expect(abortedCheck.terminal).toBe("aborted");
    expect(abortedCheck.externallyInProgress).toBe(false);
    expect(isCodexWriterLockError("thread 01a2 already has an active writer")).toBe(true);

    // Mock App Server that returns stale "interrupted" status for external threads & rejects thread/resume with writer lock.
    const mockScript = `
const fs = require("fs");
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const extId = ${JSON.stringify(extThreadId)};
const extPath = ${JSON.stringify(extRollout)};
const abortedId = ${JSON.stringify(abortedThreadId)};
const abortedPath = ${JSON.stringify(abortedRollout)};
const codexHome = ${JSON.stringify(codexHome)};
const nowSec = Math.floor(Date.now() / 1000);
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock-codex/0.180", codexHome, platformFamily: "windows", platformOs: "windows" } });
    return;
  }
  if (msg.method === "thread/list") {
    if (msg.params?.archived) {
      send({ id: msg.id, result: { data: [], nextCursor: null } });
      return;
    }
    send({
      id: msg.id,
      result: {
        data: [
          { id: extId, name: "Desktop Active", preview: "working", cwd: codexHome, model: "gpt-6.3-astra", modelProvider: "openai", createdAt: nowSec - 60, updatedAt: nowSec, status: { type: "notLoaded" }, path: extPath, source: "vscode" },
          { id: abortedId, name: "Genuinely Aborted", preview: "stopped", cwd: codexHome, model: "gpt-6.3-astra", modelProvider: "openai", createdAt: nowSec - 60, updatedAt: nowSec, status: { type: "notLoaded" }, path: abortedPath, source: "vscode" }
        ],
        nextCursor: null,
      },
    });
    return;
  }
  if (msg.method === "thread/loaded/list" || msg.method === "model/list") {
    send({ id: msg.id, result: { data: [], nextCursor: null } });
    return;
  }
  if (msg.method === "thread/read") {
    const id = msg.params.threadId;
    send({
      id: msg.id,
      result: {
        thread: {
          id,
          name: id === extId ? "Desktop Active" : "Genuinely Aborted",
          preview: "working",
          cwd: codexHome,
          model: "gpt-6.3-astra",
          modelProvider: "openai",
          createdAt: nowSec - 60,
          updatedAt: nowSec,
          status: { type: "notLoaded" },
          path: id === extId ? extPath : abortedPath,
          source: "vscode",
        },
      },
    });
    return;
  }
  if (msg.method === "thread/turns/list") {
    const id = msg.params.threadId;
    const raw = fs.readFileSync(id === extId ? extPath : abortedPath, "utf8");
    const done = raw.includes("task_complete");
    send({
      id: msg.id,
      result: {
        data: [
          {
            id: id === extId ? "turn_ext_1" : "turn_abort_1",
            status: done ? "completed" : "interrupted",
            items: [{ type: "agentMessage", text: done ? "EXTERNAL_DONE_REPORT" : "working..." }],
            error: null,
            startedAt: nowSec - 30,
            completedAt: done ? nowSec : null,
            durationMs: done ? 30000 : null,
          },
        ],
        nextCursor: null,
      },
    });
    return;
  }
  if (msg.method === "thread/resume") {
    send({ id: msg.id, error: { code: -32000, message: "thread already has an active writer" } });
    return;
  }
  if (msg.id !== undefined) {
    send({ id: msg.id, result: {} });
  }
});
`;

    const store = new StateStore(dir);
    const client = new CodexAppServerClient({
      binaryPath: process.execPath,
      transportFactory: () =>
        new JsonRpcStdioTransport({ command: process.execPath, args: ["-e", mockScript] }),
    });
    const manager = new CodexSessionManager(client, store, dir);
    const core = new BridgeCore(manager, { env: { HOSHI_FLOW_DISABLE_CLAUDE_WAKE: "1" }, defaultCwd: dir });
    cleanups.push(() => core.close());
    await client.ensureConnected();

    // 1. listSessions accurately marks external active thread as inProgress + externalWriter!
    const sessions = await manager.listSessions();
    const extMeta = sessions.find((s) => s.sessionId === extThreadId);
    const abortedMeta = sessions.find((s) => s.sessionId === abortedThreadId);
    expect(extMeta?.turnStatus).toBe("inProgress");
    expect(extMeta?.status).toBe("externalActive");
    expect(extMeta?.externalWriter).toBe(true);
    expect(abortedMeta?.turnStatus).toBe("idle");
    expect(abortedMeta?.externalWriter).toBeUndefined();

    // 2. getReply(waitSeconds=0) reports inProgress + externalWriter (NOT false "interrupted")!
    const liveSnap = await manager.getReply({ sessionId: extThreadId, waitSeconds: 0 });
    expect(liveSnap.turnStatus).toBe("inProgress");
    expect(liveSnap.externalWriter).toBe(true);

    // Genuinely aborted thread still reports "interrupted".
    const abortedSnap = await manager.getReply({ sessionId: abortedThreadId, waitSeconds: 0 });
    expect(abortedSnap.turnStatus).toBe("interrupted");
    expect(abortedSnap.externalWriter).toBeUndefined();

    // 3. sendPeerMessage against writer-locked Codex classifies active_writer_locked cleanly.
    const lockedSend = await core.sendPeerMessage({
      fromSession: "agy:11111111-1111-4111-8111-111111111111",
      to: `codex:${extThreadId}`,
      kind: "task",
      title: "Locked Codex task",
      message: "Queue cleanly when Desktop holds writer lock",
    });
    expect(lockedSend.delivery).toBe("queued_for_codex");
    expect(lockedSend.codexWake?.reason).toBe("active_writer_locked");
    expect(lockedSend.deliveryHint).toContain("active external writer");

    // 4. Live-waiter short-circuit: when Codex long-polls getPeerMessages, sendPeerMessage delivers live without touching writer lock!
    const ackSeq = lockedSend.message.seq;
    await core.getPeerMessages({ sessionRef: `codex:${extThreadId}`, ackUpToSeq: ackSeq });
    const waiterPromise = core.getPeerMessages({
      sessionRef: `codex:${extThreadId}`,
      unreadOnly: true,
      waitSeconds: 5,
    });
    await new Promise((r) => setTimeout(r, 80));
    const liveDeliver = await core.sendPeerMessage({
      fromSession: "agy:11111111-1111-4111-8111-111111111111",
      to: `codex:${extThreadId}`,
      kind: "message",
      title: "Live waiter ping",
      message: "Direct delivery bypassing writer lock",
    });
    const waiterRes = await waiterPromise;
    expect(liveDeliver.delivery).toBe("delivered_live");
    expect(liveDeliver.codexWake?.method).toBe("live_waiter");
    expect(waiterRes.messages.some((m) => m.title === "Live waiter ping")).toBe(true);

    // 5. getReply(waitSeconds=3) waits for external rollout task_complete and returns completed reply!
    setTimeout(() => {
      fs.appendFileSync(
        extRollout,
        `${JSON.stringify({
          timestamp: new Date().toISOString(),
          type: "event_msg",
          payload: { type: "task_complete", thread_id: extThreadId, turn_id: "turn_ext_1" },
        })}\n`,
        "utf8",
      );
    }, 300);
    const waited = await manager.getReply({ sessionId: extThreadId, waitSeconds: 3 });
    expect(waited.turnStatus).toBe("completed");
    expect(waited.replyText).toContain("EXTERNAL_DONE_REPORT");
  }, 15_000);

  it("runs Codex lifecycle hook (SessionStart / UserPromptSubmit / Stop) without double-injecting live messages", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-codex-hook-"));
    tmpDirs.push(dir);
    const store = new StateStore(dir);
    const sid = "01a2a783-c93c-7b42-a5d1-6b0f67c00627";

    const startOut = processCodexHookEvent(
      { hook_event_name: "SessionStart", session_id: sid, cwd: dir },
      store,
      {},
    ) as { hookSpecificOutput?: { additionalContext?: string } };
    expect(startOut.hookSpecificOutput?.additionalContext).toContain(`codex:${sid}`);
    expect(store.readState().peers[`codex:${sid}`]?.cwd).toBe(dir);

    // Already delivered_live messages must NOT be re-injected by hooks.
    store.appendPeerMessage({
      from: "agy:11111111-1111-4111-8111-111111111111",
      to: `codex:${sid}`,
      kind: "task",
      priority: "high",
      title: "Already Live",
      message: "Should not duplicate",
      deliveryStatus: "delivered_live",
      deliveredTo: [`codex:${sid}`],
    });
    expect(
      processCodexHookEvent({ hook_event_name: "UserPromptSubmit", session_id: sid }, store, {}),
    ).toEqual({});

    // Queued message (e.g. from writer-lock fallback) IS injected on UserPromptSubmit once.
    store.appendPeerMessage({
      from: "agy:11111111-1111-4111-8111-111111111111",
      to: `codex:${sid}`,
      kind: "message",
      priority: "normal",
      title: "Queued Mail For Codex Desktop",
      message: "Please inspect audio stems.",
      deliveryStatus: "queued",
    });
    const promptOut = processCodexHookEvent(
      { hook_event_name: "UserPromptSubmit", thread_id: sid },
      store,
      {},
    ) as { hookSpecificOutput?: { additionalContext?: string } };
    expect(promptOut.hookSpecificOutput?.additionalContext).toContain("Queued Mail For Codex Desktop");
    expect(
      processCodexHookEvent({ hook_event_name: "UserPromptSubmit", session_id: sid }, store, {}),
    ).toEqual({});

    // Urgent queued task triggers Stop block ONCE and respects stop_hook_active=true.
    store.appendPeerMessage({
      from: "agy:11111111-1111-4111-8111-111111111111",
      to: `codex:${sid}`,
      kind: "task",
      priority: "high",
      title: "Urgent Queued Codex Task",
      message: "Handle before stopping.",
      deliveryStatus: "queued",
    });
    expect(
      processCodexHookEvent(
        { hook_event_name: "Stop", session_id: sid, stop_hook_active: true },
        store,
        {},
      ),
    ).toEqual({});

    const stopOut = processCodexHookEvent(
      { hook_event_name: "Stop", session_id: sid, stop_hook_active: false },
      store,
      {},
    ) as { decision?: string; reason?: string };
    expect(stopOut.decision).toBe("block");
    expect(stopOut.reason).toContain("Urgent Queued Codex Task");

    if (fs.existsSync(CODEX_HOOK_BUNDLE_PATH)) {
      const safeOut = execFileSync(process.execPath, [CODEX_HOOK_BUNDLE_PATH], {
        input: "{invalid",
        env: { ...process.env, HOSHI_FLOW_DATA_DIR: dir },
        encoding: "utf8",
        timeout: 5000,
      });
      expect(JSON.parse(safeOut)).toEqual({});
    }
  });
});
