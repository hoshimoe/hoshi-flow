import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const releaseDir = path.join(rootDir, "release");

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const VERSION = pkg.version || "0.4.0";
const REPO_URL = "https://github.com/hoshimoe/hoshi-flow";
const LOGO_SVG = fs.readFileSync(path.join(rootDir, "assets", "logo.svg"), "utf8");
const LICENSE_TEXT = fs.readFileSync(path.join(rootDir, "LICENSE"), "utf8");
const README_TEXT = fs.readFileSync(path.join(rootDir, "README.md"), "utf8");
const ICON_PNG_PATH = path.join(rootDir, "assets", "icon.png");

// --- Pure-Node deterministic ZIP writer (Deflate + CRC32, zero external deps) ---

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createZipBuffer(entries) {
  // Deterministic DOS timestamp: 2026-01-01 00:00:00
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const normalizedName = entry.name.replaceAll("\\", "/").replace(/^\/+/, "");
    const nameBuf = Buffer.from(normalizedName, "utf8");
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const compressed = zlib.deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = compressed.length < rawBuf.length;
    const body = useDeflate ? compressed : rawBuf;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(rawBuf);

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(body.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, body);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4); // version made by (Unix, 2.0)
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(body.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk number
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + body.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function ensureBuilt() {
  const required = [
    path.join(distDir, "hoshi-flow-server.mjs"),
    path.join(distDir, "hoshi-flow-codex-mcp.mjs"),
    path.join(distDir, "hoshi-flow-claude-mcp.mjs"),
    path.join(distDir, "hoshi-flow-hook.mjs"),
    path.join(distDir, "hoshi-flow-sidecar.mjs"),
    path.join(distDir, "hoshi-flow-claude-hook.mjs"),
    path.join(distDir, "hoshi-flow-codex-hook.mjs"),
    path.join(distDir, "ui", "app.html"),
  ];
  for (const file of required) {
    if (!fs.existsSync(file)) {
      throw new Error(`Missing build artifact: ${file}. Run "npm run build" first.`);
    }
  }
}

function buildAntigravityZip() {
  const pluginJson = {
    name: "hoshi-flow",
    displayName: "Hoshi Flow",
    version: VERSION,
    description:
      "Cross-agent workflow orchestration and same-origin peer messaging console (Antigravity / OpenAI Codex / Claude Desktop).",
    logo: "assets/logo.svg",
    suggestedPrompts: [
      "Open the Hoshi Flow console to inspect AGY conversations, Codex sessions, Claude Desktop peers, and active workflows",
      "Create a feature_dev workflow and dispatch Dev (6astra/xhigh), Independent Review, and Test tasks",
      "Send a peer message to another Antigravity conversation (agy:<id>) to sync progress and delegate a subtask",
    ],
  };

  // Portable mcp_config.json: uses ${PLUGIN_ROOT} and omits machine-specific home paths
  // (hoshi-flow automatically defaults shared state to ~/.hoshi-flow on every OS).
  const mcpConfig = {
    mcpServers: {
      flow: {
        command: "node",
        args: ["${PLUGIN_ROOT}/dist/hoshi-flow-server.mjs"],
        env: {
          HOSHI_FLOW_APP_HTML: "${PLUGIN_ROOT}/dist/ui/app.html",
          HOSHI_FLOW_HTTP_PORT: "47835",
          HOSHI_FLOW_BUNDLE_VERSION: VERSION,
        },
        timeoutSeconds: 600,
        tools: {
          list_sessions: { eager: true },
          send_message: { eager: true },
          get_reply: { eager: true },
          send_peer_message: { eager: true },
          get_peer_messages: { eager: true },
        },
      },
    },
  };

  const hooksConfig = {
    "hoshi-flow-peer-bus": {
      SessionStart: [
        { type: "command", command: "node ./dist/hoshi-flow-hook.mjs", timeout: 5 },
      ],
      PreInvocation: [
        { type: "command", command: "node ./dist/hoshi-flow-hook.mjs", timeout: 5 },
      ],
      Stop: [
        { type: "command", command: "node ./dist/hoshi-flow-hook.mjs", timeout: 5 },
      ],
    },
  };

  // Portable sidecar.json (no hardcoded home paths; hoshi-flow defaults to ~/.hoshi-flow on every OS).
  const sidecarConfig = {
    display_name: "Hoshi Flow Peer Bus Wake Daemon",
    description:
      "Keeps Hoshi Flow connected to Antigravity's local agentapi / ConversationService so Codex, Claude Desktop, and sibling AGY conversations can automatically wake existing AGY conversations and spawn new AGY conversations.",
    command: "node",
    args: ["../../dist/hoshi-flow-sidecar.mjs"],
    restart_policy: "always",
  };

  const agySkill = `---
name: hoshi-flow
description: Orchestrate cross-agent (Antigravity / Codex / Claude Desktop) and same-origin (AGY<->AGY) peer messaging, progress sync, and stateful DAG workflows via Hoshi Flow.
---

# Hoshi Flow — Cross-Agent & AGY Cross-Conversation Workflow Guide

- **Same-Origin AGY <-> AGY & Cross-Agent Wake**: Use \`send_peer_message(from_session="agy:<self>", to="agy:<target>", ...)\` and \`get_peer_messages\`. Enable the bundled \`hoshi-flow/peer-bus\` sidecar (or run \`node ~/.gemini/config/plugins/hoshi-flow/dist/hoshi-flow-hook.mjs --sync-ls-env\` once from an Antigravity shell) so deliveries to existing \`agy:<id>\` automatically wake idle conversations via \`agentapi send-message\` and \`new:agy\` spawns new conversations automatically. Lifecycle hooks (\`SessionStart\` / \`PreInvocation\` / \`Stop\`) act as an automatic fallback.
- **Cross-Agent Coordination & Auto-Wake**: Address Codex (\`dev\` / \`review\` / \`test\` / \`codex:<id>\` / \`new:codex\`), Claude (\`claude:desktop\` / \`claude:<id>\` / \`new:claude\`), workflow channels (\`workflow:<wfId>\`), or \`broadcast\`. All three platforms support automatic live wake and replies.
- **Stateful DAG Workflows**: Use \`create_workflow\`, \`dispatch_workflow_task\`, \`update_workflow_task\`, and \`get_workflow\` to coordinate multi-stage tasks with automatic upstream context bundling and unblock alerts.
`;

  const agyRule = `# Hoshi Flow Collaboration Rules

- Prefer \`hoshi-flow_flow\` tools (\`send_peer_message\`, \`get_peer_messages\`, \`create_workflow\`, \`dispatch_workflow_task\`, \`update_workflow_task\`) for cross-conversation AGY<->AGY sync and multi-agent workflow coordination.
- Keep Codex \`dev\`, \`review\` (\`read-only\`), and \`test\` role sessions independent.
- Pass explicit \`model\`, \`effort\`, and peer/session IDs when requested by the user.
`;

  const prefix = "hoshi-flow/";
  const entries = [
    { name: `${prefix}plugin.json`, data: `${JSON.stringify(pluginJson, null, 2)}\n` },
    { name: `${prefix}mcp_config.json`, data: `${JSON.stringify(mcpConfig, null, 2)}\n` },
    { name: `${prefix}hooks.json`, data: `${JSON.stringify(hooksConfig, null, 2)}\n` },
    {
      name: `${prefix}sidecars/peer-bus/sidecar.json`,
      data: `${JSON.stringify(sidecarConfig, null, 2)}\n`,
    },
    { name: `${prefix}assets/logo.svg`, data: LOGO_SVG },
    { name: `${prefix}skills/hoshi-flow/SKILL.md`, data: agySkill },
    { name: `${prefix}rules/AGENTS.md`, data: agyRule },
    {
      name: `${prefix}dist/hoshi-flow-server.mjs`,
      data: fs.readFileSync(path.join(distDir, "hoshi-flow-server.mjs")),
    },
    {
      name: `${prefix}dist/hoshi-flow-hook.mjs`,
      data: fs.readFileSync(path.join(distDir, "hoshi-flow-hook.mjs")),
    },
    {
      name: `${prefix}dist/hoshi-flow-sidecar.mjs`,
      data: fs.readFileSync(path.join(distDir, "hoshi-flow-sidecar.mjs")),
    },
    {
      name: `${prefix}dist/ui/app.html`,
      data: fs.readFileSync(path.join(distDir, "ui", "app.html")),
    },
    { name: `${prefix}LICENSE`, data: LICENSE_TEXT },
    { name: `${prefix}README.md`, data: README_TEXT },
  ];

  const fileName = `hoshi-flow-v${VERSION}-antigravity-plugin.zip`;
  const outPath = path.join(releaseDir, fileName);
  fs.writeFileSync(outPath, createZipBuffer(entries));
  return { fileName, outPath, entries: entries.length };
}

function buildCodexZip() {
  const marketplaceJson = {
    name: "hoshimoe-local",
    interface: { displayName: "Hoshimoe Local Plugins" },
    plugins: [
      {
        name: "hoshi-flow",
        source: { source: "local", path: "./plugins/hoshi-flow" },
        policy: { installation: "AVAILABLE", authentication: "ON_USE" },
        category: "Developer Tools",
      },
    ],
  };

  const codexPluginJson = {
    name: "hoshi-flow",
    version: VERSION,
    description:
      "Bidirectional cross-agent workflow plugin connecting Codex Desktop/CLI with Antigravity (AGY), Claude Desktop, and sibling Codex sessions.",
    author: { name: "hoshimoe" },
    license: "MIT",
    keywords: ["hoshi-flow", "antigravity", "claude-desktop", "codex", "workflow", "mcp"],
    mcpServers: "./.mcp.json",
    skills: "./skills/",
    interface: {
      displayName: "Hoshi Flow",
      shortDescription: "Cross-agent workflow hub for Antigravity, Codex & Claude Desktop",
      longDescription:
        "Exchange peer messages, progress updates, task dispatches, and multi-agent workflow sync across Codex, Antigravity (AGY), and Claude Desktop.",
      developerName: "hoshimoe",
      category: "Developer Tools",
      capabilities: ["Interactive"],
      composerIcon: "./assets/icon.svg",
      logo: "./assets/logo.svg",
      brandColor: "#4F46E5",
      screenshots: [],
    },
  };

  const portableMcpJson = {
    mcpServers: {
      hoshi_flow: {
        command: "node",
        args: ["./dist/hoshi-flow-codex-mcp.mjs"],
        enabled: true,
        default_tools_approval_mode: "approve",
        startup_timeout_sec: 15,
        tool_timeout_sec: 300,
      },
    },
  };

  const codexSkill = `---
name: hoshi-flow
description: Communicate from Codex sessions with Antigravity (AGY), Claude Desktop, and sibling Codex sessions via the hoshi_flow MCP server.
---

# Hoshi Flow Codex Plugin

- \`send_peer_message\` / \`get_peer_messages\`: Message and auto-wake any \`agy:<id>\`, \`new:agy\`, \`codex:<id>\`, \`new:codex\`, \`claude:desktop\`, \`claude:<id>\`, \`new:claude\`, \`workflow:<wfId>\`, or \`broadcast\`.
- \`list_agy_conversations\` / \`list_claude_sessions\` / \`list_bridge_sessions\`: Discover sessions across all platforms.
- \`create_workflow\` / \`get_workflow\` / \`dispatch_workflow_task\` / \`update_workflow_task\`: Coordinate stateful multi-agent workflows.
- \`notify_orchestrator\` / \`ask_orchestrator\` / \`pull_orchestrator_reply\` / \`get_session_context\` / \`handoff_session\`.
`;

  // Portable helper script so users extracting the release zip can install with 1 command.
  const installHelper = `import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const home = os.homedir();
const mktDir = path.join(home, ".codex", "marketplaces", "hoshimoe-local");
const pluginDir = path.join(mktDir, "plugins", "hoshi-flow");

fs.cpSync(path.join(here, ".agents"), path.join(mktDir, ".agents"), { recursive: true });
fs.cpSync(path.join(here, "plugins", "hoshi-flow"), pluginDir, { recursive: true });

const entryPath = path.join(pluginDir, "dist", "hoshi-flow-codex-mcp.mjs").replaceAll("\\\\", "/");
const mcpCfg = {
  mcpServers: {
    hoshi_flow: {
      command: "node",
      args: [entryPath],
      enabled: true,
      default_tools_approval_mode: "approve",
      startup_timeout_sec: 15,
      tool_timeout_sec: 300,
    },
  },
};
fs.writeFileSync(path.join(pluginDir, ".mcp.json"), JSON.stringify(mcpCfg, null, 2) + "\\n", "utf8");
console.log("[OK] Copied Codex plugin to " + pluginDir);
try {
  execFileSync("codex", ["plugin", "marketplace", "add", mktDir], { stdio: "inherit" });
} catch {}
try {
  execFileSync("codex", ["plugin", "add", "hoshi-flow@hoshimoe-local"], { stdio: "inherit" });
} catch {
  console.log("Run: codex plugin marketplace add " + mktDir + " && codex plugin add hoshi-flow@hoshimoe-local");
}
`;

  const entries = [
    {
      name: ".agents/plugins/marketplace.json",
      data: `${JSON.stringify(marketplaceJson, null, 2)}\n`,
    },
    {
      name: "plugins/hoshi-flow/.codex-plugin/plugin.json",
      data: `${JSON.stringify(codexPluginJson, null, 2)}\n`,
    },
    {
      name: "plugins/hoshi-flow/.mcp.json",
      data: `${JSON.stringify(portableMcpJson, null, 2)}\n`,
    },
    { name: "plugins/hoshi-flow/skills/hoshi-flow/SKILL.md", data: codexSkill },
    { name: "plugins/hoshi-flow/assets/icon.svg", data: LOGO_SVG },
    { name: "plugins/hoshi-flow/assets/logo.svg", data: LOGO_SVG },
    {
      name: "plugins/hoshi-flow/dist/hoshi-flow-codex-mcp.mjs",
      data: fs.readFileSync(path.join(distDir, "hoshi-flow-codex-mcp.mjs")),
    },
    {
      name: "plugins/hoshi-flow/dist/hoshi-flow-codex-hook.mjs",
      data: fs.readFileSync(path.join(distDir, "hoshi-flow-codex-hook.mjs")),
    },
    { name: "install-codex-plugin.mjs", data: installHelper },
    { name: "LICENSE", data: LICENSE_TEXT },
  ];

  const fileName = `hoshi-flow-v${VERSION}-codex-plugin.zip`;
  const outPath = path.join(releaseDir, fileName);
  fs.writeFileSync(outPath, createZipBuffer(entries));
  return { fileName, outPath, entries: entries.length };
}

function buildClaudeDesktopMcpb() {
  const hasPngIcon = fs.existsSync(ICON_PNG_PATH);
  const manifest = {
    manifest_version: "0.3",
    name: "hoshi-flow",
    display_name: "Hoshi Flow",
    version: VERSION,
    description:
      "Cross-agent workflow orchestration & peer messaging MCP App for Claude Desktop, Antigravity (AGY), and OpenAI Codex.",
    long_description:
      "Connect Claude Desktop to Antigravity (AGY / Gemini) conversations, OpenAI Codex sessions (dev/review/test), and other Claude sessions. Exchange peer messages, sync progress, coordinate DAG workflows, and render the interactive 4-language Hoshi Flow MCP App console directly inside Claude Desktop.",
    author: {
      name: "hoshimoe",
      url: REPO_URL,
    },
    repository: {
      type: "git",
      url: `${REPO_URL}.git`,
    },
    homepage: REPO_URL,
    documentation: `${REPO_URL}#readme`,
    support: `${REPO_URL}/issues`,
    icon: hasPngIcon ? "icon.png" : "icon.svg",
    license: "MIT",
    keywords: [
      "mcp-app",
      "multi-agent",
      "workflow",
      "antigravity",
      "codex",
      "claude-desktop",
      "peer-messaging",
    ],
    compatibility: {
      claude_desktop: ">=0.10.0",
      platforms: ["darwin", "win32", "linux"],
      runtimes: {
        node: ">=18.0.0",
      },
    },
    server: {
      type: "node",
      entry_point: "server/hoshi-flow-claude-mcp.mjs",
      mcp_config: {
        command: "node",
        args: ["${__dirname}/server/hoshi-flow-claude-mcp.mjs"],
        env: {
          HOSHI_FLOW_APP_HTML: "${__dirname}/server/ui/app.html",
          HOSHI_FLOW_PEER_ID: "${user_config.peer_id}",
          HOSHI_FLOW_DATA_DIR: "${user_config.data_dir}",
        },
      },
    },
    tools: [
      { name: "open_bridge_panel", description: "Open the interactive 4-language Hoshi Flow MCP App console" },
      { name: "send_peer_message", description: "Send messages, progress sync, or tasks to AGY, Codex, Claude, or workflows" },
      { name: "get_peer_messages", description: "Read or long-poll incoming peer messages and workflow sync updates" },
      { name: "create_workflow", description: "Create a stateful multi-agent workflow with task dependencies" },
      { name: "get_workflow", description: "Inspect active workflows, readiness, and sync history" },
      { name: "update_workflow_task", description: "Update task progress/status and notify unblocked downstream agents" },
      { name: "dispatch_workflow_task", description: "Dispatch a ready workflow task with upstream context attached" },
      { name: "list_sessions", description: "List Codex sessions, AGY conversations, and active peers" },
      { name: "send_message", description: "Dispatch or steer a task on Codex dev/review/test sessions" },
      { name: "get_reply", description: "Read or wait for Codex session replies and approval requests" },
      { name: "list_agy_conversations", description: "List local Antigravity (AGY) conversations and IDs" },
      { name: "list_claude_sessions", description: "List local Claude Code / Claude Desktop sessions and IDs" },
      { name: "get_session_context", description: "Read handoff summary from any AGY, Codex, or Claude session" },
      { name: "handoff_session", description: "Hand off, resume, or trigger independent review across agents" },
    ],
    user_config: {
      peer_id: {
        type: "string",
        title: "Claude Peer ID",
        description: "Peer address for this Claude Desktop instance (e.g. claude:desktop or claude:architect).",
        default: "claude:desktop",
        required: false,
      },
      data_dir: {
        type: "string",
        title: "Shared Data Directory (Optional)",
        description: "Leave blank to use ~/.hoshi-flow so Claude Desktop shares state with Antigravity & Codex.",
        default: "",
        required: false,
      },
    },
  };

  const entries = [
    { name: "manifest.json", data: `${JSON.stringify(manifest, null, 2)}\n` },
    { name: "icon.svg", data: LOGO_SVG },
    ...(hasPngIcon ? [{ name: "icon.png", data: fs.readFileSync(ICON_PNG_PATH) }] : []),
    {
      name: "server/hoshi-flow-claude-mcp.mjs",
      data: fs.readFileSync(path.join(distDir, "hoshi-flow-claude-mcp.mjs")),
    },
    {
      name: "server/hoshi-flow-claude-hook.mjs",
      data: fs.readFileSync(path.join(distDir, "hoshi-flow-claude-hook.mjs")),
    },
    {
      name: "server/ui/app.html",
      data: fs.readFileSync(path.join(distDir, "ui", "app.html")),
    },
    { name: "README.md", data: README_TEXT },
    { name: "LICENSE", data: LICENSE_TEXT },
  ];

  const fileName = `hoshi-flow-v${VERSION}-claude-desktop.mcpb`;
  const outPath = path.join(releaseDir, fileName);
  fs.writeFileSync(outPath, createZipBuffer(entries));
  return { fileName, outPath, entries: entries.length };
}

// Fixed bundle names keep the updater independent of archive extraction
// and of the installer's host-specific paths and settings.
function buildRuntimeUpdate() {
  const files = Object.fromEntries([
    "hoshi-flow-server.mjs", "hoshi-flow-hook.mjs", "hoshi-flow-sidecar.mjs",
    "hoshi-flow-codex-mcp.mjs", "hoshi-flow-codex-hook.mjs",
    "hoshi-flow-claude-mcp.mjs", "hoshi-flow-claude-hook.mjs", "ui/app.html",
  ].map(name => [name, fs.readFileSync(path.join(distDir, name), "utf8")]));
  const fileName = `hoshi-flow-v${VERSION}-runtime.json.gz`;
  const outPath = path.join(releaseDir, fileName);
  fs.writeFileSync(outPath, zlib.gzipSync(JSON.stringify({ version: VERSION, files })));
  return { fileName, outPath, entries: Object.keys(files).length };
}

function main() {
  ensureBuilt();
  fs.rmSync(releaseDir, { recursive: true, force: true });
  fs.mkdirSync(releaseDir, { recursive: true });

  const artifacts = [
    buildAntigravityZip(),
    buildCodexZip(),
    buildClaudeDesktopMcpb(),
    buildRuntimeUpdate(),
  ];

  const checksumLines = [];
  const manifestSummary = {
    version: VERSION,
    generatedAt: new Date().toISOString(),
    artifacts: [],
  };

  for (const item of artifacts) {
    const sha256 = sha256File(item.outPath);
    const sizeBytes = fs.statSync(item.outPath).size;
    checksumLines.push(`${sha256}  ${item.fileName}`);
    manifestSummary.artifacts.push({
      fileName: item.fileName,
      sizeBytes,
      entries: item.entries,
      sha256,
    });
  }

  fs.writeFileSync(path.join(releaseDir, "SHA256SUMS.txt"), `${checksumLines.join("\n")}\n`, "utf8");
  fs.writeFileSync(
    path.join(releaseDir, "release-manifest.json"),
    `${JSON.stringify(manifestSummary, null, 2)}\n`,
    "utf8",
  );

  console.log(`Packaged Hoshi Flow v${VERSION} release bundles in ${releaseDir}:`);
  for (const a of manifestSummary.artifacts) {
    console.log(
      `- ${a.fileName} (${(a.sizeBytes / 1024).toFixed(1)} KiB, ${a.entries} entries, sha256=${a.sha256.slice(0, 12)}…)`,
    );
  }
}

main();
