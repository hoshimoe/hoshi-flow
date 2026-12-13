import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAppServerClient } from "../src/codex/appServerClient.js";
import { JsonRpcStdioTransport } from "../src/codex/jsonRpcTransport.js";
import { CodexSessionManager } from "../src/codex/sessionManager.js";
import { processAgyHookEvent } from "../src/hooks/agyHook.js";
import { reconcileBridgeRuntimeInfo } from "../src/server/agyMcpServer.js";
import { BridgeCore } from "../src/server/bridgeCore.js";
import { CodexReverseHttpServer } from "../src/server/codexReverseHttp.js";
import { createCodexReverseStdioServer } from "../src/server/codexReverseStdio.js";
import { resolveProjectIdForCwd } from "../src/shared/agyConversations.js";
import { StateStore } from "../src/shared/stateStore.js";
import { HoshiFlowAgySidecar } from "../src/sidecar/agySidecar.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_BUNDLE_PATH = path.resolve(__dirname, "..", "dist", "hoshi-flow-hook.mjs");

const TINY_MOCK_CODEX = `
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock/1", codexHome: "/tmp", platformFamily: "windows", platformOs: "windows" } });
  } else if (msg.method === "thread/list" || msg.method === "thread/loaded/list" || msg.method === "model/list") {
    send({ id: msg.id, result: { data: [], nextCursor: null } });
  } else if (msg.id !== undefined) {
    send({ id: msg.id, result: {} });
  }
});
`;

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeMockAgentApi(dir: string, logPath: string, opts: { failMessage?: string } = {}): string {
  const scriptPath = path.join(dir, "mock-agentapi.mjs");
  const script = `
import fs from "node:fs";
const logPath = ${JSON.stringify(logPath)};
const failMessage = ${JSON.stringify(opts.failMessage ?? "")};
const entry = {
  argv: process.argv.slice(2),
  lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS || "",
  csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || "",
  projectId: process.env.ANTIGRAVITY_PROJECT_ID || "",
};
fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n", "utf8");
if (failMessage) {
  process.stderr.write(JSON.stringify({ response: {}, error: failMessage }) + "\\n");
  process.exit(1);
}
const cmd = process.argv[2];
if (cmd === "send-message") {
  const ddIdx = process.argv.indexOf("--");
  const pos = ddIdx >= 0 ? process.argv.slice(ddIdx + 1) : process.argv.slice(-2);
  process.stdout.write(JSON.stringify({ response: { sendMessage: { recipientId: pos[0], content: pos[1] } } }) + "\\n");
} else if (cmd === "new-conversation") {
  const ddIdx = process.argv.indexOf("--");
  const pos = ddIdx >= 0 ? process.argv.slice(ddIdx + 1) : process.argv.slice(-1);
  process.stdout.write(JSON.stringify({ response: { newConversation: { prompt: pos[0], conversationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" } } }) + "\\n");
} else {
  process.stdout.write(JSON.stringify({ response: {} }) + "\\n");
}
`;
  fs.writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

interface MockLsServer {
  address: string;
  token: string;
  requests: Array<{ path: string; csrf: string | undefined; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}

async function startMockLsServer(opts: {
  token?: string;
  createStatus?: number;
  createdId?: string;
} = {}): Promise<MockLsServer> {
  const token = opts.token ?? "test-csrf-token-123456";
  const requests: MockLsServer["requests"] = [];
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const body = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};
      const csrf = req.headers["x-antigravity-csrf-token"] as string | undefined;
      requests.push({ path: req.url || "", csrf, body });
      if (csrf !== token) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthenticated: invalid CSRF token" }));
        return;
      }
      if (req.url?.endsWith("/ListConversations")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ conversations: [] }));
        return;
      }
      if (req.url?.endsWith("/CreateConversation")) {
        const status = opts.createStatus ?? 200;
        res.writeHead(status, { "Content-Type": "application/json" });
        if (status !== 200) {
          res.end(JSON.stringify({ error: "forced create error" }));
          return;
        }
        res.end(
          JSON.stringify({
            conversation: {
              id: opts.createdId ?? "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
              state: { runState: "RUN_STATE_RUNNING" },
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({}));
    });
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    address: `127.0.0.1:${port}`,
    token,
    requests,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

function createCore(store: StateStore, env: NodeJS.ProcessEnv = {}): {
  manager: CodexSessionManager;
  core: BridgeCore;
} {
  const client = new CodexAppServerClient({
    binaryPath: process.execPath,
    transportFactory: () =>
      new JsonRpcStdioTransport({
        command: process.execPath,
        args: ["-e", TINY_MOCK_CODEX],
      }),
  });
  const manager = new CodexSessionManager(client, store, store.dataDir);
  const core = new BridgeCore(manager, { env });
  return { manager, core };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("AGY Live Wakeup, Conversation Creation, Sidecar & Runtime Healing", () => {
  it("wakes existing AGY conversation via cached agy-ls.json without hook double-injection, and rolls back cleanly on wake error", async () => {
    const dir = makeTempDir("hoshi-flow-wake-");
    const store = new StateStore(dir);
    const logPath = path.join(dir, "agentapi.log");
    const mockAgentApi = writeMockAgentApi(dir, logPath);
    const targetConv = "6a79823a-08ad-4a5b-af60-b8b2c9cc2f6f";

    // Simulate synced LS runtime (note: BridgeCore's own env has NO ANTIGRAVITY_LS_ADDRESS / CSRF token!)
    store.writeAgyLsRuntime({
      lsAddress: "127.0.0.1:49999",
      csrfToken: "cached-csrf-secret",
      defaultProjectId: "proj-default",
      source: "shell_sync",
    });

    const { manager, core } = createCore(store, {
      HOSHI_FLOW_AGENTAPI_BIN: mockAgentApi,
    });

    try {
      // 1. Live wake from Codex -> existing AGY conversation
      const sent = await core.sendPeerMessage({
        fromSession: "codex:01a2703a-126c-7c82-b60a-422327a0d361",
        to: `agy:${targetConv}`,
        kind: "task",
        title: "二審請求 & 特殊字元 | %PATH%",
        message: "請唯讀審查第二版分鏡與聲音試樣。\n第二行內容。",
        files: ["index.html"],
      });

      expect(sent.ok).toBe(true);
      expect(sent.delivery).toBe("delivered_live");
      expect(sent.agyWake?.woken).toBe(true);
      expect(sent.agyWake?.method).toBe("agentapi");
      expect(sent.message.deliveryStatus).toBe("delivered_live");

      const calls = fs
        .readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { argv: string[]; lsAddress: string; csrfToken: string });
      expect(calls).toHaveLength(1);
      expect(calls[0].lsAddress).toBe("127.0.0.1:49999");
      expect(calls[0].csrfToken).toBe("cached-csrf-secret");
      expect(calls[0].argv[0]).toBe("send-message");
      expect(calls[0].argv).toContain("--");
      expect(calls[0].argv).toContain(targetConv);
      expect(calls[0].argv.at(-1)).toContain("請唯讀審查第二版分鏡與聲音試樣");
      expect(calls[0].argv.at(-1)).toContain("ack_up_to_seq=1");

      // 2. PreInvocation hook MUST NOT double-inject the already live-delivered message!
      const preOut = processAgyHookEvent(
        { hookEventName: "PreInvocation", conversationId: targetConv },
        store,
        {},
      );
      expect(preOut).toEqual({});

      // Yet get_peer_messages(unread_only=true) still shows it until acked!
      const unread = await core.getPeerMessages({
        sessionRef: `agy:${targetConv}`,
        unreadOnly: true,
      });
      expect(unread.messages).toHaveLength(1);
      expect(unread.messages[0].seq).toBe(1);

      // 3. deliver_live: false must queue without calling agentapi
      const queuedOnly = await core.sendPeerMessage({
        fromSession: "codex:01a2703a-126c-7c82-b60a-422327a0d361",
        to: `agy:${targetConv}`,
        kind: "message",
        title: "Quiet FYI",
        message: "Do not wake right now.",
        deliverLive: false,
      });
      expect(queuedOnly.delivery).toBe("queued_for_agy");
      expect(queuedOnly.message.noAutoWake).toBe(true);
      expect(fs.readFileSync(logPath, "utf8").trim().split("\n")).toHaveLength(1);

      // 4. Verify non-secret runtime metadata never exposes csrfToken
      const inbox = core.getBridgeInbox();
      expect(inbox.runtime.agyLsConnected).toBe(true);
      expect(inbox.runtime.agyLsSource).toBe("shell_sync");
      expect(JSON.stringify(inbox)).not.toContain("cached-csrf-secret");
    } finally {
      await manager.close();
    }

    // 5. Failed wake (stale CSRF) rolls back message to queued so PreInvocation hook delivers it!
    const failLogPath = path.join(dir, "agentapi-fail.log");
    const failingAgentApi = writeMockAgentApi(dir, failLogPath, {
      failMessage: "rpc error: code = Unauthenticated desc = missing CSRF token",
    });
    const { manager: mgr2, core: core2 } = createCore(store, {
      HOSHI_FLOW_AGENTAPI_BIN: failingAgentApi,
    });
    try {
      const failedWake = await core2.sendPeerMessage({
        fromSession: "codex:01a2703a-126c-7c82-b60a-422327a0d361",
        to: `agy:${targetConv}`,
        kind: "task",
        title: "Needs hook fallback",
        message: "Must roll back to queued on stale token.",
      });
      expect(failedWake.ok).toBe(true);
      expect(failedWake.delivery).toBe("queued_for_agy");
      expect(failedWake.agyWake?.woken).toBe(false);
      expect(failedWake.agyWake?.reason).toBe("stale_ls_runtime");
      expect(failedWake.message.deliveryStatus).toBe("queued");

      const hookFallback = processAgyHookEvent(
        { hookEventName: "PreInvocation", conversationId: targetConv },
        store,
        {},
      );
      expect(JSON.stringify(hookFallback)).toContain("Needs hook fallback");
    } finally {
      await mgr2.close();
    }
  });

  it("spawns new:agy via cached agy-ls.json with cwd-matched projectId and falls back to agentapi new-conversation", async () => {
    const dir = makeTempDir("hoshi-flow-spawn-");
    const store = new StateStore(dir);
    const mockLs = await startMockLsServer({
      createdId: "12345678-1234-4123-8123-123456789abc",
    });

    try {
      const wsDir = path.join(dir, "workspace-alpha");
      store.syncAgyLsRuntimeFromEnv(
        {
          ANTIGRAVITY_LS_ADDRESS: mockLs.address,
          ANTIGRAVITY_CSRF_TOKEN: mockLs.token,
          ANTIGRAVITY_PROJECT_ID: "proj-alpha-001",
        },
        { source: "shell_sync", cwd: wsDir, throttleMs: 0 },
      );

      // Verify nested cwd resolves to parent workspace projectId
      const resolvedProj = resolveProjectIdForCwd(
        path.join(wsDir, "sub", "nested"),
        undefined,
        {},
        {
          lsAddress: mockLs.address,
          csrfToken: mockLs.token,
          defaultProjectId: "proj-fallback",
          workspaceProjectIds: store.readAgyLsRuntime()?.workspaceProjectIds,
          source: "shell_sync",
        },
      );
      expect(resolvedProj).toBe("proj-alpha-001");

      // MCP server env intentionally lacks ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN
      const { manager, core } = createCore(store, {});
      try {
        const res = await core.sendPeerMessage({
          fromSession: "codex:01a2703a-126c-7c82-b60a-422327a0d361",
          to: "new:agy",
          kind: "task",
          title: "Independent Director Review",
          message: "Please review storyboard v2.",
          cwd: path.join(wsDir, "sub"),
          model: "pro",
        });

        expect(res.ok).toBe(true);
        expect(res.delivery).toBe("delivered_live");
        expect(res.targetPeer).toBe("agy:12345678-1234-4123-8123-123456789abc");
        expect(res.agyConversation?.created).toBe(true);
        expect(res.agyConversation?.method).toBe("conversation_service");

        const createReq = mockLs.requests.find((r) => r.path.endsWith("/CreateConversation"));
        expect(createReq).toBeDefined();
        expect(createReq?.csrf).toBe(mockLs.token);
        expect(createReq?.body.projectId).toBe("proj-alpha-001");
        expect(createReq?.body.model).toBe("pro");
      } finally {
        await manager.close();
      }
    } finally {
      await mockLs.close();
    }

    // Also verify agentapi new-conversation fallback when CreateConversation returns HTTP 500
    const errLs = await startMockLsServer({ createStatus: 500 });
    const logPath = path.join(dir, "fallback-agentapi.log");
    const mockAgentApi = writeMockAgentApi(dir, logPath);
    try {
      store.writeAgyLsRuntime({
        lsAddress: errLs.address,
        csrfToken: errLs.token,
        source: "shell_sync",
      });
      const { manager, core } = createCore(store, {
        HOSHI_FLOW_AGENTAPI_BIN: mockAgentApi,
      });
      try {
        const res = await core.sendPeerMessage({
          fromSession: "codex:01a2703a-126c-7c82-b60a-422327a0d361",
          to: "new:agy",
          title: "Fallback Spawn Test",
          message: "Should fall back to agentapi new-conversation.",
        });
        expect(res.delivery).toBe("delivered_live");
        expect(res.agyConversation?.created).toBe(true);
        expect(res.agyConversation?.method).toBe("agentapi");
        expect(res.targetPeer).toBe("agy:cccccccc-cccc-4ccc-8ccc-cccccccccccc");
      } finally {
        await manager.close();
      }
    } finally {
      await errLs.close();
    }
  });

  it("wakes and spawns AGY directly from Codex offline stdio fallback even when live bridge runtime.json is absent", async () => {
    const dir = makeTempDir("hoshi-flow-codex-offline-wake-");
    const store = new StateStore(dir);
    const logPath = path.join(dir, "codex-offline-agentapi.log");
    const mockAgentApi = writeMockAgentApi(dir, logPath);
    const mockLs = await startMockLsServer({
      createdId: "99998888-1234-4123-8123-123456789abc",
    });

    try {
      store.writeAgyLsRuntime({
        lsAddress: mockLs.address,
        csrfToken: mockLs.token,
        source: "sidecar",
      });

      const stdioServer = createCodexReverseStdioServer(dir, {
        HOSHI_FLOW_AGENTAPI_BIN: mockAgentApi,
      });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: "codex-offline-test", version: "0.4.2" });
      await Promise.all([stdioServer.connect(sT), mcpClient.connect(cT)]);

      try {
        // 1. Existing AGY conversation wakes directly without runtime.json
        const wakeRes = await mcpClient.callTool({
          name: "send_peer_message",
          arguments: {
            from_session: "codex:01a2703a-126c-7c82-b60a-422327a0d361",
            to: "agy:6a79823a-08ad-4a5b-af60-b8b2c9cc2f6f",
            kind: "task",
            title: "Direct Offline Wake",
            message: "Wake AGY directly even while MCP bridge is not running.",
          },
        });
        const wakeData = wakeRes.structuredContent as Record<string, unknown>;
        expect(wakeData.mode).toBe("direct_agy_ls");
        expect(wakeData.delivery).toBe("delivered_live");

        // 2. new:agy spawns directly without runtime.json
        const spawnRes = await mcpClient.callTool({
          name: "send_peer_message",
          arguments: {
            from_session: "codex:01a2703a-126c-7c82-b60a-422327a0d361",
            to: "new:agy",
            kind: "task",
            title: "Direct Offline Spawn",
            message: "Spawn new AGY directly.",
          },
        });
        const spawnData = spawnRes.structuredContent as Record<string, unknown>;
        expect(spawnData.mode).toBe("direct_agy_ls");
        expect(spawnData.delivery).toBe("delivered_live");
        expect(spawnData.targetPeer).toBe("agy:99998888-1234-4123-8123-123456789abc");
      } finally {
        await Promise.allSettled([mcpClient.close(), stdioServer.close()]);
      }
    } finally {
      await mockLs.close();
    }
  });

  it("runs HoshiFlowAgySidecar to publish agy-ls.json, serve authenticated /wake, and sweep newly queued AGY messages", async () => {
    const dir = makeTempDir("hoshi-flow-sidecar-");
    const store = new StateStore(dir);
    const logPath = path.join(dir, "sidecar-agentapi.log");
    const mockAgentApi = writeMockAgentApi(dir, logPath);
    const targetConv = "77776666-5555-4444-8333-222211110000";

    // Pre-existing historical queued message before sidecar startup must NOT be auto-woken
    store.appendPeerMessage({
      from: "codex:old",
      to: `agy:${targetConv}`,
      kind: "message",
      priority: "normal",
      title: "Historical message",
      message: "Must not trigger on sidecar start.",
      deliveryStatus: "queued",
    });

    await new Promise((r) => setTimeout(r, 30));

    const sidecar = new HoshiFlowAgySidecar({
      store,
      env: {
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:49998",
        ANTIGRAVITY_CSRF_TOKEN: "sidecar-csrf-secret",
        ANTIGRAVITY_PROJECT_ID: "sidecar-proj",
        HOSHI_FLOW_AGENTAPI_BIN: mockAgentApi,
      },
      refreshIntervalMs: 0,
      sweepIntervalMs: 0,
    });

    const started = await sidecar.start();
    try {
      expect(started.hasLs).toBe(true);
      const saved = store.readAgyLsRuntime();
      expect(saved?.source).toBe("sidecar");
      expect(saved?.sidecarUrl).toBe(started.url);

      // Unauthenticated request to /wake must fail with 401
      const unauth = await fetch(`${started.url}/wake`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: targetConv, message: "hi" }),
      });
      expect(unauth.status).toBe(401);

      // BridgeCore routes through sidecar /wake when sidecarUrl is published
      const { manager, core } = createCore(store, {});
      try {
        const res = await core.sendPeerMessage({
          fromSession: "codex:01a2703a",
          to: `agy:${targetConv}`,
          kind: "task",
          title: "Via Sidecar Wake",
          message: "Routed through HoshiFlowAgySidecar.",
        });
        expect(res.delivery).toBe("delivered_live");
        expect(res.agyWake?.method).toBe("sidecar");
      } finally {
        await manager.close();
      }

      // Background sweep wakes newly queued messages written offline, but skips noAutoWake & historical
      store.appendPeerMessage({
        from: "codex:offline",
        to: `agy:${targetConv}`,
        kind: "task",
        priority: "high",
        title: "Offline Queued To Sweep",
        message: "Should be swept and woken.",
        deliveryStatus: "queued",
      });
      store.appendPeerMessage({
        from: "codex:offline",
        to: `agy:${targetConv}`,
        kind: "message",
        priority: "normal",
        title: "Opt-out Quiet Message",
        message: "Should NOT be swept.",
        noAutoWake: true,
        deliveryStatus: "queued",
      });

      const swept = await sidecar.sweepQueuedAgyMessages();
      expect(swept).toBe(1);

      const logLines = fs.readFileSync(logPath, "utf8").trim().split("\n");
      expect(logLines).toHaveLength(2);
      expect(logLines[1]).toContain("Offline Queued To Sweep");
    } finally {
      await sidecar.close();
    }

    // Owned agy-ls.json is cleaned up on graceful sidecar shutdown
    expect(store.readAgyLsRuntime()).toBeNull();
  });

  it("protects primary runtime.json from secondary ephemeral overwrite and self-heals when deleted or stale", async () => {
    const dir = makeTempDir("hoshi-flow-runtime-heal-");
    const store = new StateStore(dir);
    const { manager, core } = createCore(store, {});
    const httpSrv = new CodexReverseHttpServer(core, { port: 0 });
    const started = await httpSrv.start();

    try {
      const primaryInfo = {
        url: started.url,
        port: started.port,
        token: started.token,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        codexBinary: "mock",
        codexVersion: "0.177",
        dataDir: dir,
      };
      expect(await reconcileBridgeRuntimeInfo(store, primaryInfo, { isPrimaryPort: true })).toBe(true);
      expect(store.readRuntimeInfo()?.port).toBe(started.port);

      // Secondary process on ephemeral port must NOT clobber healthy primary runtime.json
      const secondaryInfo = {
        ...primaryInfo,
        url: "http://127.0.0.1:55555/mcp",
        port: 55555,
        token: "secondary-token",
        pid: process.pid + 100000,
      };
      expect(await reconcileBridgeRuntimeInfo(store, secondaryInfo, { isPrimaryPort: false })).toBe(false);
      expect(store.readRuntimeInfo()?.port).toBe(started.port);

      // If runtime.json disappears, reconcile restores it immediately
      store.clearRuntimeInfoIfOwned(process.pid);
      expect(store.readRuntimeInfo()).toBeNull();
      expect(await reconcileBridgeRuntimeInfo(store, primaryInfo, { isPrimaryPort: true })).toBe(true);
      expect(store.readRuntimeInfo()?.port).toBe(started.port);

      // If runtime.json points to a dead PID/unreachable port, reconcile overwrites it
      store.writeRuntimeInfo({
        ...primaryInfo,
        url: "http://127.0.0.1:1/mcp",
        port: 1,
        pid: 999999999,
      });
      expect(await reconcileBridgeRuntimeInfo(store, primaryInfo, { isPrimaryPort: false })).toBe(true);
      expect(store.readRuntimeInfo()?.port).toBe(started.port);
    } finally {
      await Promise.allSettled([httpSrv.close(), manager.close()]);
    }
  });

  it("syncs and verifies LS runtime via dist/hoshi-flow-hook.mjs --sync-ls-env without printing csrfToken", async () => {
    if (!fs.existsSync(HOOK_BUNDLE_PATH)) return;
    const dir = makeTempDir("hoshi-flow-sync-cli-");
    const mockLs = await startMockLsServer({ token: "super-secret-csrf-xyz" });
    try {
      const { stdout } = await execFileAsync(process.execPath, [HOOK_BUNDLE_PATH, "--sync-ls-env"], {
        env: {
          ...process.env,
          HOSHI_FLOW_DATA_DIR: dir,
          ANTIGRAVITY_LS_ADDRESS: mockLs.address,
          ANTIGRAVITY_CSRF_TOKEN: mockLs.token,
          ANTIGRAVITY_PROJECT_ID: "proj-sync-test",
        },
        encoding: "utf8",
        timeout: 5000,
      });
      expect(stdout).not.toContain("super-secret-csrf-xyz");
      const parsed = JSON.parse(stdout) as { ok: boolean; lsAddress: string; defaultProjectId: string };
      expect(parsed.ok).toBe(true);
      expect(parsed.lsAddress).toBe(mockLs.address);
      expect(parsed.defaultProjectId).toBe("proj-sync-test");

      const store = new StateStore(dir);
      expect(store.readAgyLsRuntime()?.csrfToken).toBe("super-secret-csrf-xyz");
    } finally {
      await mockLs.close();
    }
  });

  it("wakes AGY workflow owner and newly unblocked AGY assignee on updateWorkflowTask", async () => {
    const dir = makeTempDir("hoshi-flow-wf-wake-");
    const store = new StateStore(dir);
    const logPath = path.join(dir, "wf-wake-agentapi.log");
    const mockAgentApi = writeMockAgentApi(dir, logPath);
    const ownerConv = "11110000-1111-4111-8111-111111111111";
    const downstreamConv = "22220000-2222-4222-8222-222222222222";

    store.writeAgyLsRuntime({
      lsAddress: "127.0.0.1:49997",
      csrfToken: "wf-csrf-token",
      source: "sidecar",
    });

    const { manager, core } = createCore(store, {
      HOSHI_FLOW_AGENTAPI_BIN: mockAgentApi,
    });
    try {
      const wf = await core.createWorkflow({
        title: "Wake DAG Test",
        goal: "Verify AGY owner and downstream assignee wake live",
        owner: `agy:${ownerConv}`,
        tasks: [
          { taskId: "dev", title: "Implement", role: "dev" },
          {
            taskId: "review",
            title: "AGY Review",
            assignee: `agy:${downstreamConv}`,
            dependsOn: ["dev"],
          },
        ],
      });

      await core.updateWorkflowTask({
        workflowId: wf.workflow.workflowId,
        taskId: "dev",
        status: "done",
        resultSummary: "All tests green.",
        updatedBy: "codex:01a2703a-126c-7c82-b60a-422327a0d361",
      });

      const calls = fs
        .readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { argv: string[] });
      expect(calls).toHaveLength(2);
      const recipients = calls.map((c) => {
        const dd = c.argv.indexOf("--");
        return c.argv[dd + 1];
      });
      expect(recipients).toEqual([ownerConv, downstreamConv]);
    } finally {
      await manager.close();
    }
  });
});
