import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const homeDir = os.homedir();

const sharedDataDir =
  process.env.HOSHI_FLOW_DATA_DIR?.trim() ||
  process.env.CODEX_BRIDGE_DATA_DIR?.trim() ||
  path.join(homeDir, ".hoshi-flow");
const agyPluginDir = path.join(homeDir, ".gemini", "config", "plugins", "hoshi-flow");
const codexMarketplaceName = "hoshimoe-local";
const codexMarketplaceDir = path.join(homeDir, ".codex", "marketplaces", codexMarketplaceName);
const codexPluginSrcDir = path.join(codexMarketplaceDir, "plugins", "hoshi-flow");

const VERSION = "0.2.0";

const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128" fill="none">
  <defs>
    <linearGradient id="hf-logo-bg" x1="8" y1="8" x2="120" y2="120" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#4F46E5"/>
      <stop offset="55%" stop-color="#2563EB"/>
      <stop offset="100%" stop-color="#0EA5E9"/>
    </linearGradient>
  </defs>
  <rect x="6" y="6" width="116" height="116" rx="34" fill="url(#hf-logo-bg)"/>
  <path d="M38 46C38 39.373 43.373 34 50 34H78" stroke="#E0F2FE" stroke-width="8" stroke-linecap="round"/>
  <path d="M70 25L81.5 34L70 43" stroke="#E0F2FE" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M90 82C90 88.627 84.627 94 78 94H50" stroke="#A7F3D0" stroke-width="8" stroke-linecap="round"/>
  <path d="M58 85L46.5 94L58 103" stroke="#A7F3D0" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M64 45.5L68.8 59.2L82.5 64L68.8 68.8L64 82.5L59.2 68.8L45.5 64L59.2 59.2L64 45.5Z" fill="#FFFFFF"/>
  <circle cx="38" cy="64" r="8" fill="#BAE6FD"/>
  <circle cx="90" cy="64" r="8" fill="#A7F3D0"/>
</svg>
`;

function ensureBuildArtifacts() {
  const required = [
    path.join(distDir, "hoshi-flow-server.mjs"),
    path.join(distDir, "hoshi-flow-codex-mcp.mjs"),
    path.join(distDir, "ui", "app.html"),
  ];
  for (const file of required) {
    if (!fs.existsSync(file)) {
      throw new Error(`Missing build artifact: ${file}. Run "hoshi build" first.`);
    }
  }
}

function writeText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function migrateLegacyStateIfNeeded() {
  fs.mkdirSync(sharedDataDir, { recursive: true });
  const targetState = path.join(sharedDataDir, "state.json");
  const legacyState = path.join(homeDir, ".codex-agy-bridge", "state.json");
  if (!fs.existsSync(targetState) && fs.existsSync(legacyState)) {
    fs.copyFileSync(legacyState, targetState);
    console.log(`[OK] Migrated existing state.json -> ${targetState}`);
  }
}

function findCodexBinary() {
  if (process.env.CODEX_CLI_PATH && fs.existsSync(process.env.CODEX_CLI_PATH)) {
    return process.env.CODEX_CLI_PATH;
  }
  if (process.platform === "win32") {
    try {
      const installLoc = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object { [version]$_.Version } -Descending | Select-Object -First 1 -ExpandProperty InstallLocation",
        ],
        { encoding: "utf8", timeout: 8000, windowsHide: true },
      ).trim();
      if (installLoc) {
        const exe = path.join(installLoc, "app", "resources", "codex.exe");
        if (fs.existsSync(exe)) return exe;
      }
    } catch {
      // Ignore Appx query error and try fallback.
    }
  }
  const fallback = path.join(
    homeDir,
    ".codex",
    "plugins",
    ".plugin-appserver",
    process.platform === "win32" ? "codex.exe" : "codex",
  );
  if (fs.existsSync(fallback)) return fallback;
  return null;
}

function installAgyPlugin() {
  fs.mkdirSync(agyPluginDir, { recursive: true });
  migrateLegacyStateIfNeeded();

  const pluginJson = {
    name: "hoshi-flow",
    displayName: "Hoshi Flow",
    version: VERSION,
    description:
      "Cross-agent workflow orchestration and bidirectional MCP App console (Antigravity / Codex / Claude).",
    logo: "assets/logo.svg",
    suggestedPrompts: [
      "列出目前的 Codex 會話與 AGY 對話 ID 並開啟 Hoshi Flow 控制面板",
      "指定 6astra (xhigh) 派發複雜開發任務，完成後交由審查會話做獨立審查",
      "從指定的會話 ID 交接或續接工作，並整理不再需要的封存會話",
    ],
  };

  const mcpConfig = {
    mcpServers: {
      flow: {
        command: "node",
        args: ["${PLUGIN_ROOT}/dist/hoshi-flow-server.mjs"],
        env: {
          HOSHI_FLOW_DATA_DIR: sharedDataDir,
          HOSHI_FLOW_APP_HTML: "${PLUGIN_ROOT}/dist/ui/app.html",
          HOSHI_FLOW_HTTP_PORT: "47835",
        },
        timeoutSeconds: 600,
        tools: {
          list_sessions: { eager: true },
          send_message: { eager: true },
          get_reply: { eager: true },
        },
      },
    },
  };

  const agySkill = `---
name: hoshi-flow
description: Orchestrate cross-agent dev, review, and test workflows bidirectionally via the Hoshi Flow MCP App Server. Use when delegating implementation, code review, or test runs to Codex, handing off by session ID across AGY and Codex, archiving sessions, configuring model/effort defaults, or handling agent questions and approval requests.
---

# Hoshi Flow 跨 Agent 工作流編排指南

透過 \`hoshi-flow_flow\` MCP Server，由 Antigravity (Gemini) 擔任主控（規劃與決策），並將實作、審查與測試工作分派至三個獨立角色會話：

- **開發會話（\`dev\`）**：預設 \`gpt-6.2-sol\` · effort \`high\` · \`workspace-write\` · \`auto_review\`
- **審查會話（\`review\`）**：預設 \`gpt-6.2-astra\` · effort \`xhigh\` · \`read-only\` · \`auto_review\`（支援 \`mode="review"\` 呼叫 \`review/start\`）
- **測試會話（\`test\`）**：預設 \`gpt-6.2-sol\` · effort \`high\` · \`workspace-write\` · \`auto_review\`

## 模型簡寫與 Effort 優先順序

- \`send_message\`、\`handoff_session\` 與 \`configure_model_defaults\` 皆支援常用簡寫（如 \`6astra\` → \`gpt-6-astra\`、\`6.2astra\` → \`gpt-6.2-astra\`、\`6.2sol\` → \`gpt-6.2-sol\`）。
- Effort 解析順序：**本次派發 \`effort\`** → **模型預設 effort（\`configure_model_defaults\`）** → **角色預設 effort** → **內建預設**。

## 跨會話 ID 交接、續接與審查

- 呼叫 \`list_sessions\`（Codex 會話）或 \`list_agy_conversations\`（AGY 對話）取得完整 UUID 與 8 碼短前綴。
- 支援格式：完整 UUID、至少 6 碼唯一前綴、\`codex:<id>\`、\`agy:<id>\` 或角色別名（\`dev\` / \`review\` / \`test\`）。
- 呼叫 \`get_session_context(session_ref)\` 讀取任意來源會話的近期回合與修改檔案摘要。
- 呼叫 \`handoff_session(source_session, action="handoff"|"resume"|"review", target_role, model, effort, instructions)\` 直接跨會話交接、續接或啟動獨立審查。

## 封存與鎖定釋放

- 回合結束並閒置後，伺服器會自動釋放 writer lock，使 Codex Desktop 與控制台皆可直接封存會話。
- 呼叫 \`archive_session(session_id | role)\` 封存並解除角色綁定；呼叫 \`unarchive_session(session_id)\` 取消封存。
`;

  const agyRule = `# Hoshi Flow 跨 Agent 協作規範

- 委派 Codex 進行開發、獨立審查或測試時，優先透過 \`hoshi-flow_flow\` 的 \`list_sessions\`、\`send_message\`、\`get_reply\`、\`handoff_session\`、\`archive_session\`、\`configure_model_defaults\` 與 \`respond_codex_request\` 協作。
- 開發（\`dev\`）、審查（\`review\`）與測試（\`test\`）應維持各自獨立的角色會話，審查會話預設維持 \`read-only\`。
- 使用者指定模型／推理強度（例如 \`6astra high/xhigh\`）或指定會話 ID 進行交接、續接、審查時，應明確傳遞對應的 \`model\`、\`effort\` 與 \`source_session\` / \`session_id\`。
- 收到 \`pendingRequests\` 中涉及高風險操作、產品取捨或權限變更的項目時，不得自行盲目核准，應依現有授權審慎裁決或請示使用者。
`;

  writeText(path.join(agyPluginDir, "plugin.json"), JSON.stringify(pluginJson, null, 2));
  writeText(path.join(agyPluginDir, "mcp_config.json"), JSON.stringify(mcpConfig, null, 2));
  writeText(path.join(agyPluginDir, "assets", "logo.svg"), LOGO_SVG);
  writeText(path.join(agyPluginDir, "skills", "hoshi-flow", "SKILL.md"), agySkill);
  writeText(path.join(agyPluginDir, "rules", "AGENTS.md"), agyRule);
  copyFile(
    path.join(distDir, "hoshi-flow-server.mjs"),
    path.join(agyPluginDir, "dist", "hoshi-flow-server.mjs"),
  );
  copyFile(
    path.join(distDir, "ui", "app.html"),
    path.join(agyPluginDir, "dist", "ui", "app.html"),
  );

  console.log(`[OK] Installed Antigravity plugin -> ${agyPluginDir}`);
}

function installCodexPlugin() {
  fs.mkdirSync(codexPluginSrcDir, { recursive: true });

  const marketplaceJson = {
    name: codexMarketplaceName,
    interface: {
      displayName: "Hoshimoe Local Plugins",
    },
    plugins: [
      {
        name: "hoshi-flow",
        source: {
          source: "local",
          path: "./plugins/hoshi-flow",
        },
        policy: {
          installation: "AVAILABLE",
          authentication: "ON_USE",
        },
        category: "Developer Tools",
      },
    ],
  };

  const codexPluginJson = {
    name: "hoshi-flow",
    version: VERSION,
    description:
      "Bidirectional cross-agent workflow plugin allowing Codex Desktop and CLI sessions to notify, ask, hand off, and coordinate with Antigravity (AGY / Gemini).",
    author: {
      name: "hoshimoe",
    },
    license: "MIT",
    keywords: ["hoshi-flow", "antigravity", "gemini", "codex", "workflow", "mcp"],
    mcpServers: "./.mcp.json",
    skills: "./skills/",
    interface: {
      displayName: "Hoshi Flow",
      shortDescription: "Cross-agent workflow hub for Antigravity & Codex",
      longDescription:
        "Send structured progress updates, code review findings, blockers, cross-session handoffs, and decision questions between Codex and Antigravity (Gemini) via Hoshi Flow.",
      developerName: "hoshimoe",
      category: "Developer Tools",
      capabilities: ["Interactive"],
      composerIcon: "./assets/icon.svg",
      logo: "./assets/logo.svg",
      defaultPrompt: [
        "列出目前的 AGY 對話與 Codex 會話 ID，準備跨會話交接",
        "請向 AGY / Gemini 主控確認這個架構取捨並等待回覆",
        "讀取指定會話 ID 的上下文並開始交接／獨立審查",
      ],
      brandColor: "#4F46E5",
      screenshots: [],
    },
  };

  const reverseEntryPath = path
    .join(codexPluginSrcDir, "dist", "hoshi-flow-codex-mcp.mjs")
    .replaceAll("\\", "/");

  const codexMcpJson = {
    mcpServers: {
      hoshi_flow: {
        command: "node",
        args: [reverseEntryPath],
        enabled: true,
        default_tools_approval_mode: "approve",
        startup_timeout_sec: 15,
        tool_timeout_sec: 300,
        env: {
          HOSHI_FLOW_DATA_DIR: sharedDataDir,
        },
      },
    },
  };

  const codexSkill = `---
name: hoshi-flow
description: Communicate from Codex sessions back to the Antigravity (AGY / Gemini) Orchestrator via the hoshi_flow MCP server. Use when reporting milestones, sharing review/test findings, escalating decisions, reading or handing off by AGY/Codex session ID, archiving sessions, or coordinating with sibling dev/review/test sessions.
---

# Hoshi Flow 雙向工作流與跨會話交接指南

本插件提供 \`hoshi_flow\` MCP 工具，讓你在 Codex Desktop 或 CLI 會話中直接與 Antigravity（Gemini 主控）雙向通訊並以會話 ID 跨會話協作：

- \`notify_orchestrator\`：非阻塞回報進度（\`progress\`）、審查發現（\`finding\`）、阻塞（\`blocker\`）、交接（\`handoff\`）或完成摘要（\`completed\`）。
- \`ask_orchestrator\`：遇到需要 Gemini 或使用者拍板的設計／範圍／風險決策時提出問題，並可等待即時回覆。
- \`pull_orchestrator_reply\`：查詢先前 \`ask_orchestrator\` 的主控回覆或讀取最新指示。
- \`list_bridge_sessions\`：檢視目前工作流中開發／審查／測試會話與完整／短碼 ID。
- \`list_agy_conversations\`：列出本機 AGY (Gemini) 對話清單與 \`agy:<id>\` ID。
- \`get_session_context\`：依任意 Codex 或 AGY 會話 ID（支援前綴、\`codex:<id>\`、\`agy:<id>\` 或角色）讀取近期回合、修改檔案與交接摘要。
- \`handoff_session\`：指定來源會話 ID 進行交接（\`handoff\`）、續接（\`resume\`）或獨立審查（\`review\`），並可指定目標角色、模型（如 \`6astra\`）與 \`effort\`（如 \`high\` / \`xhigh\`）。
- \`archive_session\` / \`unarchive_session\`：封存或取消封存指定 Codex 會話（自動先釋放 writer lock）。
`;

  writeText(
    path.join(codexMarketplaceDir, ".agents", "plugins", "marketplace.json"),
    JSON.stringify(marketplaceJson, null, 2),
  );
  writeText(
    path.join(codexPluginSrcDir, ".codex-plugin", "plugin.json"),
    JSON.stringify(codexPluginJson, null, 2),
  );
  writeText(path.join(codexPluginSrcDir, ".mcp.json"), JSON.stringify(codexMcpJson, null, 2));
  writeText(path.join(codexPluginSrcDir, "skills", "hoshi-flow", "SKILL.md"), codexSkill);
  writeText(path.join(codexPluginSrcDir, "assets", "icon.svg"), LOGO_SVG);
  writeText(path.join(codexPluginSrcDir, "assets", "logo.svg"), LOGO_SVG);
  copyFile(
    path.join(distDir, "hoshi-flow-codex-mcp.mjs"),
    path.join(codexPluginSrcDir, "dist", "hoshi-flow-codex-mcp.mjs"),
  );

  // Sync into any existing Codex cache version directories if already installed earlier.
  const cachedPluginRoot = path.join(
    homeDir,
    ".codex",
    "plugins",
    "cache",
    codexMarketplaceName,
    "hoshi-flow",
  );
  if (fs.existsSync(cachedPluginRoot)) {
    for (const verEntry of fs.readdirSync(cachedPluginRoot, { withFileTypes: true })) {
      if (!verEntry.isDirectory()) continue;
      const verDir = path.join(cachedPluginRoot, verEntry.name);
      copyFile(
        path.join(distDir, "hoshi-flow-codex-mcp.mjs"),
        path.join(verDir, "dist", "hoshi-flow-codex-mcp.mjs"),
      );
      writeText(path.join(verDir, ".mcp.json"), JSON.stringify(codexMcpJson, null, 2));
      writeText(path.join(verDir, "skills", "hoshi-flow", "SKILL.md"), codexSkill);
    }
  }

  console.log(`[OK] Staged Codex local marketplace plugin -> ${codexPluginSrcDir}`);

  const codexBin = findCodexBinary();
  if (!codexBin) {
    console.warn("[WARN] codex executable not found; skipped running `codex plugin` registration.");
    return;
  }

  try {
    const addMktOut = execFileSync(
      codexBin,
      ["plugin", "marketplace", "add", codexMarketplaceDir, "--json"],
      { encoding: "utf8", timeout: 20_000, windowsHide: true },
    );
    console.log(`[OK] codex plugin marketplace add -> ${addMktOut.trim()}`);
  } catch (err) {
    const msg = err?.stderr?.toString() || err?.stdout?.toString() || String(err);
    if (/already|exists/i.test(msg)) {
      console.log(`[OK] Codex local marketplace ${codexMarketplaceName} already registered.`);
    } else {
      console.warn(`[WARN] codex plugin marketplace add returned warning: ${msg.trim()}`);
    }
  }

  try {
    const addPluginOut = execFileSync(
      codexBin,
      ["plugin", "add", `hoshi-flow@${codexMarketplaceName}`, "--json"],
      { encoding: "utf8", timeout: 20_000, windowsHide: true },
    );
    console.log(`[OK] codex plugin add hoshi-flow@${codexMarketplaceName} -> ${addPluginOut.trim()}`);
  } catch (err) {
    const msg = err?.stderr?.toString() || err?.stdout?.toString() || String(err);
    console.warn(`[WARN] codex plugin add returned: ${msg.trim()}`);
  }
}

ensureBuildArtifacts();
installAgyPlugin();
installCodexPlugin();
