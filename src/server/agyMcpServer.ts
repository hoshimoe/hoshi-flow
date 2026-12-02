import fs from "node:fs";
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
  ReasoningEffort,
  ReviewTargetInput,
  SandboxMode,
  SendMode,
  SessionPlatform,
  SessionRole,
  UiLocale,
} from "../shared/types.js";
import { BridgeCore } from "./bridgeCore.js";
import { CodexReverseHttpServer } from "./codexReverseHttp.js";

export const APP_RESOURCE_URI = "ui://hoshi-flow/app.html";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";

const ROLE_ENUM = z.enum(["dev", "review", "test"]);
const ROLE_FILTER_ENUM = z.enum(["all", "dev", "review", "test"]);
const MODE_ENUM = z.enum(["auto", "start", "resume", "steer", "review"]);
const ACTION_ENUM = z.enum(["handoff", "resume", "review"]);
const PLATFORM_ENUM = z.enum(["codex", "agy"]);
const SANDBOX_ENUM = z.enum(["read-only", "workspace-write", "danger-full-access"]);
const APPROVAL_ENUM = z.enum(["on-request", "untrusted", "never"]);
const REVIEWER_ENUM = z.enum(["auto_review", "user", "guardian_subagent"]);
const EFFORT_ENUM = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const DECISION_ENUM = z.enum(["accept", "acceptForSession", "decline", "cancel"]);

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
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>Codex Bridge</title></head><body><p>Codex Bridge UI bundle not found at ${htmlPath}. Run <code>npm run build</code>.</p></body></html>`;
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
      : s.turnStatus === "inProgress"
        ? "執行中"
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
  const lines: string[] = [
    `會話：${res.sessionId}${res.role ? ` (${getRoleLabel(res.role)})` : ""}`,
    `回合：${res.turnId ?? "-"} · 狀態：${res.turnStatus}${res.timedOutWait ? "（等待逾時，仍在執行）" : ""}`,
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
      version: "0.2.0",
    },
    {
      instructions: [
        "Hoshi Flow 連接 Antigravity (Gemini) 與本機 Codex App Server，提供開發會話 (dev)、審查會話 (review) 與測試會話 (test) 的跨 Agent 工作流協作。",
        "核心流程：以 list_sessions / list_agy_conversations 檢視會話與 ID；用 send_message 指定角色、會話 ID（支援完整 UUID 與前綴）、本次 model（支援 6astra/6.2astra/6.2sol 等簡寫）與 effort；用 handoff_session / get_session_context 依會話 ID 跨 AGY↔Codex 交接、續接或獨立審查；用 archive_session / unarchive_session 封存會話；用 configure_model_defaults 配置每模型與每角色的預設 effort。",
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
        `Codex Bridge 面板已就緒（連線=${snapshot.bridgeStatus.connected ? "已連線" : "待命"}，反向 HTTP MCP=${snapshot.bridgeStatus.reverseHttpUrl ?? "未啟動"}）。`,
        `Codex 會話：${snapshot.sessions.length} · AGY 對話：${snapshot.agyConversations.length} · 待處理請求：${snapshot.pendingRequests.length} · 收件匣：${snapshot.inbox.length} 則`,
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

  // 8. get_session_context
  server.registerTool(
    "get_session_context",
    {
      title: "讀取任意會話上下文（Codex 或 AGY）",
      description:
        "依完整 UUID、至少 6 碼前綴、codex:<id>、agy:<id> 或角色（dev/review/test）讀取來源會話的近期回合、修改檔案與交接摘要。",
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
        target_platform: PLATFORM_ENUM.optional().describe("目標平台：codex（預設）或 agy"),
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
        `Bridge 狀態：Codex=${result.runtime.connected ? "已連線" : "待命"} (${result.runtime.codexVersion ?? "-"}) · 反向 HTTP MCP=${result.runtime.reverseHttpUrl ?? "-"}`,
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

  // 15. App-only Tool: app_get_dashboard_state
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

export async function runAgyBridgeServer(): Promise<void> {
  const dataDir = resolveSharedDataDir();
  const store = new StateStore(dataDir);
  const client = new CodexAppServerClient();
  const defaultCwd =
    process.env.HOSHI_FLOW_DEFAULT_CWD?.trim() ||
    process.env.CODEX_BRIDGE_DEFAULT_CWD?.trim() ||
    process.cwd();
  const manager = new CodexSessionManager(client, store, defaultCwd);

  let reverseHttp: CodexReverseHttpServer | null = null;
  const core = new BridgeCore(manager, {
    getReverseHttpUrl: () => reverseHttp?.url ?? null,
  });

  const configuredPort = Number.parseInt(
    process.env.HOSHI_FLOW_HTTP_PORT || process.env.CODEX_BRIDGE_HTTP_PORT || "47835",
    10,
  );
  reverseHttp = new CodexReverseHttpServer(core, {
    port: Number.isFinite(configuredPort) ? configuredPort : 47835,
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

  store.writeRuntimeInfo({
    url: httpInfo.url,
    port: httpInfo.port,
    token: httpInfo.token,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    codexBinary,
    codexVersion,
    dataDir,
  });

  const mcpServer = createAgyMcpServer({ core });
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    store.clearRuntimeInfoIfOwned(process.pid);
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
