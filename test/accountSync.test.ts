import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexAppServerClient, CodexAuthChangedError } from "../src/codex/appServerClient.js";
import { JsonRpcStdioTransport } from "../src/codex/jsonRpcTransport.js";
import { CodexSessionManager } from "../src/codex/sessionManager.js";
import { BridgeCore } from "../src/server/bridgeCore.js";
import { CodexReverseHttpServer } from "../src/server/codexReverseHttp.js";
import { StateStore } from "../src/shared/stateStore.js";

// Each child snapshots a synthetic login exactly once, like the stale server.
// Turn IDs identify which child actually received input.
const server = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const file = path.join(process.env.CODEX_HOME, "auth.json");
const login = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "none";
const send = obj => process.stdout.write(JSON.stringify(obj) + "\n");
let n = 0;
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {id, method, params} = JSON.parse(line);
  const reply = result => send({id, result});
  if (method === "initialize") return reply({codexHome:process.env.CODEX_HOME});
  if (method === "initialized") return;
  if (method === "thread/start" || method === "thread/resume") {
    const tid = params.threadId || "thread-" + process.pid + "-" + (++n);
    if (params.cwd === "switch") fs.writeFileSync(file, "during-thread-start");
    return reply({thread:{id:tid},cwd:params.cwd});
  }
  if (method === "turn/start" || method === "review/start") {
    const turn = {id:login + "-" + (++n),status:"inProgress"};
    if (params.input?.[0]?.text === "fast" || params.target?.instructions === "fast") {
      const done = {method:"turn/completed",params:{threadId:params.threadId,turn:{...turn,status:"completed"}}};
      process.stdout.write([JSON.stringify({id,result:{turn}}),JSON.stringify(done),""].join("\n"));
      return;
    }
    return reply({turn});
  }
  if (method === "turn/interrupt") {
    send({method:"turn/completed",params:{threadId:params.threadId,turn:{id:params.turnId,status:"interrupted"}}});
  }
  reply({});
});
`;

describe("Codex login synchronization", () => {
  let home: string;
  let file: string;
  let client: CodexAppServerClient;
  let manager: CodexSessionManager;
  let spawns: number;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "hf-login-"));
    vi.stubEnv("CODEX_HOME", home);
    file = path.join(home, "auth.json");
    fs.writeFileSync(file, "A");
    spawns = 0;
    client = new CodexAppServerClient({
      binaryPath: process.execPath,
      transportFactory: () => {
        spawns++;
        return new JsonRpcStdioTransport({ command: process.execPath, args: ["-e", server] });
      },
    });
    manager = new CodexSessionManager(client, new StateStore(home), home, { idleUnsubscribeMs: -1 });
  });

  afterEach(async () => {
    await manager.close();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("refreshes an idle child before dispatch and defers background sync during a turn", async () => {
    await client.ensureConnected();
    fs.writeFileSync(file, "changed");
    await manager.syncLogin();
    expect(spawns).toBe(2);
    const turn = await manager.sendMessage({ message: "check" });
    expect(turn.turnId).toMatch(/^changed-/);
    fs.writeFileSync(file, "next");
    await manager.syncLogin();
    expect(spawns).toBe(2);
    await manager.interruptSession({ sessionId: turn.sessionId });
    await manager.syncLogin();
    expect(spawns).toBe(3);
  });

  it("reuses an unchanged child and resumes the bound thread after atomic replacement", async () => {
    const msg = { role: "dev" as const, message: "check" };
    const first = await manager.sendMessage(msg);
    expect(first.turnId).toMatch(/^A-/);
    await manager.interruptSession({ sessionId: first.sessionId });
    const next = await manager.sendMessage(msg);
    expect(spawns).toBe(1);
    await manager.interruptSession({ sessionId: next.sessionId });

    const time = fs.statSync(file).mtime;
    fs.writeFileSync(file + ".new", "B");
    fs.utimesSync(file + ".new", time, time);
    fs.renameSync(file + ".new", file);
    const resume = vi.spyOn(client, "threadResume");
    const result = await manager.sendMessage(msg);
    expect(result.turnId).toMatch(/^B-/);
    expect(result.sessionId).toBe(first.sessionId);
    expect(resume).toHaveBeenCalledOnce();
    expect(spawns).toBe(2);
  });

  it("blocks start, review and steer while busy without killing the running child", async () => {
    const first = await manager.sendMessage({ role: "dev", message: "run" });
    const pid = client.pid;
    fs.writeFileSync(file, "changed");
    for (const mode of ["start", "review", "steer", "auto"] as const) {
      await expect(manager.sendMessage({ role: "dev", mode, message: "wait" }))
        .rejects.toBeInstanceOf(CodexAuthChangedError);
    }
    expect(client.pid).toBe(pid);
    await manager.interruptSession({ sessionId: first.sessionId });
    const result = await manager.sendMessage({ mode: "review", message: "now" });
    expect(result.turnId).toMatch(/^changed-/);
    expect(spawns).toBe(2);
  });

  it("shares one replacement across parallel sends and follows logout and login", async () => {
    await client.ensureConnected();
    fs.unlinkSync(file);
    const msg = { mode: "start" as const, message: "check" };
    const results = await Promise.all([manager.sendMessage(msg), manager.sendMessage(msg)]);
    expect(spawns).toBe(2);
    for (const result of results) {
      expect(result.turnId).toMatch(/^none-/);
      await manager.interruptSession({ sessionId: result.sessionId });
    }
    fs.writeFileSync(file, "C");
    expect((await manager.sendMessage(msg)).turnId).toMatch(/^C-/);
    expect(spawns).toBe(3);
  });

  it.each(["start", "review"] as const)("preserves early completion for %s", async (mode) => {
    const result = await manager.sendMessage({ mode, message: "fast", waitSeconds: 1 });
    expect(result.status).toBe("completed");
    fs.writeFileSync(file, "next");
    const next = await manager.sendMessage({ mode: "start", message: "check" });
    expect(next.turnId).toMatch(/^next-/);
  });

  it("does not silently continue on a replacement child after a crash", async () => {
    await client.ensureConnected();
    const pid = client.pid!;
    await expect(client.withCurrentLogin(() => false, async () => {
      const exited = new Promise<void>((resolve) => client.once("disconnect", resolve));
      process.kill(pid);
      await exited;
      fs.writeFileSync(file, "next");
      await client.threadStart({});
    })).rejects.toBeInstanceOf(CodexAuthChangedError);
    expect(spawns).toBe(1);
    expect((await manager.sendMessage({ message: "fresh" })).turnId).toMatch(/^next-/);
  });

  it("preserves the login rejection when the child dies during a UUID lookup", async () => {
    await client.ensureConnected();
    const pid = client.pid!;
    const exited = new Promise<void>((resolve) => client.once("disconnect", resolve));
    vi.spyOn(client, "threadList").mockImplementation(async ({ archived } = {}) => {
      if (!archived) process.kill(pid);
      await exited;
      fs.writeFileSync(file, "switched");
      throw new Error("lookup interrupted");
    });
    const sessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    await expect(manager.sendMessage({ sessionId, message: "stop" })).rejects.toBeInstanceOf(CodexAuthChangedError);
    expect(spawns).toBe(1);
    expect(manager.store.readState().peerMessages).toHaveLength(0);
  });

  it("shutdown cancels a pending login restart", async () => {
    await client.ensureConnected();
    fs.writeFileSync(file, "next");
    client.once("disconnect", () => { void manager.close(); });
    await expect(manager.sendMessage({ message: "stop" })).rejects.toThrow(/closed/);
    expect(client.pid).toBeNull();
    expect(spawns).toBe(1);
  });

  it("returns a retryable rejection over HTTP without queueing or triggering offline wake", async () => {
    const http = new CodexReverseHttpServer(new BridgeCore(manager, { env: {} }), { port: 0 });
    const { url, token } = await http.start();
    try {
      await manager.sendMessage({ message: "busy" });
      fs.writeFileSync(file, "changed");
      const before = manager.store.readState().peerMessages.length;
      const result = await fetch(url.replace(/\/mcp$/, "/rpc/tool"), {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({
          tool: "send_peer_message", arguments: { to: "new:codex", title: "test", message: "wait" },
        }),
      });
      expect(await result.json()).toMatchObject({
        ok: true, result: { ok: false, code: "codex_login_changed", retryable: true },
      });
      expect(manager.store.readState().peerMessages.length).toBe(before);
      expect(spawns).toBe(1);
    } finally {
      await http.close();
    }
  });

  it("does not submit a turn if the file changes after thread/start", async () => {
    manager.bindRoleSession("dev", "previous");
    await expect(manager.sendMessage({ mode: "start", role: "dev", message: "stop", cwd: "switch" }))
      .rejects.toBeInstanceOf(CodexAuthChangedError);
    expect(manager.store.getRoleBinding("dev")).toBe("previous");
    const result = await manager.sendMessage({ mode: "start", message: "fresh" });
    expect(result.turnId).toMatch(/^during-thread-start-/);
    expect(spawns).toBe(2);
  });
});
