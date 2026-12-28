import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as esbuild from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAppServerClient } from "../src/codex/appServerClient.js";
import { JsonRpcStdioTransport } from "../src/codex/jsonRpcTransport.js";
import { CodexSessionManager } from "../src/codex/sessionManager.js";
import { APP_MIME_TYPE, APP_RESOURCE_URI } from "../src/server/agyMcpServer.js";
import { BridgeCore } from "../src/server/bridgeCore.js";
import { createClaudeDesktopMcpServer } from "../src/server/claudeDesktopServer.js";
import { CodexReverseHttpServer } from "../src/server/codexReverseHttp.js";
import { StateStore } from "../src/shared/stateStore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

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

/** Minimal ZIP reader to inspect filenames and inflate specific text entries cleanly across OSes. */
function readZipEntries(zipPath: string): Map<string, Buffer> {
  const buf = fs.readFileSync(zipPath);
  expect(buf.readUInt32LE(0)).toBe(0x04034b50);
  const out = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const method = buf.readUInt16LE(offset + 8);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    const compBuf = buf.subarray(dataStart, dataStart + compSize);
    const rawBuf = method === 8 ? zlib.inflateRawSync(compBuf) : Buffer.from(compBuf);
    out.set(name, rawBuf);
    offset = dataStart + compSize;
  }
  return out;
}

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Claude Desktop Peer Bus, MCP App Server & Release Packaging", () => {
  it("routes AGY <-> Claude Desktop peer messages, context reads, and workflow task dispatch", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-claude-core-"));
    tmpDirs.push(dir);
    const store = new StateStore(dir);
    const client = new CodexAppServerClient({
      binaryPath: process.execPath,
      transportFactory: () =>
        new JsonRpcStdioTransport({ command: process.execPath, args: ["-e", TINY_MOCK_CODEX] }),
    });
    const manager = new CodexSessionManager(client, store, dir);
    const core = new BridgeCore(manager, { env: { HOSHI_FLOW_DISABLE_CLAUDE_WAKE: "1" } });

    try {
      const sent = await core.sendPeerMessage({
        fromSession: "agy:11111111-1111-4111-8111-111111111111",
        to: "claude",
        kind: "task",
        title: "Threat model PKCE flow",
        message: "Review PKCE challenge verification and token rotation.",
        files: ["openapi/auth.yaml"],
      });
      expect(sent.ok).toBe(true);
      expect(sent.delivery).toBe("queued_for_claude");
      expect(sent.targetPeer).toBe("claude:desktop");

      const ctx = await core.getSessionContext("claude:desktop", 5);
      expect(ctx.platform).toBe("claude");
      expect(ctx.handoffSummaryText).toContain("Threat model PKCE flow");
      expect(ctx.modifiedFiles).toContain("openapi/auth.yaml");

      const wf = await core.createWorkflow({
        title: "Claude + AGY Audit",
        goal: "Review architecture in Claude Desktop",
        tasks: [
          {
            taskId: "threat_model",
            title: "Threat Modeling",
            assignee: "claude:desktop",
          },
        ],
      });
      expect(wf.workflow.tasks[0].assigneePlatform).toBe("claude");
      const dispatched = await core.dispatchWorkflowTask({
        workflowId: wf.workflow.workflowId,
        taskId: "threat_model",
      });
      expect(dispatched.dispatchResult.delivery).toBe("queued_for_claude");
      expect(dispatched.task.status).toBe("in_progress");
    } finally {
      await manager.close();
    }
  });

  it("runs Claude Desktop MCP server with embedded MCP App UI in both standalone and live-hub modes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hoshi-flow-claude-mcp-"));
    tmpDirs.push(dir);
    const store = new StateStore(dir);

    const claudeServer = createClaudeDesktopMcpServer({
      dataDir: dir,
      peerId: "claude:architect",
      peerTitle: "Claude Architect",
      env: {},
    });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "claude-desktop-test", version: "0.4.0" });
    await Promise.all([claudeServer.connect(sT), mcpClient.connect(cT)]);

    try {
      // Auto-registers itself on startup.
      expect(store.readState().peers["claude:architect"]?.platform).toBe("claude");

      // Exposes 24 tools including open_bridge_panel + list_claude_sessions + get_bridge_inbox + MCP App ui:// resource.
      const listed = await mcpClient.listTools();
      const byName = new Map(listed.tools.map((t) => [t.name, t]));
      expect(byName.size).toBe(24);
      expect(byName.has("open_bridge_panel")).toBe(true);
      expect(byName.has("list_claude_sessions")).toBe(true);
      expect(byName.has("get_bridge_inbox")).toBe(true);
      expect(byName.has("send_peer_message")).toBe(true);
      expect(byName.has("create_workflow")).toBe(true);
      expect(byName.has("app_get_dashboard_state")).toBe(true);

      const panelMeta = byName.get("open_bridge_panel")?._meta as Record<string, unknown>;
      expect((panelMeta?.ui as Record<string, unknown>)?.resourceUri).toBe(APP_RESOURCE_URI);

      const uiRes = await mcpClient.readResource({ uri: APP_RESOURCE_URI });
      expect(uiRes.contents[0].mimeType).toBe(APP_MIME_TYPE);
      const html = "text" in uiRes.contents[0] ? uiRes.contents[0].text : "";
      const scriptMatch = html.match(/<script type="module">\n([\s\S]*?)\n<\/script>/);
      expect(scriptMatch).not.toBeNull();
      expect(() => esbuild.transformSync(scriptMatch![1], { loader: "js", target: "es2022" })).not.toThrow();

      // Standalone offline peer messaging works without live HTTP bridge.
      const offlineSend = await mcpClient.callTool({
        name: "send_peer_message",
        arguments: {
          to: "agy:22222222-2222-4222-8222-222222222222",
          title: "From Claude Standalone",
          message: "Shared ~/.hoshi-flow state works even while AGY is closed.",
        },
      });
      expect((offlineSend.structuredContent as Record<string, unknown>)?.mode).toBe("standalone_store");

      const panelStandalone = await mcpClient.callTool({
        name: "open_bridge_panel",
        arguments: {},
      });
      expect(panelStandalone.isError).not.toBe(true);

      // Start live HTTP reverse hub -> Claude Desktop forwards live!
      const codexClient = new CodexAppServerClient({
        binaryPath: process.execPath,
        transportFactory: () =>
          new JsonRpcStdioTransport({ command: process.execPath, args: ["-e", TINY_MOCK_CODEX] }),
      });
      const manager = new CodexSessionManager(codexClient, store, dir);
      const core = new BridgeCore(manager, { env: {} });
      const httpServer = new CodexReverseHttpServer(core, { port: 0 });
      const started = await httpServer.start();
      try {
        store.writeRuntimeInfo({
          url: started.url,
          port: started.port,
          token: started.token,
          pid: process.pid,
          startedAt: new Date().toISOString(),
          codexBinary: "mock",
          codexVersion: "0.173",
          dataDir: dir,
        });

        const liveSend = await mcpClient.callTool({
          name: "send_peer_message",
          arguments: {
            to: "agy:22222222-2222-4222-8222-222222222222",
            title: "From Claude Live Hub",
            message: "Forwarded through authenticated loopback HTTP hub.",
          },
        });
        expect((liveSend.structuredContent as Record<string, unknown>)?.mode).toBe("live_http");
      } finally {
        await Promise.allSettled([httpServer.close(), manager.close()]);
      }
    } finally {
      await Promise.allSettled([mcpClient.close(), claudeServer.close()]);
    }
  });

  it("packages portable Antigravity (.zip), Codex (.zip), Claude Desktop (.mcpb), and valid SHA256SUMS", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8")) as {
      version: string;
    };
    execFileSync(process.execPath, [path.join(ROOT_DIR, "scripts", "package-plugins.mjs")], {
      cwd: ROOT_DIR,
      encoding: "utf8",
      timeout: 20_000,
    });

    const releaseDir = path.join(ROOT_DIR, "release");
    const agyZip = path.join(releaseDir, `hoshi-flow-v${pkg.version}-antigravity-plugin.zip`);
    const codexZip = path.join(releaseDir, `hoshi-flow-v${pkg.version}-codex-plugin.zip`);
    const claudeMcpb = path.join(releaseDir, `hoshi-flow-v${pkg.version}-claude-desktop.mcpb`);
    const sumsPath = path.join(releaseDir, "SHA256SUMS.txt");

    for (const f of [agyZip, codexZip, claudeMcpb, sumsPath]) {
      expect(fs.existsSync(f)).toBe(true);
    }

    // 1. Validate Claude Desktop .mcpb manifest and entries
    const mcpbEntries = readZipEntries(claudeMcpb);
    expect(mcpbEntries.has("manifest.json")).toBe(true);
    expect(mcpbEntries.has("server/hoshi-flow-claude-mcp.mjs")).toBe(true);
    expect(mcpbEntries.has("server/hoshi-flow-claude-hook.mjs")).toBe(true);
    expect(mcpbEntries.has("server/ui/app.html")).toBe(true);
    const manifest = JSON.parse(mcpbEntries.get("manifest.json")!.toString("utf8")) as Record<
      string,
      unknown
    >;
    expect(manifest.manifest_version).toBe("0.3");
    expect(manifest.version).toBe(pkg.version);
    expect((manifest.server as Record<string, unknown>)?.type).toBe("node");

    // 2. Validate Antigravity .zip has portable hooks.json, sidecar.json & mcp_config.json with zero home-dir leaks
    const agyEntries = readZipEntries(agyZip);
    expect(agyEntries.has("hoshi-flow/plugin.json")).toBe(true);
    expect(agyEntries.has("hoshi-flow/hooks.json")).toBe(true);
    expect(agyEntries.has("hoshi-flow/dist/hoshi-flow-hook.mjs")).toBe(true);
    expect(agyEntries.has("hoshi-flow/dist/hoshi-flow-sidecar.mjs")).toBe(true);
    expect(agyEntries.has("hoshi-flow/sidecars/peer-bus/sidecar.json")).toBe(true);
    const agyMcpText = agyEntries.get("hoshi-flow/mcp_config.json")!.toString("utf8");
    expect(agyMcpText).toContain("${PLUGIN_ROOT}");
    expect(agyMcpText).not.toMatch(/C:\\Users|\/Users\/|\/home\//i);
    const agySidecarText = agyEntries.get("hoshi-flow/sidecars/peer-bus/sidecar.json")!.toString("utf8");
    expect(agySidecarText).toContain("hoshi-flow-sidecar.mjs");
    expect(agySidecarText).not.toMatch(/C:\\Users|\/Users\/|\/home\//i);

    // 3. Validate Codex .zip structure
    const codexEntries = readZipEntries(codexZip);
    expect(codexEntries.has(".agents/plugins/marketplace.json")).toBe(true);
    expect(codexEntries.has("plugins/hoshi-flow/dist/hoshi-flow-codex-mcp.mjs")).toBe(true);
    expect(codexEntries.has("install-codex-plugin.mjs")).toBe(true);

    // 4. Verify SHA256SUMS.txt matches every archive byte-for-byte
    const lines = fs
      .readFileSync(sumsPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(lines).toHaveLength(4);
    for (const line of lines) {
      const [expectedHash, fileName] = line.split(/\s+/);
      const actualHash = crypto
        .createHash("sha256")
        .update(fs.readFileSync(path.join(releaseDir, fileName)))
        .digest("hex");
      expect(actualHash).toBe(expectedHash);
    }
  });
});
