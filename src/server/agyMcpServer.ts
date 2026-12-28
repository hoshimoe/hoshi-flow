import { version as flowVersion } from "../../package.json";
import fs from "node:fs";
import { startUpdateChecks } from "./runtimeUpdate.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CodexAppServerClient } from "../codex/appServerClient.js";
import { CodexSessionManager } from "../codex/sessionManager.js";
import { getRoleLabel, ROLE_PRESETS } from "../shared/roles.js";
import { StateStore, resolveSharedDataDir } from "../shared/stateStore.js";
import type {
  ApprovalPolicy,
  ApprovalsReviewer,
  HandoffAction,
  PeerMessageKind,
  ReasoningEffort,
  ReviewTargetInput,
  RuntimeEndpointInfo,
  SandboxMode,
  SendMode,
  SessionPlatform,
  SessionRole,
  UiLocale,
  WorkflowStatus,
  WorkflowTaskStatus,
  WorkflowTemplate,
} from "../shared/types.js";
import { BridgeCore, type WorkflowTaskInput } from "./bridgeCore.js";
import { CodexReverseHttpServer } from "./codexReverseHttp.js";

export const APP_RESOURCE_URI = "ui://hoshi-flow/app.html";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";

const ROLE_ENUM = z.enum(["dev", "review", "test"]);
const ROLE_FILTER_ENUM = z.enum(["all", "dev", "review", "test"]);
const MODE_ENUM = z.enum(["auto", "start", "resume", "steer", "review"]);
const ACTION_ENUM = z.enum(["handoff", "resume", "review"]);
const PLATFORM_ENUM = z.enum(["codex", "agy", "claude"]);
const SANDBOX_ENUM = z.enum(["read-only", "workspace-write", "danger-full-access"]);
const APPROVAL_ENUM = z.enum(["on-request", "untrusted", "never"]);
const REVIEWER_ENUM = z.enum(["auto_review", "user", "guardian_subagent"]);
const EFFORT_ENUM = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const DECISION_ENUM = z.enum(["accept", "acceptForSession", "decline", "cancel"]);
const PEER_KIND_ENUM = z.enum([
  "message",
  "task",
  "progress",
  "sync",
  "handoff",
  "blocker",
  "reply",
]);
const PRIORITY_ENUM = z.enum(["normal", "high"]);
const WORKFLOW_TEMPLATE_ENUM = z.enum(["custom", "feature_dev", "bugfix", "parallel_review"]);
const WORKFLOW_STATUS_ENUM = z.enum(["active", "paused", "completed", "archived"]);
const WORKFLOW_TASK_STATUS_ENUM = z.enum([
  "pending",
  "in_progress",
  "blocked",
  "in_review",
  "done",
  "failed",
]);
const WORKFLOW_TASK_INPUT_SCHEMA = z.object({
  task_id: z.string().min(1).optional(),
  title: z.string().min(1),
  description: z.string().optional(),
  stage: z.string().optional(),
  assignee: z.string().optional(),
  assignee_platform: PLATFORM_ENUM.optional(),
  role: ROLE_ENUM.optional(),
  model: z.string().optional(),
  effort: EFFORT_ENUM.optional(),
  depends_on: z.array(z.string()).optional(),
});

const REVIEW_TARGET_SCHEMA = z.union([
  z.object({ type: z.literal("uncommittedChanges") }),
  z.object({ type: z.literal("baseBranch"), branch: z.string().min(1) }),
  z.object({ type: z.literal("commit"), sha: z.string().min(1), title: z.string().nullable().optional() }),
  z.object({ type: z.literal("custom"), instructions: z.string().min(1) }),
]);

export interface AgyMcpServerOptions {
  core: BridgeCore;
  appHtmlPath?: string;
}

function resolveAppHtmlPath(explicitPath?: string): string {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath;
  const fromEnv = process.env.HOSHI_FLOW_APP_HTML?.trim() || process.env.CODEX_BRIDGE_APP_HTML?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(thisDir, "ui", "app.html"),
    path.resolve(thisDir, "..", "ui", "app.html"),
    path.resolve(thisDir, "..", "..", "dist", "ui", "app.html"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function loadAppHtml(explicitPath?: string): string {
  const htmlPath = resolveAppHtmlPath(explicitPath);
  if (fs.existsSync(htmlPath)) {
    return fs.readFileSync(htmlPath, "utf8");
  }
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>Hoshi Flow</title></head><body><p>Hoshi Flow UI bundle not found at ${htmlPath}. Run <code>hoshi build</code>.</p></body></html>`;
}

function formatSessionsSummaryText(data: Awaited<ReturnType<BridgeCore["listSessions"]>>): string {
  const lines: string[] = [];
  const bindings = Object.entries(data.roleBindings)
    .map(([r, id]) => `${getRoleLabel(r as SessionRole) ?? r}(${r}): ${id}`)
    .join(" | ");
  lines.push(`角色綁定：${bindings || "尚未綁定"}`);
  lines.push(`待處理請求：${data.pendingRequests.length} · 未讀 Codex 訊息：${data.unreadInboxCount}`);
  if (data.sessions.length === 0) {
    lines.push("目前沒有符合條件的 Codex 會話（可帶 includeArchived=true 查看封存會話，或用 send_message 建立新會話）。");
    return lines.join("\n");
  }
  lines.push("");
  for (const s of data.sessions) {
    const roleTag = s.role ? `[${s.roleLabel ?? s.role}${s.isRoleBound ? "★" : ""}] ` : "";
    const statusTag = s.archived
      ? "已封存"
      : s.externalWriter && s.turnStatus === "inProgress"
        ? "外部客戶端執行中"
        : s.turnStatus === "inProgress"
          ? "執行中"
          : s.externalWriter
            ? "外部客戶端持鎖"
            : s.loaded
              ? s.status
              : "已釋放鎖定";
    const name = s.name || s.preview.slice(0, 48) || "(未命名)";
    const effortTag = s.effort ? `/${s.effort}` : "";
    lines.push(
      `- ${roleTag}${name} | id=${s.sessionId} (${s.shortId}) | 狀態=${statusTag} | 模型=${s.model ?? "-"}${effortTag} | cwd=${s.cwd}`,
    );
  }
  return lines.join("\n");
}

function formatReplyText(res: Awaited<ReturnType<BridgeCore["getReply"]>>): string {
  const statusNote = res.externalWriter && res.turnStatus === "inProgress"
    ? res.timedOutWait
      ? "（外部 Codex 客戶端執行中，等待逾時）"
      : "（外部 Codex 客戶端執行中）"
    : res.timedOutWait
      ? "（等待逾時，仍在執行）"
      : "";
  const lines: string[] = [
    `會話：${res.sessionId}${res.role ? ` (${getRoleLabel(res.role)})` : ""}`,
    `回合：${res.turnId ?? "-"} · 狀態：${res.turnStatus}${statusNote}`,
  ];
  if (res.error) {
    lines.push(`錯誤：${res.error}`);
  }
  if (res.pendingRequests.length > 0) {
    lines.push("");
    lines.push(`待處理 Codex 請求（${res.pendingRequests.length}）：`);
    for (const req of res.pendingRequests) {
      lines.push(`- [${req.kind}] request_id=${req.requestId}: ${req.summary}`);
    }
  }
  if (res.inboxMessages.length > 0) {
    lines.push("");
    lines.push(`Codex 主動回報（最近 ${res.inboxMessages.length} 則）：`);
    for (const msg of res.inboxMessages.slice(-5)) {
      lines.push(`- [${msg.kind}] ${msg.title}: ${msg.message.slice(0, 200)}`);
    }
  }
  if (res.changedFiles.length > 0) {
    const paths = res.changedFiles.flatMap((f) => f.paths);
    lines.push(`變更檔案：${paths.join(", ") || "(詳見 structuredContent)"}`);
  }
  if (res.commandsSummary.length > 0) {
    lines.push(`執行指令數：${res.commandsSummary.length}`);
  }
  lines.push("");
  lines.push(res.replyText || "(尚無助理文字回覆)");
  return lines.join("\n");
}

export function createAgyMcpServer(options: AgyMcpServerOptions): McpServer {
  const { core, appHtmlPath } = options;

  const server = new McpServer(
    {
      name: "hoshi-flow",
      version: flowVersion,
    },
    {
      instructions: [
        "Hoshi Flow 連接 Antigravity (AGY / Gemini)、OpenAI Codex App Server 與 Claude Desktop / Claude Code，支援跨 Agent 與同來源對話（AGY↔AGY、Codex↔Codex、Claude↔Claude、AGY↔Codex↔Claude）即時通訊、自動喚醒、進度同步與多階段工作流編排。",
        "核心流程：用 send_peer_message / get_peer_messages 在任意 AGY 對話（agy:<id> / new:agy）、Codex 會話（codex:<id> / dev / review / test / new:codex）、Claude 會話（claude:desktop / claude:<id> / new:claude）或 workflow:<id> 之間傳訊與自動喚醒（AGY 透過 Sidecar/agentapi、Codex 透過 App Server、Claude 透過活躍等待者或內建/本機 Claude Code CLI 並自動回傳回覆）；用 create_workflow / get_workflow / dispatch_workflow_task / update_workflow_task 編排具相依性的多 Agent 工作流。",
      ].join("\n"),
    },
  );

  // Register MCP App UI resource (read fresh on every mount for instant iteration).
  server.registerResource(
    "Hoshi Flow Dashboard",
    APP_RESOURCE_URI,
    {
      description: "Antigravity <-> Codex 雙向會話監控與互動控制面板（開發／審查／測試會話、AGY 對話、封存、交接與 Effort 設定）",
      mimeType: APP_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: APP_RESOURCE_URI,
          mimeType: APP_MIME_TYPE,
          text: loadAppHtml(appHtmlPath),
        },
      ],
    }),
  );

  // 1. Core Tool: list_sessions (inline MCP App card)
  server.registerTool(
    "list_sessions",
    {
      title: "列出 Codex 會話",
      description:
        "列出本機 Codex App Server 會話（含完整 ID 與 8 碼短前綴）、開發／審查／測試角色綁定狀態、待審批請求與未讀反向回報。",
      inputSchema: {
        role: ROLE_FILTER_ENUM.optional().describe("篩選角色：all / dev / review / test（預設 all）"),
        cwd: z.string().optional().describe("篩選工作目錄"),
        includeArchived: z.boolean().optional().describe("是否包含已封存會話（預設 false）"),
        includeSubAgents: z.boolean().optional().describe("是否包含子代理／Guardian 內部會話（預設 false）"),
        limit: z.number().int().min(1).max(100).optional().describe("回傳筆數上限（預設 20）"),
        searchTerm: z.string().optional().describe("以標題關鍵字篩選"),
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      const data = await core.listSessions({
        role: args.role,
        cwd: args.cwd,
        includeArchived: args.includeArchived,
        includeSubAgents: args.includeSubAgents,
        limit: args.limit,
        searchTerm: args.searchTerm,
      });
      const dashboard = await core.getDashboardState({
        includeArchived: args.includeArchived,
        role: args.role,
      });
      return {
        content: [{ type: "text", text: formatSessionsSummaryText(data) }],
        structuredContent: {
          view: "inline",
          ...dashboard,
        } as Record<string, unknown>,
      };
    },
  );

  // 2. Core Tool: send_message
  server.registerTool(
    "send_message",
    {
      title: "發送訊息給 Codex 會話",
      description:
        "向指定的 Codex 會話 ID（支援完整 UUID、前綴或 codex:<id>；已封存會話續接時自動取消封存）或角色頻道（dev／review／test）發送任務。支援本次覆寫 model（如 6astra、6.2astra、6.2sol）與 effort（未指定時依序套用模型預設 effort → 角色預設 effort → 內建預設）。",
      inputSchema: {
        message: z.string().min(1).describe("要傳給 Codex 的任務、審查要求或中途引導訊息"),
        session_id: z.string().optional().describe("既有 Codex threadId 或至少 6 碼唯一前綴；省略時若指定 role 會自動沿用或建立該角色會話"),
        role: ROLE_ENUM.optional().describe("角色頻道：dev（開發會話）/ review（審查會話）/ test（測試會話）"),
        mode: MODE_ENUM.optional().describe("派發模式：auto（預設）/ start / resume / steer / review"),
        cwd: z.string().optional().describe("工作目錄覆寫"),
        model: z.string().optional().describe("本次模型覆寫（如 gpt-6-astra / 6astra / gpt-6.2-astra / gpt-6.2-sol）"),
        effort: EFFORT_ENUM.optional().describe("本次推理強度覆寫：none / minimal / low / medium / high / xhigh / max / ultra"),
        sandbox: SANDBOX_ENUM.optional().describe("沙盒覆寫（預設 dev/test=workspace-write，review=read-only）"),
        approval_policy: APPROVAL_ENUM.optional().describe("審批策略覆寫（預設 on-request）"),
        approvals_reviewer: REVIEWER_ENUM.optional().describe("審批者覆寫（預設 auto_review）"),
        name: z.string().optional().describe("新會話標題"),
        handoff_from: z.string().optional().describe("記錄交接來源會話 ID（例如 agy:<id> 或 codex:<id>）"),
        ephemeral: z.boolean().optional().describe("是否建立不落盤的臨時會話（預設 false）"),
        review_target: REVIEW_TARGET_SCHEMA.optional().describe("當 mode=review 時的審查目標"),
        wait_seconds: z
          .number()
          .min(0)
          .max(300)
          .optional()
          .describe("選擇性同步等待秒數（預設 0 立即返回；建議長任務用 0 再呼叫 get_reply）"),
      },
    },
    async (args) => {
      const result = await core.sendMessage({
        message: args.message,
        sessionId: args.session_id,
        role: args.role as SessionRole | undefined,
        mode: args.mode as SendMode | undefined,
        cwd: args.cwd,
        model: args.model,
        effort: args.effort as ReasoningEffort | undefined,
        sandbox: args.sandbox as SandboxMode | undefined,
        approvalPolicy: args.approval_policy as ApprovalPolicy | undefined,
        approvalsReviewer: args.approvals_reviewer as ApprovalsReviewer | undefined,
        name: args.name,
        handoffFrom: args.handoff_from,
        ephemeral: args.ephemeral,
        reviewTarget: args.review_target as ReviewTargetInput | undefined,
        waitSeconds: args.wait_seconds,
      });

      const summaryLines = [
        `已派發至 Codex 會話：${result.sessionId}${result.role ? ` (${getRoleLabel(result.role)})` : ""}`,
        `動作：${result.action} · turn_id=${result.turnId ?? "-"} · 狀態=${result.status} · 模型=${result.model ?? "-"} · effort=${result.effort ?? "-"}`,
      ];
      if (result.reply) {
        summaryLines.push("", formatReplyText(result.reply));
      } else {
        summaryLines.push("提示：可呼叫 get_reply 讀取完成結果、串流進度與 Codex 反向請求。");
      }

      return {
        content: [{ type: "text", text: summaryLines.join("\n") }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 3. Core Tool: get_reply
  server.registerTool(
    "get_reply",
    {
      title: "讀取 Codex 會話回覆",
      description:
        "等待或讀取 Codex 會話的最新回覆、變更檔案、執行指令摘要、待審批／提問請求（pendingRequests）以及 Codex 主動回報（inboxMessages）。支援完整 ID 或前綴。",
      inputSchema: {
        session_id: z.string().optional().describe("Codex threadId 或前綴；省略時可改用 role 解析"),
        role: ROLE_ENUM.optional().describe("以角色解析已綁定的會話：dev / review / test"),
        turn_id: z.string().optional().describe("指定要查詢的回合 ID（預設最新回合）"),
        wait_seconds: z
          .number()
          .min(0)
          .max(300)
          .optional()
          .describe("最長等待回合完成或出現新請求的秒數（預設 15）"),
        include_events: z.boolean().optional().describe("是否附帶最近事件軌跡（預設 false）"),
        since_seq: z.number().int().min(0).optional().describe("僅取大於此序號的雙向訊息"),
      },
    },
    async (args) => {
      const result = await core.getReply({
        sessionId: args.session_id,
        role: args.role as SessionRole | undefined,
        turnId: args.turn_id,
        waitSeconds: args.wait_seconds,
        includeEvents: args.include_events,
        sinceSeq: args.since_seq,
      });
      return {
        content: [{ type: "text", text: formatReplyText(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 4. MCP App Entrypoint Tool: open_bridge_panel (aux_pane + global)
  server.registerTool(
    "open_bridge_panel",
    {
      title: "Hoshi Flow 控制面板",
      description:
        "在側邊欄（aux_pane）或左側全頁（global）開啟 Hoshi Flow 互動控制面板，即時檢視開發／審查／測試會話、AGY 對話 ID、封存操作、跨會話交接與模型 Effort 設定。",
      inputSchema: {
        includeArchived: z.boolean().optional().describe("是否同時載入已封存會話"),
        role: ROLE_FILTER_ENUM.optional().describe("預設篩選角色分頁"),
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Hoshi Flow" },
            { type: "global", title: "Hoshi Flow" },
          ],
        },
      },
    },
    async (args) => {
      const snapshot = await core.getDashboardState({
        includeArchived: args.includeArchived ?? false,
        role: args.role ?? "all",
      });
      const text = [
        `Hoshi Flow 面板已就緒（連線=${snapshot.bridgeStatus.connected ? "已連線" : "待命"}，反向 HTTP MCP=${snapshot.bridgeStatus.reverseHttpUrl ?? "未啟動"}，Claude 自動喚醒=${snapshot.bridgeStatus.claudeWakeAvailable ? `就緒(${snapshot.bridgeStatus.claudeVersion ?? "-"})` : "未偵測"}）。`,
        `Codex 會話：${snapshot.sessions.length} · AGY 對話：${snapshot.agyConversations.length} · Claude 會話：${snapshot.claudeSessions?.length ?? 0} · 工作流：${snapshot.workflows.length} · 同儕訊息：${snapshot.peerMessages.length} · 待處理請求：${snapshot.pendingRequests.length}`,
        `角色內建預設：開發=${ROLE_PRESETS.dev.model}/${ROLE_PRESETS.dev.defaultEffort} / 審查=${ROLE_PRESETS.review.model}/${ROLE_PRESETS.review.defaultEffort} / 測試=${ROLE_PRESETS.test.model}/${ROLE_PRESETS.test.defaultEffort}`,
      ].join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          view: "panel",
          ...snapshot,
        } as Record<string, unknown>,
      };
    },
  );

  // 5. archive_session
  server.registerTool(
    "archive_session",
    {
      title: "封存 Codex 會話",
      description: "自動先釋放 thread/unsubscribe 鎖定再封存指定的 Codex 會話，同時解除角色綁定。",
      inputSchema: {
        session_id: z.string().optional().describe("要封存的 Codex 會話 ID 或前綴"),
        role: ROLE_ENUM.optional().describe("或指定要封存的角色綁定會話：dev / review / test"),
      },
    },
    async (args) => {
      const result = await core.archiveSession({
        sessionId: args.session_id,
        role: args.role as SessionRole | undefined,
      });
      return {
        content: [
          {
            type: "text",
            text: `已封存 Codex 會話 ${result.sessionId}${
              result.unboundRoles.length > 0 ? `（已解除綁定角色：${result.unboundRoles.join(", ")}）` : ""
            }`,
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 6. unarchive_session
  server.registerTool(
    "unarchive_session",
    {
      title: "取消封存 Codex 會話",
      description: "將先前已封存的 Codex 會話取消封存，並可選擇綁定至指定角色。",
      inputSchema: {
        session_id: z.string().min(1).describe("已封存的 Codex 會話 ID 或前綴"),
        bind_role: ROLE_ENUM.optional().describe("選擇性重新綁定為 dev / review / test"),
      },
    },
    async (args) => {
      const result = await core.unarchiveSession({
        sessionId: args.session_id,
        bindRole: args.bind_role as SessionRole | undefined,
      });
      return {
        content: [{ type: "text", text: `已取消封存 Codex 會話 ${result.sessionId}` }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 7. list_agy_conversations
  server.registerTool(
    "list_agy_conversations",
    {
      title: "列出 AGY 對話清單與 ID",
      description: "列出本機 Antigravity (AGY / Gemini) 近期對話與完整／短碼 ID，方便跨會話交接或續接。",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().describe("回傳筆數上限（預設 15）"),
        search_term: z.string().optional().describe("依標題或 ID 篩選"),
      },
    },
    async (args) => {
      const conversations = await core.listAgyConversations({
        limit: args.limit ?? 15,
        searchTerm: args.search_term,
      });
      const text =
        conversations.length === 0
          ? "找不到符合條件的 AGY 對話。"
          : conversations
              .map((c) => `- ${c.title} | id=${c.conversationId} (${c.shortId}) | 訊息數=${c.messageCount}`)
              .join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { conversations } as Record<string, unknown>,
      };
    },
  );

  // 7b. list_claude_sessions
  server.registerTool(
    "list_claude_sessions",
    {
      title: "列出 Claude 會話清單與 ID",
      description:
        "列出本機 Claude Code / Claude Desktop 共享會話（claude:<uuid>）與已註冊的 Claude 同儕，便於指定續接、讀取上下文或自動喚醒。",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("回傳筆數上限（預設 20）"),
        search_term: z.string().optional().describe("依標題、ID 或工作目錄篩選"),
      },
    },
    async (args) => {
      const sessions = core.listClaudeSessions({
        limit: args.limit ?? 20,
        searchTerm: args.search_term,
      });
      const text =
        sessions.length === 0
          ? "找不到符合條件的 Claude 會話。"
          : sessions
              .map(
                (s) =>
                  `- ${s.title} | id=claude:${s.sessionId} (${s.shortId}) | 訊息數=${s.messageCount}${s.cwd ? ` | cwd=${s.cwd}` : ""}`,
              )
              .join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { sessions } as Record<string, unknown>,
      };
    },
  );

  // 8. get_session_context
  server.registerTool(
    "get_session_context",
    {
      title: "讀取任意會話上下文（Codex、AGY 或 Claude）",
      description:
        "依完整 UUID、至少 6 碼前綴、codex:<id>、agy:<id>、claude:<id>、claude:desktop 或角色（dev/review/test）讀取來源會話的近期回合、修改檔案與交接摘要。",
      inputSchema: {
        session_ref: z.string().min(1).describe("會話 ID、前綴或角色"),
        turn_limit: z.number().int().min(1).max(20).optional().describe("擷取最近回合數（預設 6）"),
      },
    },
    async (args) => {
      const packet = await core.getSessionContext(args.session_ref, args.turn_limit ?? 6);
      return {
        content: [{ type: "text", text: packet.handoffSummaryText }],
        structuredContent: packet as unknown as Record<string, unknown>,
      };
    },
  );

  // 9. handoff_session
  server.registerTool(
    "handoff_session",
    {
      title: "依會話 ID 跨會話交接／續接／審查",
      description:
        "指定任意 Codex 或 AGY 來源會話 ID（支援前綴）自動提取上下文，派發至新／既有 Codex 會話或 AGY 對話進行交接、續接或獨立審查；支援指定本次 model（如 6astra）與 effort（如 high/xhigh）。",
      inputSchema: {
        source_session: z.string().min(1).describe("來源 Codex/AGY 會話 ID、前綴或角色"),
        action: ACTION_ENUM.describe("handoff（交接）/ resume（續接）/ review（獨立審查）"),
        target_platform: PLATFORM_ENUM.optional().describe("目標平台：codex（預設）、agy 或 claude"),
        target_session: z.string().optional().describe("既有目標 Codex 會話 ID 或前綴（省略則依 action 自動建立或續接）"),
        target_role: ROLE_ENUM.optional().describe("目標角色：dev / review / test"),
        instructions: z.string().optional().describe("本次交接、續接或審查的明確任務指示"),
        create_new: z.boolean().optional().describe("handoff 時是否建立新 Codex 會話（預設 true）"),
        cwd: z.string().optional().describe("工作目錄覆寫（預設繼承來源 Codex 會話 cwd）"),
        model: z.string().optional().describe("本次模型覆寫（如 6astra / gpt-6-astra / gpt-6.2-astra / gpt-6.2-sol）"),
        effort: EFFORT_ENUM.optional().describe("本次推理強度覆寫（如 high / xhigh / max）"),
        sandbox: SANDBOX_ENUM.optional().describe("本次沙盒覆寫"),
        wait_seconds: z.number().min(0).max(300).optional().describe("選擇性等待回覆秒數（預設 0）"),
      },
    },
    async (args) => {
      const result = await core.handoffSession({
        sourceSession: args.source_session,
        action: args.action as HandoffAction,
        targetPlatform: args.target_platform as SessionPlatform | undefined,
        targetSession: args.target_session,
        targetRole: args.target_role as SessionRole | undefined,
        instructions: args.instructions,
        createNew: args.create_new,
        cwd: args.cwd,
        model: args.model,
        effort: args.effort as ReasoningEffort | undefined,
        sandbox: args.sandbox as SandboxMode | undefined,
        waitSeconds: args.wait_seconds,
      });
      const text = [
        `已完成跨會話 ${result.action}：${result.sourcePlatform}:${result.sourceSessionId} → ${result.targetPlatform}:${result.targetSessionId ?? "(已記入收件匣)"}`,
        result.model ? `模型=${result.model} · effort=${result.effort ?? "-"} · 角色=${result.targetRole ?? "-"}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 10. configure_model_defaults
  server.registerTool(
    "configure_model_defaults",
    {
      title: "查詢或設定模型與角色預設 Effort",
      description:
        "查詢各 Codex 模型支援的 reasoning effort，並持久化設定「某模型的預設 effort」（例如 gpt-6-astra=xhigh）或「開發／審查／測試角色的預設模型、effort 與沙盒」。傳入 null 可清除覆寫恢復內建預設。",
      inputSchema: {
        model: z.string().optional().describe("要設定預設 effort 的模型（支援 6astra / 6.2astra / 6.2sol 等簡寫）"),
        default_effort: EFFORT_ENUM.nullable().optional().describe("該模型的預設 effort，或 null 清除"),
        role: ROLE_ENUM.optional().describe("要修改預設的角色：dev / review / test"),
        role_model: z.string().nullable().optional().describe("該角色的預設模型，或 null 恢復內建"),
        role_effort: EFFORT_ENUM.nullable().optional().describe("該角色的預設 effort，或 null 恢復內建"),
        role_sandbox: SANDBOX_ENUM.nullable().optional().describe("該角色的預設沙盒，或 null 恢復內建"),
      },
    },
    async (args) => {
      const result = await core.configureModelDefaults({
        model: args.model,
        defaultEffort: args.default_effort as ReasoningEffort | null | undefined,
        role: args.role as SessionRole | undefined,
        roleModel: args.role_model,
        roleEffort: args.role_effort as ReasoningEffort | null | undefined,
        roleSandbox: args.role_sandbox as SandboxMode | null | undefined,
      });
      const lines = [
        `模型預設 Effort：${JSON.stringify(result.modelDefaultEfforts)}`,
        `角色覆寫預設：${JSON.stringify(result.roleDefaults)}`,
        `可用模型數：${result.models.length}`,
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 11. respond_codex_request
  server.registerTool(
    "respond_codex_request",
    {
      title: "回覆 Codex 審批或提問",
      description:
        "針對 Codex 發出的指令／改檔審批請求、requestUserInput 或 ask_orchestrator 提問送出裁決或回覆，立即解除阻塞。",
      inputSchema: {
        request_id: z.string().min(1).describe("待處理請求的 request_id"),
        decision: DECISION_ENUM.optional().describe("審批決定（command_approval / file_change_approval）"),
        answers: z
          .record(z.union([z.string(), z.array(z.string())]))
          .optional()
          .describe("回答 requestUserInput 的問題映射 { [questionId]: answer }"),
        reply: z.string().optional().describe("回覆 ask_orchestrator 的決策文字"),
        success: z.boolean().optional().describe("動態工具回傳是否成功（預設 true）"),
      },
    },
    async (args) => {
      const result = core.respondCodexRequest({
        requestId: args.request_id,
        decision: args.decision,
        answers: args.answers,
        reply: args.reply,
        success: args.success,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as Record<string, unknown>,
      };
    },
  );

  // 12. interrupt_session
  server.registerTool(
    "interrupt_session",
    {
      title: "中斷 Codex 進行中回合",
      description: "呼叫 turn/interrupt 中斷指定 Codex 會話或角色目前正在執行的回合。",
      inputSchema: {
        session_id: z.string().optional().describe("Codex threadId"),
        role: ROLE_ENUM.optional().describe("角色頻道：dev / review / test"),
        turn_id: z.string().optional().describe("選擇性指定要中斷的 turnId"),
      },
    },
    async (args) => {
      const result = await core.interruptSession({
        sessionId: args.session_id,
        role: args.role as SessionRole | undefined,
        turnId: args.turn_id,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as Record<string, unknown>,
      };
    },
  );

  // 13. bind_role_session
  server.registerTool(
    "bind_role_session",
    {
      title: "綁定角色會話",
      description: "將既有的 Codex 會話（包含 Codex Desktop 建立的會話）綁定到開發／審查／測試角色，或傳 null 解除綁定。",
      inputSchema: {
        role: ROLE_ENUM.describe("目標角色：dev / review / test"),
        session_id: z.string().nullable().describe("要綁定的 Codex threadId，或 null 表示解除綁定"),
      },
    },
    async (args) => {
      const result = core.bindRoleSession(args.role as SessionRole, args.session_id);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as Record<string, unknown>,
      };
    },
  );

  // 14. get_bridge_inbox
  server.registerTool(
    "get_bridge_inbox",
    {
      title: "讀取雙向通訊收件匣",
      description:
        "讀取 Codex 透過 dynamicTools 或 Codex Desktop 反向 MCP 送回的訊息、待處理請求與 Bridge 執行狀態。",
      inputSchema: {
        since_seq: z.number().int().min(0).optional().describe("只讀取序號大於 since_seq 的訊息"),
        unread_only: z.boolean().optional().describe("只讀取未讀訊息"),
        session_id: z.string().optional().describe("篩選特定 Codex 會話 ID"),
        role: ROLE_ENUM.optional().describe("篩選角色：dev / review / test"),
        limit: z.number().int().min(1).max(200).optional().describe("回傳筆數上限（預設 50）"),
        ack_up_to_seq: z.number().int().min(0).optional().describe("將序號小於等於此值的訊息標記為已讀"),
      },
    },
    async (args) => {
      const result = core.getBridgeInbox({
        sinceSeq: args.since_seq,
        unreadOnly: args.unread_only,
        sessionId: args.session_id,
        role: args.role as SessionRole | undefined,
        limit: args.limit,
        ackUpToSeq: args.ack_up_to_seq,
      });
      const summary = [
        `Bridge 狀態：Codex=${result.runtime.connected ? "已連線" : "待命"} (${result.runtime.codexVersion ?? "-"}) · 反向 HTTP MCP=${result.runtime.reverseHttpUrl ?? "-"} · AGY LS=${result.runtime.agyLsConnected ? `已就緒(${result.runtime.agyLsSource ?? "env"})` : "未同步"} · Claude Wake=${result.runtime.claudeWakeAvailable ? `已就緒(${result.runtime.claudeVersion ?? "-"})` : "未偵測"}`,
        `待處理請求：${result.pendingRequests.length} · 本次取得訊息：${result.messages.length} 則（lastSeq=${result.lastSeq}）`,
        ...result.messages.slice(-10).map(
          (m) => `- #${m.seq} [${m.direction}/${m.kind}] ${m.title}: ${m.message.slice(0, 160)}`,
        ),
      ].join("\n");
      return {
        content: [{ type: "text", text: summary }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 15. send_peer_message (AGY <-> AGY, Codex <-> Codex, Claude <-> Claude, AGY <-> Codex <-> Claude, workflow, broadcast)
  server.registerTool(
    "send_peer_message",
    {
      title: "跨對話／同來源傳訊與自動喚醒派發",
      description:
        "向任意同來源或跨平台會話傳送訊息、進度同步、阻塞回報、回覆或任務派發：支援 AGY↔AGY（agy:<id> / new:agy）、Codex↔Codex（codex:<id> / dev / review / test / new:codex）、Claude（claude:desktop / claude:<id> / new:claude）、工作流頻道（workflow:<wfId>）與全體廣播（broadcast）。預設會自動即時喚醒目標 AGY、Codex 或 Claude 會話（Claude 支援活躍長輪詢直接投遞或自動喚醒本機／Claude Desktop 內建 Claude Code CLI 並回傳結果）。",
      inputSchema: {
        to: z
          .string()
          .min(1)
          .describe(
            "目標位址：agy:<id>、codex:<id>、claude:desktop、claude:<id>、至少 6 碼唯一前綴、dev/review/test、workflow:<wfId>、broadcast、new:agy、new:codex 或 new:claude",
          ),
        title: z.string().min(1).describe("簡短主旨"),
        message: z.string().min(1).describe("訊息、進度同步內容或具體任務說明"),
        kind: PEER_KIND_ENUM.optional().describe(
          "訊息類型：message / task / progress / sync / handoff / blocker / reply（預設 message）",
        ),
        priority: PRIORITY_ENUM.optional().describe("優先級：normal / high（task 與 blocker 預設 high）"),
        from_session: z
          .string()
          .optional()
          .describe("發送方會話 ID（例如 agy:<id>、codex:<id> 或 claude:<id>，方便對方直接回覆）"),
        from_label: z.string().optional().describe("選填發送方顯示名稱"),
        workflow_id: z.string().optional().describe("關聯的工作流 ID（例如 wf_xxxxxxxx）"),
        task_id: z.string().optional().describe("關聯的工作流任務 ID"),
        files: z.array(z.string()).optional().describe("相關檔案路徑清單"),
        artifacts: z.array(z.string()).optional().describe("相關產物路徑清單"),
        reply_to_id: z.string().optional().describe("回覆哪一則同儕訊息 ID"),
        requires_reply: z.boolean().optional().describe("是否期待對方回覆"),
        deliver_live: z
          .boolean()
          .optional()
          .describe("是否立即喚醒／派發目標 AGY、Codex 或 Claude 會話（預設 true）；false 僅入佇列"),
        cwd: z.string().optional().describe("目標為 Codex、Claude 或 new:agy 時的工作目錄覆寫"),
        model: z.string().optional().describe("目標為 Codex/Claude/new:agy 時的模型覆寫（如 6astra、opus、sonnet）"),
        effort: EFFORT_ENUM.optional().describe("目標為 Codex/Claude 時的推理強度覆寫"),
        sandbox: SANDBOX_ENUM.optional().describe("目標為 Codex/Claude 時的沙盒覆寫（read-only / workspace-write / danger-full-access）"),
        wait_seconds: z.number().min(0).max(300).optional().describe("目標為 Codex 或 Claude 時選擇性等待回覆秒數"),
      },
    },
    async (args) => {
      const result = await core.sendPeerMessage({
        fromSession: args.from_session,
        fromLabel: args.from_label,
        to: args.to,
        title: args.title,
        message: args.message,
        kind: args.kind as PeerMessageKind | undefined,
        priority: args.priority,
        workflowId: args.workflow_id,
        taskId: args.task_id,
        files: args.files,
        artifacts: args.artifacts,
        replyToId: args.reply_to_id,
        requiresReply: args.requires_reply,
        deliverLive: args.deliver_live,
        cwd: args.cwd,
        model: args.model,
        effort: args.effort as ReasoningEffort | undefined,
        sandbox: args.sandbox as SandboxMode | undefined,
        waitSeconds: args.wait_seconds,
      });
      const lines = [
        `已發送同儕訊息 #${result.message.seq} [${result.message.kind}/${result.message.priority}]：${result.message.from} → ${result.targetPeer}`,
        `投遞狀態：${result.delivery}${result.deliveryHint ? `\n提示：${result.deliveryHint}` : ""}`,
        ...(result.claudeWake?.replyText ? ["", `Claude 回覆：\n${result.claudeWake.replyText}`] : []),
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 16. get_peer_messages
  server.registerTool(
    "get_peer_messages",
    {
      title: "讀取／等待同儕訊息與進度同步",
      description:
        "讀取或長輪詢（wait_seconds）指定 AGY 對話、Codex 會話或工作流的同儕訊息與進度同步；支援 unread_only、since_seq 與 ack_up_to_seq 標記已讀。",
      inputSchema: {
        session_ref: z
          .string()
          .optional()
          .describe("要查詢的會話位址（如 agy:<id>、codex:<id>、dev/review/test、workflow:<id> 或 all）"),
        workflow_id: z.string().optional().describe("只篩選指定工作流的訊息"),
        unread_only: z.boolean().optional().describe("只回傳未讀訊息"),
        since_seq: z.number().int().min(0).optional().describe("只回傳序號大於此值的訊息"),
        ack_up_to_seq: z.number().int().min(0).optional().describe("將序號 <= 此值的訊息標記為已讀"),
        wait_seconds: z
          .number()
          .min(0)
          .max(120)
          .optional()
          .describe("無符合訊息時最長等待秒數（0..120，預設 0 立即返回）"),
        limit: z.number().int().min(1).max(200).optional().describe("回傳上限（預設 30）"),
      },
    },
    async (args) => {
      const result = await core.getPeerMessages({
        sessionRef: args.session_ref,
        workflowId: args.workflow_id,
        unreadOnly: args.unread_only,
        sinceSeq: args.since_seq,
        ackUpToSeq: args.ack_up_to_seq,
        waitSeconds: args.wait_seconds,
        limit: args.limit,
      });
      const lines = [
        `同儕收件匣 (${result.targetPeer})：取得 ${result.messages.length} 則 · 未讀 ${result.unreadCount} · lastSeq=${result.lastSeq}${result.ackedCount > 0 ? ` · 本次已確認 ${result.ackedCount} 則` : ""}`,
        ...result.messages.slice(-15).map((m) => {
          const body =
            m.message.length > 4000 ? `${m.message.slice(0, 4000)}…` : m.message;
          const filesLine = m.files?.length ? `\n  Files: ${m.files.join(", ")}` : "";
          const wfTag = m.workflowId
            ? ` · ${m.workflowId}${m.taskId ? `/${m.taskId}` : ""}`
            : "";
          return `\n### #${m.seq} [${m.kind}${m.priority === "high" ? "/HIGH" : ""} · ${m.deliveryStatus}${wfTag}] ${m.from} → ${m.to}\nTitle: ${m.title}\n${body}${filesLine}`;
        }),
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 17. create_workflow
  server.registerTool(
    "create_workflow",
    {
      title: "建立多 Agent 協作工作流",
      description:
        "建立具任務階段、負責人與相依關係（depends_on）的有狀態工作流；支援內建範本 feature_dev（規劃→開發→審查/測試→收尾）、bugfix、parallel_review 與 custom 自訂任務。",
      inputSchema: {
        title: z.string().min(1).describe("工作流標題"),
        goal: z.string().min(1).describe("整體目標與驗收標準"),
        template: WORKFLOW_TEMPLATE_ENUM.optional().describe(
          "內建範本：feature_dev / bugfix / parallel_review / custom（預設 custom）",
        ),
        cwd: z.string().optional().describe("工作流主要工作目錄"),
        owner: z.string().optional().describe("主控會話 ID（例如 agy:<id>）"),
        participants: z.array(z.string()).optional().describe("參與會話清單（如 agy:<id>、codex:<id>）"),
        tasks: z.array(WORKFLOW_TASK_INPUT_SCHEMA).optional().describe("自訂任務清單（提供時覆蓋範本預設任務）"),
      },
    },
    async (args) => {
      const mappedTasks: WorkflowTaskInput[] | undefined = args.tasks?.map((t) => ({
        taskId: t.task_id,
        title: t.title,
        description: t.description,
        stage: t.stage,
        assignee: t.assignee,
        assigneePlatform: t.assignee_platform as SessionPlatform | undefined,
        role: t.role as SessionRole | undefined,
        model: t.model,
        effort: t.effort as ReasoningEffort | undefined,
        dependsOn: t.depends_on,
      }));
      const result = await core.createWorkflow({
        title: args.title,
        goal: args.goal,
        template: args.template as WorkflowTemplate | undefined,
        cwd: args.cwd,
        owner: args.owner,
        participants: args.participants,
        tasks: mappedTasks,
      });
      const lines = [
        `已建立工作流 ${result.workflow.workflowId}：${result.workflow.title}`,
        `目標：${result.workflow.goal}`,
        `可立即派發任務：${result.readyTaskIds.join(", ") || "(無)"}`,
        ...result.workflow.tasks.map(
          (t) =>
            `- [${t.taskId}] ${t.title} (${t.status}${t.role ? ` · ${t.role}` : ""}${t.assignee ? ` · ${t.assignee}` : ""}${t.dependsOn?.length ? ` · 依賴 ${t.dependsOn.join(",")}` : ""})`,
        ),
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 18. get_workflow
  server.registerTool(
    "get_workflow",
    {
      title: "檢視工作流進度與任務狀態",
      description:
        "省略 workflow_id 時列出所有進行中工作流；指定 workflow_id 時回傳詳細任務進度、可派發任務（readyTaskIds）、阻塞項目與近期同儕同步訊息。",
      inputSchema: {
        workflow_id: z.string().optional().describe("工作流 ID 或前綴（省略則列出全部）"),
        include_archived: z.boolean().optional().describe("是否包含已封存工作流（預設 false）"),
      },
    },
    async (args) => {
      const result = core.getWorkflow({
        workflowId: args.workflow_id,
        includeArchived: args.include_archived,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      };
    },
  );

  // 19. update_workflow_task
  server.registerTool(
    "update_workflow_task",
    {
      title: "更新工作流任務進度與自動同步",
      description:
        "更新工作流任務的狀態、進度百分比、摘要、變更檔案或負責人（或新增任務 / 變更工作流狀態）；更新後會自動向工作流頻道廣播、通知 owner 並通知新解除相依阻塞的下游任務負責人。",
      inputSchema: {
        workflow_id: z.string().min(1).describe("工作流 ID"),
        task_id: z.string().min(1).describe("任務 ID（若僅更新 workflow_status 可傳任意非空值如 _workflow）"),
        status: WORKFLOW_TASK_STATUS_ENUM.optional().describe(
          "任務狀態：pending / in_progress / blocked / in_review / done / failed",
        ),
        workflow_status: WORKFLOW_STATUS_ENUM.optional().describe(
          "選擇性更新整個工作流狀態：active / paused / completed / archived",
        ),
        progress_pct: z.number().min(0).max(100).optional().describe("任務進度 0..100"),
        progress_note: z.string().optional().describe("進度備註"),
        result_summary: z.string().optional().describe("完成摘要或審查結論"),
        files: z.array(z.string()).optional().describe("變更檔案路徑清單"),
        artifacts: z.array(z.string()).optional().describe("產物路徑清單"),
        assignee: z.string().optional().describe("更新任務負責人（agy:<id>、codex:<id> 或角色）"),
        role: ROLE_ENUM.optional(),
        model: z.string().optional(),
        effort: EFFORT_ENUM.optional(),
        updated_by: z.string().optional().describe("更新者會話 ID"),
        add_task: WORKFLOW_TASK_INPUT_SCHEMA.optional().describe("選擇性於工作流新增一個任務"),
      },
    },
    async (args) => {
      const addTask: WorkflowTaskInput | undefined = args.add_task
        ? {
            taskId: args.add_task.task_id,
            title: args.add_task.title,
            description: args.add_task.description,
            stage: args.add_task.stage,
            assignee: args.add_task.assignee,
            assigneePlatform: args.add_task.assignee_platform as SessionPlatform | undefined,
            role: args.add_task.role as SessionRole | undefined,
            model: args.add_task.model,
            effort: args.add_task.effort as ReasoningEffort | undefined,
            dependsOn: args.add_task.depends_on,
          }
        : undefined;
      const result = await core.updateWorkflowTask({
        workflowId: args.workflow_id,
        taskId: args.task_id === "_workflow" ? "" : args.task_id,
        status: args.status as WorkflowTaskStatus | undefined,
        workflowStatus: args.workflow_status as WorkflowStatus | undefined,
        progressPct: args.progress_pct,
        progressNote: args.progress_note,
        resultSummary: args.result_summary,
        files: args.files,
        artifacts: args.artifacts,
        assignee: args.assignee,
        role: args.role as SessionRole | undefined,
        model: args.model,
        effort: args.effort as ReasoningEffort | undefined,
        updatedBy: args.updated_by,
        addTask,
      });
      const lines = [
        `工作流 ${result.workflow.workflowId} (${result.workflow.status}) · 總進度 ${result.progressPct}%`,
        result.task
          ? `任務 [${result.task.taskId}] ${result.task.title} -> ${result.task.status} (${result.task.progressPct ?? 0}%)`
          : "已更新工作流狀態",
        result.newlyUnblockedTaskIds.length > 0
          ? `新解鎖下游任務：${result.newlyUnblockedTaskIds.join(", ")}`
          : "",
        `已發出同步通知：${result.notifications.length} 則`,
      ]
        .filter(Boolean)
        .join("\n");
      return {
        content: [{ type: "text", text: lines }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 20. dispatch_workflow_task
  server.registerTool(
    "dispatch_workflow_task",
    {
      title: "派發工作流任務給目標 Agent",
      description:
        "驗證任務相依性（depends_on 皆為 done，或 force=true）後，自動組裝工作流目標、上游已完成任務摘要與檔案清單，派發給指定的 Codex 會話／角色或 AGY 對話，並將任務標記為 in_progress。",
      inputSchema: {
        workflow_id: z.string().min(1).describe("工作流 ID"),
        task_id: z.string().min(1).describe("要派發的任務 ID"),
        target: z
          .string()
          .optional()
          .describe("覆寫目標位址（如 agy:<id>、codex:<id>、dev/review/test、new:codex、new:agy）"),
        instructions: z.string().optional().describe("附加派發說明"),
        model: z.string().optional().describe("本次模型覆寫（支援 6astra 等簡寫）"),
        effort: EFFORT_ENUM.optional().describe("本次推理強度覆寫"),
        sandbox: SANDBOX_ENUM.optional().describe("本次沙盒覆寫"),
        force: z.boolean().optional().describe("是否忽略未完成相依性強制派發（預設 false）"),
        dispatched_by: z.string().optional().describe("派發者會話 ID"),
        wait_seconds: z.number().min(0).max(300).optional().describe("目標為 Codex 時選擇性等待秒數"),
      },
    },
    async (args) => {
      const result = await core.dispatchWorkflowTask({
        workflowId: args.workflow_id,
        taskId: args.task_id,
        target: args.target,
        instructions: args.instructions,
        model: args.model,
        effort: args.effort as ReasoningEffort | undefined,
        sandbox: args.sandbox as SandboxMode | undefined,
        force: args.force,
        dispatchedBy: args.dispatched_by,
        waitSeconds: args.wait_seconds,
      });
      const text = [
        `已派發工作流任務 [${result.workflow.workflowId}/${result.task.taskId}] ${result.task.title}`,
        `目標：${result.dispatchResult.targetPeer} · 投遞=${result.dispatchResult.delivery}`,
      ].join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 21. App-only Tool: app_get_dashboard_state
  server.registerTool(
    "app_get_dashboard_state",
    {
      title: "App Dashboard Snapshot",
      description: "Internal app-only tool to refresh full Codex Bridge UI state.",
      inputSchema: {
        includeArchived: z.boolean().optional(),
        role: ROLE_FILTER_ENUM.optional(),
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const snapshot = await core.getDashboardState({
        includeArchived: args.includeArchived ?? false,
        role: args.role ?? "all",
      });
      return {
        content: [{ type: "text", text: `Updated ${snapshot.sessions.length} sessions` }],
        structuredContent: snapshot as unknown as Record<string, unknown>,
      };
    },
  );

  // 16. App-only Tool: app_get_session_transcript
  server.registerTool(
    "app_get_session_transcript",
    {
      title: "App Session Transcript",
      description: "Internal app-only tool to fetch turn history for a selected Codex session.",
      inputSchema: {
        session_id: z.string().min(1),
        limit: z.number().int().min(1).max(20).optional(),
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const transcript = await core.getSessionTranscript(args.session_id, args.limit ?? 6);
      return {
        content: [{ type: "text", text: `Loaded ${transcript.turns.length} turns for ${args.session_id}` }],
        structuredContent: transcript as unknown as Record<string, unknown>,
      };
    },
  );

  // 17. App-only Tool: app_set_ui_preferences
  server.registerTool(
    "app_set_ui_preferences",
    {
      title: "App UI Preferences",
      description: "Internal app-only tool to persist UI locale preferences across panel reloads.",
      inputSchema: {
        locale: z.enum(["zh-TW", "zh-CN", "en", "ja"]).nullable().optional(),
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const saved =
        args.locale !== undefined
          ? core.setUiLocale(args.locale as UiLocale | null)
          : (await core.getDashboardState({ includeArchived: false, role: "all" })).uiLocale;
      return {
        content: [{ type: "text", text: `Saved UI locale: ${saved ?? "auto"}` }],
        structuredContent: { locale: saved ?? null } as Record<string, unknown>,
      };
    },
  );

  return server;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

async function probeReverseHttpHealth(mcpUrl: string, timeoutMs = 1500): Promise<boolean> {
  const healthUrl = mcpUrl.replace(/\/mcp\/?$/, "/healthz");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();
  try {
    const resp = await fetch(healthUrl, { signal: controller.signal });
    return resp.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function reconcileBridgeRuntimeInfo(
  store: StateStore,
  selfInfo: RuntimeEndpointInfo,
  opts: { isPrimaryPort?: boolean; healthTimeoutMs?: number } = {},
): Promise<boolean> {
  const current = store.readRuntimeInfo();
  if (!current) {
    store.writeRuntimeInfo(selfInfo);
    return true;
  }
  if (current.pid === selfInfo.pid) {
    if (
      current.url !== selfInfo.url ||
      current.port !== selfInfo.port ||
      current.token !== selfInfo.token
    ) {
      store.writeRuntimeInfo(selfInfo);
      return true;
    }
    return false;
  }

  const alive =
    isProcessAlive(current.pid) &&
    (await probeReverseHttpHealth(current.url, opts.healthTimeoutMs ?? 1500));
  if (!alive || opts.isPrimaryPort) {
    store.writeRuntimeInfo(selfInfo);
    return true;
  }
  return false;
}

export async function runAgyBridgeServer(): Promise<void> {
  const dataDir = resolveSharedDataDir();
  const store = new StateStore(dataDir);
  store.syncAgyLsRuntimeFromEnv(process.env, {
    source: "mcp_env",
    cwd: process.cwd(),
    pid: process.pid,
  });
  const client = new CodexAppServerClient();
  const defaultCwd =
    process.env.HOSHI_FLOW_DEFAULT_CWD?.trim() ||
    process.env.CODEX_BRIDGE_DEFAULT_CWD?.trim() ||
    process.cwd();
  const manager = new CodexSessionManager(client, store, defaultCwd);

  let reverseHttp: CodexReverseHttpServer | null = null;
  const core = new BridgeCore(manager, {
    getReverseHttpUrl: () => reverseHttp?.url ?? null,
    defaultCwd,
  });

  const configuredPort = Number.parseInt(
    process.env.HOSHI_FLOW_HTTP_PORT || process.env.CODEX_BRIDGE_HTTP_PORT || "47835",
    10,
  );
  const preferredPort = Number.isFinite(configuredPort) ? configuredPort : 47835;
  reverseHttp = new CodexReverseHttpServer(core, {
    port: preferredPort,
  });

  const httpInfo = await reverseHttp.start();

  let codexBinary = "";
  let codexVersion = "pending";
  try {
    const init = await client.ensureConnected();
    codexBinary = client.codexBinary ?? "";
    codexVersion = client.codexVersion ?? init.userAgent;
  } catch (err) {
    client.lastError = err instanceof Error ? err.message : String(err);
  }

  const selfRuntimeInfo: RuntimeEndpointInfo = {
    pluginVersion: flowVersion,
    restartId: process.env.HOSHI_FLOW_RESTART_ID,
    url: httpInfo.url,
    port: httpInfo.port,
    token: httpInfo.token,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    codexBinary,
    codexVersion,
    dataDir,
  };
  const isPrimaryPort = preferredPort > 0 && httpInfo.port === preferredPort;
  await reconcileBridgeRuntimeInfo(store, selfRuntimeInfo, { isPrimaryPort });

  // Periodically self-heal runtime.json if another instance exited or the file disappeared.
  const runtimeReconcileTimer = setInterval(() => {
    void manager.syncLogin().catch((err) => {
      client.lastError = err instanceof Error ? err.message : "Codex login synchronization failed";
    });
    void reconcileBridgeRuntimeInfo(store, selfRuntimeInfo, { isPrimaryPort }).catch(() => undefined);
  }, 5_000);
  runtimeReconcileTimer.unref();

  const stopUpdates = startUpdateChecks(dataDir, () =>
    store.readRuntimeInfo()?.pid === process.pid && !manager.hasActiveWork() &&
    !client.isDispatching && !core.claudeManager.isBusy,
  );
  const mcpServer = createAgyMcpServer({ core });
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(runtimeReconcileTimer);
    stopUpdates();
    store.clearRuntimeInfoIfOwned(process.pid);
    core.close();
    await Promise.allSettled([
      reverseHttp?.close(),
      manager.close(),
      mcpServer.close(),
    ]);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.stdin.on("end", () => void shutdown());
}
