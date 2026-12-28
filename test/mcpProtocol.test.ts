import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as esbuild from "esbuild";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAppServerClient } from "../src/codex/appServerClient.js";
import { JsonRpcStdioTransport } from "../src/codex/jsonRpcTransport.js";
import { CodexSessionManager } from "../src/codex/sessionManager.js";
import {
  APP_MIME_TYPE,
  APP_RESOURCE_URI,
  createAgyMcpServer,
} from "../src/server/agyMcpServer.js";
import { BridgeCore } from "../src/server/bridgeCore.js";
import { CodexReverseHttpServer } from "../src/server/codexReverseHttp.js";
import { createCodexReverseStdioServer } from "../src/server/codexReverseStdio.js";
import { StateStore } from "../src/shared/stateStore.js";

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

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("MCP Protocol & Reverse Streamable HTTP / Stdio", () => {
  it("exposes AGY MCP App tool _meta, entrypoints, app-only visibility, and ui:// resource", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-bridge-mcp-"));
    tmpDirs.push(dir);
    const store = new StateStore(dir);
    const client = new CodexAppServerClient({
      binaryPath: process.execPath,
      transportFactory: () =>
        new JsonRpcStdioTransport({
          command: process.execPath,
          args: ["-e", TINY_MOCK_CODEX],
        }),
    });
    const manager = new CodexSessionManager(client, store);
    const core = new BridgeCore(manager, { env: {} });
    const agyServer = createAgyMcpServer({ core });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test-client", version: "0.1.0" });
    await Promise.all([agyServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    try {
      const listed = await mcpClient.listTools();
      const byName = new Map(listed.tools.map((t) => [t.name, t]));

      expect(byName.has("list_sessions")).toBe(true);
      expect(byName.has("send_message")).toBe(true);
      expect(byName.has("get_reply")).toBe(true);
      expect(byName.has("open_bridge_panel")).toBe(true);
      expect(byName.has("archive_session")).toBe(true);
      expect(byName.has("unarchive_session")).toBe(true);
      expect(byName.has("list_agy_conversations")).toBe(true);
      expect(byName.has("list_claude_sessions")).toBe(true);
      expect(byName.has("get_session_context")).toBe(true);
      expect(byName.has("handoff_session")).toBe(true);
      expect(byName.has("configure_model_defaults")).toBe(true);
      expect(byName.has("respond_codex_request")).toBe(true);
      expect(byName.has("send_peer_message")).toBe(true);
      expect(byName.has("get_peer_messages")).toBe(true);
      expect(byName.has("create_workflow")).toBe(true);
      expect(byName.has("get_workflow")).toBe(true);
      expect(byName.has("update_workflow_task")).toBe(true);
      expect(byName.has("dispatch_workflow_task")).toBe(true);
      expect(byName.has("app_get_dashboard_state")).toBe(true);
      expect(byName.has("app_set_ui_preferences")).toBe(true);
      expect(byName.size).toBe(24);

      // Verify MCP App _meta fields are serialized intact on tools/list
      const listSessionsMeta = byName.get("list_sessions")?._meta as Record<string, unknown>;
      expect((listSessionsMeta?.ui as Record<string, unknown>)?.resourceUri).toBe(APP_RESOURCE_URI);

      const panelMeta = byName.get("open_bridge_panel")?._meta as Record<string, unknown>;
      expect((panelMeta?.ui as Record<string, unknown>)?.resourceUri).toBe(APP_RESOURCE_URI);
      const entrypoints = (
        panelMeta?.["com.google.antigravity/ui"] as { entrypoints?: Array<{ type: string }> }
      )?.entrypoints;
      expect(entrypoints?.map((e) => e.type)).toEqual(["aux_pane", "global"]);

      const appOnlyMeta = byName.get("app_get_dashboard_state")?._meta as Record<string, unknown>;
      expect((appOnlyMeta?.ui as Record<string, unknown>)?.visibility).toEqual(["app"]);

      const uiPrefMeta = byName.get("app_set_ui_preferences")?._meta as Record<string, unknown>;
      expect((uiPrefMeta?.ui as Record<string, unknown>)?.visibility).toEqual(["app"]);

      // Verify ui:// resource returns text/html;profile=mcp-app with syntactically valid inlined JS
      const res = await mcpClient.readResource({ uri: APP_RESOURCE_URI });
      expect(res.contents[0].mimeType).toBe(APP_MIME_TYPE);
      const htmlText = "text" in res.contents[0] ? res.contents[0].text : "";
      expect(htmlText.length).toBeGreaterThan(100);
      const scriptMatch = htmlText.match(/<script type="module">\n([\s\S]*?)\n<\/script>/);
      expect(scriptMatch).not.toBeNull();
      const inlinedJs = scriptMatch![1];
      expect(inlinedJs).not.toContain("<!-- INLINE_SCRIPT -->");
      expect(inlinedJs).not.toContain("<!doctype");
      expect(() => esbuild.transformSync(inlinedJs, { loader: "js", target: "es2022" })).not.toThrow();
    } finally {
      await Promise.allSettled([mcpClient.close(), agyServer.close(), manager.close()]);
    }
  });

  it("authenticates Streamable HTTP reverse MCP and routes Codex -> AGY messages both live and offline", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-bridge-http-"));
    tmpDirs.push(dir);
    const store = new StateStore(dir);
    const client = new CodexAppServerClient({
      binaryPath: process.execPath,
      transportFactory: () =>
        new JsonRpcStdioTransport({
          command: process.execPath,
          args: ["-e", TINY_MOCK_CODEX],
        }),
    });
    const manager = new CodexSessionManager(client, store);
    const core = new BridgeCore(manager, { env: {} });
    const httpServer = new CodexReverseHttpServer(core, { port: 0 });
    const started = await httpServer.start();

    try {
      // Unauthenticated request must be rejected with 401
      const unauth = await fetch(started.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(unauth.status).toBe(401);

      // Authenticated MCP Streamable HTTP client succeeds
      const httpTransport = new StreamableHTTPClientTransport(new URL(started.url), {
        requestInit: {
          headers: { Authorization: `Bearer ${started.token}` },
        },
      });
      const mcpClient = new Client({ name: "codex-http-client", version: "0.1.0" });
      await mcpClient.connect(httpTransport);

      try {
        const tools = await mcpClient.listTools();
        const reverseToolNames = tools.tools.map((t) => t.name);
        expect(reverseToolNames).toEqual(
          expect.arrayContaining([
            "notify_orchestrator",
            "ask_orchestrator",
            "pull_orchestrator_reply",
            "list_bridge_sessions",
            "list_agy_conversations",
            "get_session_context",
            "handoff_session",
            "archive_session",
            "unarchive_session",
            "send_peer_message",
            "get_peer_messages",
            "create_workflow",
            "get_workflow",
            "update_workflow_task",
            "dispatch_workflow_task",
          ]),
        );

        const callRes = await mcpClient.callTool({
          name: "notify_orchestrator",
          arguments: {
            role: "review",
            kind: "finding",
            title: "HTTP Reverse OK",
            message: "Verified Streamable HTTP reverse MCP",
          },
        });
        expect(callRes.isError).not.toBe(true);
        const inbox = store.listMessages();
        expect(inbox.messages.some((m) => m.title === "HTTP Reverse OK")).toBe(true);
      } finally {
        await mcpClient.close();
      }

      // Now verify codexReverseStdio forwards to live HTTP when runtime.json exists
      store.writeRuntimeInfo({
        url: started.url,
        port: started.port,
        token: started.token,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        codexBinary: "mock",
        codexVersion: "0.171",
        dataDir: dir,
      });

      const reverseStdio = createCodexReverseStdioServer(dir, {});
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      const stdioClient = new Client({ name: "codex-stdio-client", version: "0.1.0" });
      await Promise.all([reverseStdio.connect(sT), stdioClient.connect(cT)]);
      try {
        const stdioTools = await stdioClient.listTools();
        expect(stdioTools.tools.map((t) => t.name)).toEqual(
          expect.arrayContaining([
            "notify_orchestrator",
            "ask_orchestrator",
            "pull_orchestrator_reply",
            "list_bridge_sessions",
            "list_agy_conversations",
            "get_session_context",
            "handoff_session",
            "archive_session",
            "unarchive_session",
            "send_peer_message",
            "get_peer_messages",
            "create_workflow",
            "get_workflow",
            "update_workflow_task",
            "dispatch_workflow_task",
          ]),
        );

        const livePeer = await stdioClient.callTool({
          name: "send_peer_message",
          arguments: {
            from_session: "codex:12345678",
            to: "agy:87654321-1234-4123-8123-1234567890ab",
            title: "Peer Forward Test",
            message: "Testing reverse stdio peer forwarding",
          },
        });
        expect((livePeer.structuredContent as Record<string, unknown>)?.mode).toBe("live_http");

        const liveForward = await stdioClient.callTool({
          name: "notify_orchestrator",
          arguments: { title: "Live Forward", message: "Via stdio -> HTTP" },
        });
        expect((liveForward.structuredContent as Record<string, unknown>)?.mode).toBe("live_http");

        // Remove runtime.json to verify graceful offline queue fallback
        store.clearRuntimeInfoIfOwned(process.pid);
        const offline = await stdioClient.callTool({
          name: "notify_orchestrator",
          arguments: { title: "Offline Queue", message: "Stored while AGY closed" },
        });
        expect((offline.structuredContent as Record<string, unknown>)?.mode).toBe("offline_queued");
        expect(store.listMessages().messages.some((m) => m.title === "Offline Queue")).toBe(true);
      } finally {
        await Promise.allSettled([stdioClient.close(), reverseStdio.close()]);
      }
    } finally {
      await Promise.allSettled([httpServer.close(), manager.close()]);
    }
  });

  it("rejects non-loopback bind hosts on CodexReverseHttpServer", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-bridge-host-"));
    tmpDirs.push(dir);
    const store = new StateStore(dir);
    const client = new CodexAppServerClient({
      binaryPath: process.execPath,
      transportFactory: () =>
        new JsonRpcStdioTransport({ command: process.execPath, args: ["-e", TINY_MOCK_CODEX] }),
    });
    const manager = new CodexSessionManager(client, store);
    const core = new BridgeCore(manager, { env: {} });
    expect(() => new CodexReverseHttpServer(core, { host: "0.0.0.0", port: 0 })).toThrow(/loopback/i);
  });
});
