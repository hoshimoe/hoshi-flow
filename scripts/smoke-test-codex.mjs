import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const agyServerPath = path.join(rootDir, "dist", "hoshi-flow-server.mjs");
const reverseServerPath = path.join(rootDir, "dist", "hoshi-flow-codex-mcp.mjs");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-smoke-"));
const testHttpPort = 47935;

function assert(cond, msg) {
  if (!cond) throw new Error(`Smoke assertion failed: ${msg}`);
}

async function run() {
  console.log(`[SMOKE] Starting Hoshi Flow MCP server (dataDir=${tmpDir})...`);
  const agyTransport = new StdioClientTransport({
    command: process.execPath,
    args: [agyServerPath],
    env: {
      ...process.env,
      HOSHI_FLOW_DATA_DIR: tmpDir,
      HOSHI_FLOW_HTTP_PORT: String(testHttpPort),
      HOSHI_FLOW_APP_HTML: path.join(rootDir, "dist", "ui", "app.html"),
    },
  });
  const agyClient = new Client({ name: "smoke-hoshi-flow-client", version: "0.2.0" });
  await agyClient.connect(agyTransport);

  try {
    // 1. Verify tools/list and ui:// resource
    const t0 = Date.now();
    const listToolsRes = await agyClient.listTools();
    console.log(`[SMOKE] Tools discovered (${listToolsRes.tools.length}): ${listToolsRes.tools.map((t) => t.name).join(", ")}`);
    assert(listToolsRes.tools.some((t) => t.name === "list_sessions"), "missing list_sessions");
    assert(listToolsRes.tools.some((t) => t.name === "send_message"), "missing send_message");
    assert(listToolsRes.tools.some((t) => t.name === "get_reply"), "missing get_reply");
    assert(listToolsRes.tools.some((t) => t.name === "handoff_session"), "missing handoff_session");
    assert(listToolsRes.tools.some((t) => t.name === "configure_model_defaults"), "missing configure_model_defaults");

    const listRes = await agyClient.callTool({
      name: "list_sessions",
      arguments: { includeArchived: true, limit: 5 },
    });
    const listMs = Date.now() - t0;
    assert(!listRes.isError, "list_sessions failed");
    const listSc = listRes.structuredContent;
    console.log(
      `[SMOKE] list_sessions ok in ${listMs}ms (connected=${listSc?.bridgeStatus?.connected}, sessions=${listSc?.sessions?.length})`,
    );
    assert(listSc?.bridgeStatus?.connected === true, "codex app-server not connected");

    // 2. Verify live Streamable HTTP reverse MCP + Codex reverse stdio proxy
    const runtimePath = path.join(tmpDir, "runtime.json");
    assert(fs.existsSync(runtimePath), "runtime.json not written");
    const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
    console.log(`[SMOKE] Reverse HTTP MCP active at ${runtime.url}`);

    const httpClient = new Client({ name: "smoke-codex-http", version: "0.2.0" });
    await httpClient.connect(
      new StreamableHTTPClientTransport(new URL(runtime.url), {
        requestInit: { headers: { Authorization: `Bearer ${runtime.token}` } },
      }),
    );
    try {
      const notifyRes = await httpClient.callTool({
        name: "notify_orchestrator",
        arguments: {
          role: "review",
          kind: "progress",
          title: "Smoke HTTP Reverse",
          message: "Direct Streamable HTTP reverse check passed",
        },
      });
      assert(!notifyRes.isError, "Streamable HTTP notify_orchestrator failed");
      console.log("[SMOKE] Streamable HTTP reverse MCP call passed.");
    } finally {
      await httpClient.close();
    }

    const revStdioClient = new Client({ name: "smoke-codex-stdio", version: "0.2.0" });
    await revStdioClient.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [reverseServerPath],
        env: { ...process.env, HOSHI_FLOW_DATA_DIR: tmpDir },
      }),
    );
    try {
      const proxyRes = await revStdioClient.callTool({
        name: "notify_orchestrator",
        arguments: {
          role: "test",
          kind: "progress",
          title: "Smoke Stdio Proxy",
          message: "Codex plugin stdio -> HTTP bridge passed",
        },
      });
      assert(!proxyRes.isError, "hoshi-flow-codex-mcp notify_orchestrator failed");
      assert(proxyRes.structuredContent?.mode === "live_http", "expected live_http forwarding");
      console.log("[SMOKE] Codex reverse stdio proxy -> live HTTP passed.");
    } finally {
      await revStdioClient.close();
    }

    // 3. Live ephemeral Codex App Server round-trip (thread/start + dynamicTools + turn/start + get_reply)
    console.log("[SMOKE] Running live ephemeral Codex turn with dynamicTools callback...");
    const sendRes = await agyClient.callTool({
      name: "send_message",
      arguments: {
        role: "review",
        ephemeral: true,
        sandbox: "read-only",
        effort: "low",
        message:
          "This is an automated workflow connectivity test. Do not run shell commands or inspect files. First call the tool `notify_orchestrator` with kind='progress', title='Live Dynamic Tool OK', message='Callback verified'. Then reply with the exact single token: FLOW_OK",
        wait_seconds: 90,
      },
    });
    assert(!sendRes.isError, `send_message failed: ${JSON.stringify(sendRes.content)}`);
    const sendSc = sendRes.structuredContent;
    console.log(
      `[SMOKE] Turn 1 status=${sendSc?.status}, sessionId=${sendSc?.sessionId}, error=${JSON.stringify(sendSc?.reply?.error ?? null)}, reply=${JSON.stringify(sendSc?.reply?.replyText?.slice(0, 120))}`,
    );
    assert(sendSc?.sessionId, "missing sessionId");
    assert(sendSc?.reply?.turnStatus === "completed", `expected completed, got ${sendSc?.reply?.turnStatus}`);
    assert(
      String(sendSc?.reply?.replyText || "").includes("FLOW_OK"),
      `expected FLOW_OK in reply, got: ${sendSc?.reply?.replyText}`,
    );

    // 4. Verify dynamicTools callback landed in Inbox
    const inboxRes = await agyClient.callTool({
      name: "get_bridge_inbox",
      arguments: { limit: 20 },
    });
    const inboxMessages = inboxRes.structuredContent?.messages ?? [];
    const hasDynamicCallback = inboxMessages.some(
      (m) => m.source === "dynamic_tool" && m.fromSessionId === sendSc.sessionId,
    );
    console.log(
      `[SMOKE] Inbox messages=${inboxMessages.length}, dynamicTools callback received=${hasDynamicCallback}`,
    );
    assert(hasDynamicCallback, "expected dynamic_tool callback message in inbox");

    // 5. Second turn on the same ephemeral session (multi-turn continuation)
    console.log("[SMOKE] Running follow-up turn on same session...");
    const turn2Res = await agyClient.callTool({
      name: "send_message",
      arguments: {
        session_id: sendSc.sessionId,
        effort: "low",
        message: "Reply with the exact single token: TURN2_OK",
        wait_seconds: 60,
      },
    });
    assert(!turn2Res.isError, "turn 2 send_message failed");
    const turn2Sc = turn2Res.structuredContent;
    console.log(
      `[SMOKE] Turn 2 action=${turn2Sc?.action}, status=${turn2Sc?.status}, error=${JSON.stringify(turn2Sc?.reply?.error ?? null)}, reply=${JSON.stringify(turn2Sc?.reply?.replyText?.slice(0, 80))}`,
    );
    assert(
      String(turn2Sc?.reply?.replyText || "").includes("TURN2_OK"),
      `expected TURN2_OK, got: ${turn2Sc?.reply?.replyText}`,
    );

    console.log("[SMOKE] ALL LIVE HOSHI FLOW CHECKS PASSED!");
  } finally {
    await agyClient.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error("[SMOKE] FAILED:", err);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
});
