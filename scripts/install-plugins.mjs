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

const claudeInstallDir = path.join(sharedDataDir, "claude-desktop");
const codexHookInstallDir = path.join(sharedDataDir, "codex");

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const VERSION = pkg.version || "0.4.0";
const LOGO_SVG = fs.readFileSync(path.join(rootDir, "assets", "logo.svg"), "utf8");

function ensureBuildArtifacts() {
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
  const temp = dest + "." + process.pid + ".tmp";
  fs.copyFileSync(src, temp);
  fs.renameSync(temp, dest);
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
      "開啟 Hoshi Flow 控制面板，檢視所有 AGY 對話、Codex 會話與進行中工作流",
      "建立一個 feature_dev 工作流並依序派發開發（6astra/xhigh）、獨立審查與測試任務",
      "向另一個 AGY 對話（agy:<id>）傳送進度同步訊息並請它協作處理子任務",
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
        {
          type: "command",
          command: "node ./dist/hoshi-flow-hook.mjs",
          timeout: 5,
        },
      ],
      PreInvocation: [
        {
          type: "command",
          command: "node ./dist/hoshi-flow-hook.mjs",
          timeout: 5,
        },
      ],
      Stop: [
        {
          type: "command",
          command: "node ./dist/hoshi-flow-hook.mjs",
          timeout: 5,
        },
      ],
    },
  };

  const sidecarConfig = {
    display_name: "Hoshi Flow Peer Bus Wake Daemon",
    description:
      "Keeps Hoshi Flow connected to Antigravity's local agentapi / ConversationService so Codex, Claude Desktop, and sibling AGY conversations can automatically wake existing AGY conversations and spawn new AGY conversations.",
    command: "node",
    args: ["../../dist/hoshi-flow-sidecar.mjs"],
    restart_policy: "always",
    env: {
      HOSHI_FLOW_DATA_DIR: sharedDataDir,
    },
  };

  const agySkill = `---
name: hoshi-flow
description: Orchestrate cross-agent and same-origin (AGY↔AGY, Codex↔Codex, AGY↔Codex) messaging, progress sync, and multi-stage workflows via the Hoshi Flow MCP App Server. Use when sending peer messages between AGY conversations, running stateful multi-agent workflows, delegating dev/review/test tasks to Codex, handing off by session ID, archiving sessions, or configuring model/effort defaults.
---

# Hoshi Flow 跨 Agent 與同來源工作流編排指南

透過 \`hoshi-flow_flow\` MCP Server、Antigravity 生命週期 Hook 與可選 Sidecar（\`hoshi-flow/peer-bus\`），Hoshi Flow 提供兩大核心能力：**同來源／跨平台同儕通訊匯流排（Peer Bus）**與**有狀態多 Agent 工作流引擎（Workflow Engine）**。

## 1. 同來源對話互傳訊息與自動喚醒（AGY ↔ AGY、Codex ↔ Codex、Claude ↔ Claude、AGY ↔ Codex ↔ Claude）

- \`SessionStart\` 會自動註冊目前對話為 \`agy:<conversationId>\` 並告知自身 ID。
- 呼叫 \`send_peer_message(from_session="agy:<self>", to="<target>", kind="message"|"task"|"progress"|"sync"|"blocker"|"reply", title, message)\` 即可向任意同來源或跨平台會話傳訊並自動喚醒：
  - **AGY 目標（\`agy:<id>\` / \`new:agy\`）**：若本機 Antigravity LS / Sidecar（\`hoshi-flow/peer-bus\`）就緒會透過 \`agentapi send-message\` 立即自動喚醒閒置對話（\`new:agy\` 會建立新對話），離線時由 \`SessionStart\` / \`PreInvocation\` / \`Stop\` Hook 自動注入。
  - **Claude 目標（\`claude:desktop\` / \`claude:<uuid>\` / \`new:claude\`）**：若 Claude Desktop 正在長輪詢 \`get_peer_messages\` 會直接即時投遞；否則自動喚醒本機或 Claude Desktop 內建的 Claude Code CLI（透過 \`--session-id\` / \`--resume\` 維持完整上下文與共享紀錄），並在結束後自動將回覆送回並喚醒發送方。
  - **Codex 目標（\`codex:<id>\` / \`dev\` / \`review\` / \`test\` / \`new:codex\`）**：透過 Codex App Server 立即派發／續接／中途引導（steer）。
- 亦支援 \`workflow:<wfId>\` 與 \`broadcast\`，並可用 \`list_claude_sessions\` 列出本機 Claude 會話 ID。

## 2. 有狀態多 Agent 工作流（Workflow Engine）

- \`create_workflow(title, goal, template="feature_dev"|"bugfix"|"parallel_review"|"custom", owner="agy:<self>", cwd, tasks?)\`：建立具階段與相依性（\`depends_on\`）的工作流。
- \`dispatch_workflow_task(workflow_id, task_id, target?, model?, effort?, instructions?)\`：檢查上游相依性皆已 \`done\` 後，自動組裝目標、上游成果摘要與檔案清單派發給 Codex 角色會話或 AGY 對話。
- \`update_workflow_task(workflow_id, task_id, status, progress_pct?, result_summary?, files?)\`：回報任務進度／成果，系統會自動向工作流頻道廣播、通知 \`owner\`（AGY 端若 LS 就緒會自動喚醒），並即時通知新解除阻塞的下游任務負責人。
- \`get_workflow(workflow_id?)\`：檢視工作流總進度、可派發任務（\`readyTaskIds\`）與近期同步訊息。

## 3. Codex 角色會話與模型／Effort 預設

- **開發會話（\`dev\`）**：預設 \`gpt-6.2-sol\` · effort \`high\` · \`workspace-write\` · \`auto_review\`
- **審查會話（\`review\`）**：預設 \`gpt-6.2-astra\` · effort \`xhigh\` · \`read-only\` · \`auto_review\`（支援 \`mode="review"\` 呼叫 \`review/start\`）
- **測試會話（\`test\`）**：預設 \`gpt-6.2-sol\` · effort \`high\` · \`workspace-write\` · \`auto_review\`
- 支援常用簡寫（\`6astra\` → \`gpt-6-astra\`、\`6.2astra\` → \`gpt-6.2-astra\`、\`6.2sol\` → \`gpt-6.2-sol\`），Effort 優先順序：**本次 \`effort\`** → **模型預設（\`configure_model_defaults\`）** → **角色預設** → **內建預設**。

## 4. 跨會話 ID 交接與封存

- 呼叫 \`list_sessions\`（Codex）或 \`list_agy_conversations\`（AGY）取得完整 UUID 與 8 碼短前綴；支援 \`get_session_context\` 與 \`handoff_session\` 跨會話交接、續接或獨立審查。
- 呼叫 \`archive_session\` / \`unarchive_session\` 安全釋放鎖定並封存或恢復會話。
`;

  const agyRule = `# Hoshi Flow 跨 Agent 與同儕協作規範

- 進行跨會話（AGY↔AGY、Codex↔Codex、AGY↔Codex）傳訊、進度同步或任務派發時，優先使用 \`hoshi-flow_flow\` 的 \`send_peer_message\`、\`get_peer_messages\` 與工作流工具（\`create_workflow\`、\`get_workflow\`、\`dispatch_workflow_task\`、\`update_workflow_task\`）。
- 委派 Codex 進行開發、獨立審查或測試時，優先透過 \`hoshi-flow_flow\` 的 \`list_sessions\`、\`send_message\`、\`get_reply\`、\`handoff_session\`、\`archive_session\`、\`configure_model_defaults\` 與 \`respond_codex_request\` 協作。
- 開發（\`dev\`）、審查（\`review\`）與測試（\`test\`）應維持各自獨立的角色會話，審查會話預設維持 \`read-only\`。
- 使用者指定模型／推理強度（例如 \`6astra high/xhigh\`）或指定會話 ID 進行交接、續接、審查或同儕傳訊時，應明確傳遞對應的 \`model\`、\`effort\` 與 \`source_session\` / \`session_id\` / \`to\`。
- 收到 \`pendingRequests\` 中涉及高風險操作、產品取捨或權限變更的項目時，不得自行盲目核准，應依現有授權審慎裁決或請示使用者。
`;

  writeText(path.join(agyPluginDir, "hooks.json"), JSON.stringify(hooksConfig, null, 2));
  writeText(
    path.join(agyPluginDir, "sidecars", "peer-bus", "sidecar.json"),
    JSON.stringify(sidecarConfig, null, 2),
  );
  writeText(path.join(agyPluginDir, "assets", "logo.svg"), LOGO_SVG);
  writeText(path.join(agyPluginDir, "skills", "hoshi-flow", "SKILL.md"), agySkill);
  writeText(path.join(agyPluginDir, "rules", "AGENTS.md"), agyRule);
  copyFile(
    path.join(distDir, "hoshi-flow-server.mjs"),
    path.join(agyPluginDir, "dist", "hoshi-flow-server.mjs"),
  );
  copyFile(
    path.join(distDir, "hoshi-flow-hook.mjs"),
    path.join(agyPluginDir, "dist", "hoshi-flow-hook.mjs"),
  );
  copyFile(
    path.join(distDir, "hoshi-flow-sidecar.mjs"),
    path.join(agyPluginDir, "dist", "hoshi-flow-sidecar.mjs"),
  );
  copyFile(
    path.join(distDir, "ui", "app.html"),
    path.join(agyPluginDir, "dist", "ui", "app.html"),
  );

  // AGY watches this file. Publish it only after all runtime files are ready.
  atomicWriteJsonFile(path.join(agyPluginDir, "plugin.json"), pluginJson);
  atomicWriteJsonFile(path.join(agyPluginDir, "mcp_config.json"), mcpConfig);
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
description: Communicate from Codex sessions back to Antigravity (AGY / Gemini) or sibling Codex sessions via the hoshi_flow MCP server. Use when sending peer messages/tasks (Codex↔Codex or Codex↔AGY), updating or dispatching workflow tasks, reporting milestones, sharing review/test findings, escalating decisions, reading or handing off by session ID, or archiving sessions.
---

# Hoshi Flow 雙向工作流與同儕協作指南

本插件提供 \`hoshi_flow\` MCP 工具，讓你在 Codex Desktop 或 CLI 會話中直接與其他 Codex 會話、Antigravity（AGY / Gemini）對話以及多 Agent 工作流雙向協作：

## 同儕通訊與多 Agent 工作流
- \`send_peer_message\`：向任意同來源 Codex 會話（\`codex:<id>\` / \`dev\` / \`review\` / \`test\` / \`new:codex\`）、AGY 對話（\`agy:<id>\` / \`new:agy\`）、Claude 會話（\`claude:desktop\` / \`claude:<id>\` / \`new:claude\`）、工作流頻道（\`workflow:<wfId>\`）或 \`broadcast\` 傳送訊息、進度同步或任務並自動喚醒目標。
- \`get_peer_messages\`：讀取或長輪詢（\`wait_seconds\`）指定會話或工作流的同儕訊息，並可透過 \`ack_up_to_seq\` 標記已讀。
- \`list_claude_sessions\`：列出本機 Claude Code / Claude Desktop 會話 ID（\`claude:<uuid>\`）。
- \`create_workflow\` / \`get_workflow\` / \`dispatch_workflow_task\` / \`update_workflow_task\`：建立、派發並追蹤具階段與相依關係的多 Agent 工作流，回報任務成果時會自動喚醒通知 owner 與下游解鎖任務（支援 AGY、Codex 與 Claude）。

## 經典主控回報與跨會話操作
- \`notify_orchestrator\`：非阻塞回報進度（\`progress\`）、審查發現（\`finding\`）、阻塞（\`blocker\`）、交接（\`handoff\`）或完成摘要（\`completed\`）。
- \`ask_orchestrator\`：遇到需要 Gemini 或使用者拍板的設計／範圍／風險決策時提出問題，並可等待即時回覆。
- \`pull_orchestrator_reply\`：查詢先前 \`ask_orchestrator\` 的主控回覆或讀取最新指示。
- \`list_bridge_sessions\` / \`list_agy_conversations\`：檢視 Codex 角色會話與本機 AGY 對話清單與完整／短碼 ID。
- \`get_session_context\` / \`handoff_session\`：依任意會話 ID 讀取上下文並進行交接、續接或獨立審查。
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

  installCodexLifecycleHooks();
}

function installCodexLifecycleHooks() {
  if (process.argv.includes("--skip-codex-hooks")) {
    console.log("[INFO] Skipped configuring Codex lifecycle hooks (--skip-codex-hooks).");
    return;
  }

  const codexHomeDir = process.env.CODEX_HOME?.trim() || path.join(homeDir, ".codex");
  const forceCodexHooks = process.argv.includes("--codex-hooks");
  if (!fs.existsSync(codexHomeDir) && !forceCodexHooks) {
    console.log("[INFO] Codex home (~/.codex) not found; skipped installing Codex lifecycle hooks.");
    return;
  }

  fs.mkdirSync(codexHookInstallDir, { recursive: true });
  const hookDest = path.join(codexHookInstallDir, "hoshi-flow-codex-hook.mjs");
  copyFile(path.join(distDir, "hoshi-flow-codex-hook.mjs"), hookDest);

  const hooksJsonPath = path.join(codexHomeDir, "hooks.json");
  const hooksFile = readJsonObjectSafe(hooksJsonPath, "~/.codex/hooks.json");
  if (hooksFile === null) return;

  const existingHooks =
    hooksFile.hooks && typeof hooksFile.hooks === "object" && !Array.isArray(hooksFile.hooks)
      ? { ...hooksFile.hooks }
      : {};
  const hookCmd = `node "${hookDest.replaceAll("\\", "/")}"`;
  const isOurHookEntry = (entry) => {
    if (!entry || typeof entry !== "object") return false;
    const list = Array.isArray(entry.hooks) ? entry.hooks : [];
    return list.some(
      (h) => typeof h?.command === "string" && h.command.includes("hoshi-flow-codex-hook.mjs"),
    );
  };

  const nextHooks = { ...existingHooks };
  for (const eventName of ["SessionStart", "UserPromptSubmit", "Stop"]) {
    const currentList = Array.isArray(existingHooks[eventName]) ? existingHooks[eventName] : [];
    const preserved = currentList.filter((entry) => !isOurHookEntry(entry));
    preserved.push({
      hooks: [
        {
          type: "command",
          command: hookCmd,
          timeout: 5,
        },
      ],
    });
    nextHooks[eventName] = preserved;
  }

  atomicWriteJsonFile(hooksJsonPath, { ...hooksFile, hooks: nextHooks });
  console.log(`[OK] Installed Codex lifecycle hooks -> ${hooksJsonPath}`);
}

function resolveClaudeConfigDir() {
  if (process.env.CLAUDE_DESKTOP_CONFIG_DIR?.trim()) {
    return process.env.CLAUDE_DESKTOP_CONFIG_DIR.trim();
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "Claude");
  }
  if (process.platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Claude");
  }
  return path.join(homeDir, ".config", "Claude");
}

function atomicWriteJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}

function readJsonObjectSafe(filePath, label) {
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    console.warn(`[WARN] Existing ${label} is not a JSON object; leaving untouched.`);
    return null;
  } catch (err) {
    console.warn(
      `[WARN] Existing ${label} could not be parsed; leaving untouched: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

function installClaudeDesktopPlugin() {
  fs.mkdirSync(claudeInstallDir, { recursive: true });
  const serverDest = path.join(claudeInstallDir, "hoshi-flow-claude-mcp.mjs");
  const hookDest = path.join(claudeInstallDir, "hoshi-flow-claude-hook.mjs");
  const uiDest = path.join(claudeInstallDir, "ui", "app.html");
  copyFile(path.join(distDir, "hoshi-flow-claude-mcp.mjs"), serverDest);
  copyFile(path.join(distDir, "hoshi-flow-claude-hook.mjs"), hookDest);
  copyFile(path.join(distDir, "ui", "app.html"), uiDest);
  writeText(path.join(claudeInstallDir, "logo.svg"), LOGO_SVG);

  console.log(`[OK] Staged Claude Desktop / Claude Code bundle -> ${claudeInstallDir}`);

  if (!process.argv.includes("--skip-claude")) {
    const claudeConfigDir = resolveClaudeConfigDir();
    const forceClaude = process.argv.includes("--claude");
    if (!fs.existsSync(claudeConfigDir) && !forceClaude) {
      console.log(
        `[INFO] Claude Desktop config directory not found (${claudeConfigDir}); skipped modifying claude_desktop_config.json. Pass --claude or install the .mcpb bundle from Releases.`,
      );
    } else {
      fs.mkdirSync(claudeConfigDir, { recursive: true });
      const configPath = path.join(claudeConfigDir, "claude_desktop_config.json");
      const config = readJsonObjectSafe(configPath, "claude_desktop_config.json");
      if (config !== null) {
        const mcpServers =
          config.mcpServers && typeof config.mcpServers === "object" && !Array.isArray(config.mcpServers)
            ? { ...config.mcpServers }
            : {};

        mcpServers.hoshi_flow = {
          command: "node",
          args: [serverDest],
          env: {
            HOSHI_FLOW_DATA_DIR: sharedDataDir,
            HOSHI_FLOW_APP_HTML: uiDest,
            HOSHI_FLOW_PEER_ID: "claude:desktop",
          },
        };

        atomicWriteJsonFile(configPath, { ...config, mcpServers });
        console.log(`[OK] Registered hoshi_flow MCP server in Claude Desktop -> ${configPath}`);
      }
    }
  } else {
    console.log("[INFO] Skipped updating claude_desktop_config.json (--skip-claude).");
  }

  installClaudeCodeIntegration(serverDest, hookDest, uiDest);
}

function installClaudeCodeIntegration(serverDest, hookDest, uiDest) {
  if (process.argv.includes("--skip-claude-code")) {
    console.log("[INFO] Skipped configuring Claude Code CLI (--skip-claude-code).");
    return;
  }

  const claudeHomeDir = path.join(homeDir, ".claude");
  const claudeJsonPath = path.join(homeDir, ".claude.json");
  const settingsPath = path.join(claudeHomeDir, "settings.json");
  const forceClaudeCode = process.argv.includes("--claude-code");

  if (!fs.existsSync(claudeHomeDir) && !fs.existsSync(claudeJsonPath) && !forceClaudeCode) {
    console.log(
      "[INFO] Claude Code config directory (~/.claude) not found; skipped configuring Claude Code MCP & hooks. Pass --claude-code to initialize it.",
    );
    return;
  }

  // 1. Register hoshi_flow MCP server in ~/.claude.json (preserving all existing keys).
  const claudeJson = readJsonObjectSafe(claudeJsonPath, "~/.claude.json");
  if (claudeJson !== null) {
    const mcpServers =
      claudeJson.mcpServers &&
      typeof claudeJson.mcpServers === "object" &&
      !Array.isArray(claudeJson.mcpServers)
        ? { ...claudeJson.mcpServers }
        : {};
    mcpServers.hoshi_flow = {
      type: "stdio",
      command: "node",
      args: [serverDest],
      env: {
        HOSHI_FLOW_DATA_DIR: sharedDataDir,
        HOSHI_FLOW_APP_HTML: uiDest,
        HOSHI_FLOW_PEER_ID: "claude:desktop",
      },
    };
    atomicWriteJsonFile(claudeJsonPath, { ...claudeJson, mcpServers });
    console.log(`[OK] Registered hoshi_flow MCP server in Claude Code -> ${claudeJsonPath}`);
  }

  // 2. Register SessionStart / UserPromptSubmit / Stop hooks in ~/.claude/settings.json idempotently.
  const settings = readJsonObjectSafe(settingsPath, "~/.claude/settings.json");
  if (settings !== null) {
    const existingHooks =
      settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks)
        ? { ...settings.hooks }
        : {};
    const hookCmd = `node "${hookDest.replaceAll("\\", "/")}"`;
    const isOurHookEntry = (entry) => {
      if (!entry || typeof entry !== "object") return false;
      const list = Array.isArray(entry.hooks) ? entry.hooks : [];
      return list.some(
        (h) => typeof h?.command === "string" && h.command.includes("hoshi-flow-claude-hook.mjs"),
      );
    };
    const nextHooks = { ...existingHooks };
    for (const eventName of ["SessionStart", "UserPromptSubmit", "Stop"]) {
      const currentList = Array.isArray(existingHooks[eventName]) ? existingHooks[eventName] : [];
      const preserved = currentList.filter((entry) => !isOurHookEntry(entry));
      preserved.push({
        hooks: [
          {
            type: "command",
            command: hookCmd,
            timeout: 5,
          },
        ],
      });
      nextHooks[eventName] = preserved;
    }
    atomicWriteJsonFile(settingsPath, { ...settings, hooks: nextHooks });
    console.log(`[OK] Installed Claude Code lifecycle hooks -> ${settingsPath}`);
  }

  // 3. Install Hoshi Flow skill for Claude Code (~/.claude/skills/hoshi-flow/SKILL.md).
  const claudeSkill = `---
name: hoshi-flow
description: Orchestrate cross-agent and same-origin (Claude↔AGY, Claude↔Codex, Claude↔Claude) peer messaging, auto-wake, progress sync, and multi-stage workflows via the hoshi_flow MCP server.
---

# Hoshi Flow — Cross-Agent Peer Bus & Workflow Guide (Claude)

- **Peer Messaging & Auto-Wake**: Use \`mcp__hoshi_flow__send_peer_message\` to send messages, tasks, progress syncs, blockers, or replies to Antigravity (\`agy:<id>\` / \`new:agy\`), OpenAI Codex (\`codex:<id>\` / \`dev\` / \`review\` / \`test\` / \`new:codex\`), Claude (\`claude:desktop\` / \`claude:<uuid>\` / \`new:claude\`), \`workflow:<wfId>\`, or \`broadcast\`.
- **Reading & Acknowledging Mail**: Use \`mcp__hoshi_flow__get_peer_messages(session_ref="claude:<self>", unread_only=true, ack_up_to_seq=...)\` to read or long-poll incoming messages.
- **Session Discovery & Context**: Use \`list_agy_conversations\`, \`list_sessions\` (Codex), \`list_claude_sessions\`, \`get_session_context\`, and \`handoff_session\` to inspect or hand off across platforms.
- **Multi-Agent Workflows**: Use \`create_workflow\`, \`get_workflow\`, \`dispatch_workflow_task\`, and \`update_workflow_task\` to coordinate DAG tasks with automatic owner/unblock notifications across AGY, Codex, and Claude.
`;
  const claudeSkillPath = path.join(claudeHomeDir, "skills", "hoshi-flow", "SKILL.md");
  writeText(claudeSkillPath, claudeSkill);
  console.log(`[OK] Installed Claude Code skill -> ${claudeSkillPath}`);
}

ensureBuildArtifacts();
installAgyPlugin();
installCodexPlugin();
installClaudeDesktopPlugin();
