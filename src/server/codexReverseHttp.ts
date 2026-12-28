import { version as flowVersion } from "../../package.json";
import crypto from "node:crypto";
import { CodexAuthChangedError } from "../codex/appServerClient.js";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { BridgeCore, WorkflowTaskInput } from "./bridgeCore.js";
import type {
  ApprovalPolicy,
  ApprovalsReviewer,
  BridgeMessageKind,
  HandoffAction,
  PeerMessageKind,
  ReasoningEffort,
  ReviewTargetInput,
  SandboxMode,
  SendMode,
  SessionPlatform,
  SessionRole,
  UiLocale,
  WorkflowStatus,
  WorkflowTaskStatus,
  WorkflowTemplate,
} from "../shared/types.js";

export interface CodexReverseHttpOptions {
  port?: number;
  host?: string;
  token?: string;
}

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const ROLE_ENUM = z.enum(["dev", "review", "test"]);
const KIND_ENUM = z.enum(["progress", "finding", "blocker", "handoff", "completed"]);
const ACTION_ENUM = z.enum(["handoff", "resume", "review"]);
const PLATFORM_ENUM = z.enum(["codex", "agy", "claude"]);
const EFFORT_ENUM = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const SANDBOX_ENUM = z.enum(["read-only", "workspace-write", "danger-full-access"]);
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

function registerCodexReverseTools(server: McpServer, core: BridgeCore): void {
  server.registerTool(
    "notify_orchestrator",
    {
      title: "回報給 AGY / Gemini 主控",
      description:
        "向 AGY / Gemini 主控（Orchestrator）與 Bridge 面板傳送非阻塞進度、審查發現、阻塞原因或交接摘要。",
      inputSchema: {
        from_session: z.string().optional().describe("目前 Codex 會話 ID（若有）"),
        role: ROLE_ENUM.optional().describe("會話角色：dev / review / test"),
        kind: KIND_ENUM.optional().describe("訊息類型：progress / finding / blocker / handoff / completed"),
        title: z.string().min(1).describe("簡短標題"),
        message: z.string().min(1).describe("詳細回報或交接內容"),
        files: z.array(z.string()).optional().describe("相關檔案路徑清單"),
        suggested_next_action: z.string().optional().describe("建議主控或下一個會話執行的動作"),
        trigger_agy_conversation: z
          .boolean()
          .optional()
          .describe("若為 true，且本機 AGY 語言伺服器可用，另開一個新 AGY 對話喚醒 Gemini"),
      },
    },
    async (args) => {
      const result = await core.codexNotifyOrchestrator({
        fromSessionId: args.from_session,
        role: args.role as SessionRole | undefined,
        kind: (args.kind as BridgeMessageKind | undefined) ?? "progress",
        title: args.title,
        message: args.message,
        files: args.files,
        suggestedNextAction: args.suggested_next_action,
        triggerAgyConversation: args.trigger_agy_conversation,
        source: "reverse_mcp",
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "ask_orchestrator",
    {
      title: "向 AGY / Gemini 主控提問",
      description:
        "當需要架構裁示、產品規格確認或權限核准時，向 AGY / Gemini 主控發送問題並等待回覆（逾時會回傳 request_id 供後續拉取）。",
      inputSchema: {
        from_session: z.string().optional().describe("目前 Codex 會話 ID（若有）"),
        role: ROLE_ENUM.optional().describe("會話角色：dev / review / test"),
        question: z.string().min(1).describe("需要決策或確認的問題"),
        context: z.string().optional().describe("背景、權衡或差異摘要"),
        options: z.array(z.string()).optional().describe("可選方案清單"),
        wait_seconds: z.number().min(0).max(300).optional().describe("等待主控回覆的秒數（預設 60）"),
      },
    },
    async (args) => {
      const result = await core.codexAskOrchestrator({
        fromSessionId: args.from_session,
        role: args.role as SessionRole | undefined,
        question: args.question,
        context: args.context,
        options: args.options,
        waitSeconds: args.wait_seconds ?? 60,
        source: "reverse_mcp",
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "pull_orchestrator_reply",
    {
      title: "拉取 AGY / Gemini 主控回覆",
      description: "查詢先前 ask_orchestrator 的回覆結果，或讀取主控送回的最新指示。",
      inputSchema: {
        request_id: z.string().optional().describe("先前 ask_orchestrator 回傳的 request_id"),
        session_id: z.string().optional().describe("篩選特定 Codex 會話 ID"),
      },
    },
    async (args) => {
      const result = core.codexPullOrchestratorReply(args.request_id, args.session_id);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "list_bridge_sessions",
    {
      title: "列出 Bridge 協作會話",
      description: "查詢目前 Bridge 中開發／審查／測試會話的綁定與狀態，便於跨會話交接。",
      inputSchema: {},
    },
    async () => {
      const result = await core.codexListBridgeSessions();
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "list_agy_conversations",
    {
      title: "列出 AGY 對話清單與 ID",
      description: "列出本機 Antigravity (AGY / Gemini) 近期對話與其 ID，方便指定交接或讀取上下文。",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional(),
        search_term: z.string().optional(),
      },
    },
    async (args) => {
      const conversations = await core.listAgyConversations({
        limit: args.limit,
        searchTerm: args.search_term,
      });
      const result = { conversations };
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "list_claude_sessions",
    {
      title: "列出 Claude 會話清單與 ID",
      description: "列出本機 Claude Code / Claude Desktop 共享會話（claude:<uuid>）與已註冊 Claude 同儕。",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional(),
        search_term: z.string().optional(),
      },
    },
    async (args) => {
      const sessions = core.listClaudeSessions({
        limit: args.limit,
        searchTerm: args.search_term,
      });
      const result = { sessions };
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "get_session_context",
    {
      title: "讀取指定會話上下文",
      description:
        "依完整 ID、前綴（至少 6 碼）、codex:<id>、agy:<id>、claude:<id> 或角色（dev/review/test）讀取任意 Codex、AGY 或 Claude 會話的近期回合、修改檔案與交接摘要。",
      inputSchema: {
        session_ref: z.string().min(1).describe("來源會話 ID、前綴或角色"),
        turn_limit: z.number().int().min(1).max(20).optional().describe("擷取最近回合數（預設 6）"),
      },
    },
    async (args) => {
      const result = await core.getSessionContext(args.session_ref, args.turn_limit ?? 6);
      return {
        content: [{ type: "text", text: result.handoffSummaryText }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "handoff_session",
    {
      title: "指定會話 ID 交接／續接／審查",
      description:
        "從任意 Codex 或 AGY 來源會話 ID 提取上下文，交接至新／既有 Codex 會話或 AGY 對話，或直接續接／觸發獨立審查；支援指定本次 model 與 effort。",
      inputSchema: {
        source_session: z.string().min(1).describe("來源 Codex/AGY 會話 ID、前綴或角色"),
        action: ACTION_ENUM.describe("handoff（交接）/ resume（續接）/ review（獨立審查）"),
        target_platform: PLATFORM_ENUM.optional().describe("目標平台：codex（預設）或 agy"),
        target_session: z.string().optional().describe("目標既有 Codex 會話 ID 或前綴"),
        target_role: ROLE_ENUM.optional().describe("目標角色：dev / review / test"),
        instructions: z.string().optional().describe("補充任務或審查指令"),
        create_new: z.boolean().optional().describe("是否建立全新目標會話"),
        cwd: z.string().optional(),
        model: z.string().optional().describe("本次模型覆寫（支援如 6astra、6.2astra、6.2sol）"),
        effort: EFFORT_ENUM.optional().describe("本次推理強度覆寫"),
        sandbox: SANDBOX_ENUM.optional(),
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
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "archive_session",
    {
      title: "封存 Codex 會話",
      description: "安全釋放鎖定並封存指定的 Codex 會話（同時解除角色綁定）。",
      inputSchema: {
        session_id: z.string().optional().describe("Codex 會話 ID 或前綴"),
        role: ROLE_ENUM.optional().describe("或指定要封存的角色綁定會話"),
      },
    },
    async (args) => {
      const result = await core.archiveSession({
        sessionId: args.session_id,
        role: args.role as SessionRole | undefined,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "unarchive_session",
    {
      title: "取消封存 Codex 會話",
      description: "將先前封存的 Codex 會話取消封存，並可選擇重新綁定角色。",
      inputSchema: {
        session_id: z.string().min(1).describe("已封存的 Codex 會話 ID 或前綴"),
        bind_role: ROLE_ENUM.optional(),
      },
    },
    async (args) => {
      const result = await core.unarchiveSession({
        sessionId: args.session_id,
        bindRole: args.bind_role as SessionRole | undefined,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "send_peer_message",
    {
      title: "同來源／跨平台傳訊與自動喚醒派發",
      description:
        "向任意 Codex 會話（codex:<id> / dev / review / test / new:codex）、AGY 對話（agy:<id> / new:agy）、Claude 會話（claude:desktop / claude:<id> / new:claude）、工作流頻道（workflow:<wfId>）或全體廣播（broadcast）傳送訊息、進度同步或任務並自動喚醒。",
      inputSchema: {
        to: z.string().min(1),
        title: z.string().min(1),
        message: z.string().min(1),
        kind: PEER_KIND_ENUM.optional(),
        priority: PRIORITY_ENUM.optional(),
        from_session: z.string().optional(),
        from_label: z.string().optional(),
        workflow_id: z.string().optional(),
        task_id: z.string().optional(),
        files: z.array(z.string()).optional(),
        artifacts: z.array(z.string()).optional(),
        reply_to_id: z.string().optional(),
        requires_reply: z.boolean().optional(),
        deliver_live: z.boolean().optional(),
        cwd: z.string().optional(),
        model: z.string().optional(),
        effort: EFFORT_ENUM.optional(),
        sandbox: SANDBOX_ENUM.optional(),
        wait_seconds: z.number().min(0).max(300).optional(),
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
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "get_peer_messages",
    {
      title: "讀取／等待同儕訊息",
      description: "讀取或長輪詢指定會話或工作流的同儕訊息與進度同步。",
      inputSchema: {
        session_ref: z.string().optional(),
        workflow_id: z.string().optional(),
        unread_only: z.boolean().optional(),
        since_seq: z.number().int().min(0).optional(),
        ack_up_to_seq: z.number().int().min(0).optional(),
        wait_seconds: z.number().min(0).max(120).optional(),
        limit: z.number().int().min(1).max(200).optional(),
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
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "create_workflow",
    {
      title: "建立多 Agent 工作流",
      description: "建立包含階段、負責人與相依性（depends_on）的多 Agent 協作工作流。",
      inputSchema: {
        title: z.string().min(1),
        goal: z.string().min(1),
        template: WORKFLOW_TEMPLATE_ENUM.optional(),
        cwd: z.string().optional(),
        owner: z.string().optional(),
        participants: z.array(z.string()).optional(),
        tasks: z.array(WORKFLOW_TASK_INPUT_SCHEMA).optional(),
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
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "get_workflow",
    {
      title: "檢視工作流狀態",
      description: "列出所有進行中工作流，或檢視指定工作流的任務進度與近期同步訊息。",
      inputSchema: {
        workflow_id: z.string().optional(),
        include_archived: z.boolean().optional(),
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

  server.registerTool(
    "update_workflow_task",
    {
      title: "更新工作流任務進度",
      description: "回報任務狀態、進度、摘要與檔案，並自動廣播及通知新解鎖下游任務負責人。",
      inputSchema: {
        workflow_id: z.string().min(1),
        task_id: z.string().min(1),
        status: WORKFLOW_TASK_STATUS_ENUM.optional(),
        workflow_status: WORKFLOW_STATUS_ENUM.optional(),
        progress_pct: z.number().min(0).max(100).optional(),
        progress_note: z.string().optional(),
        result_summary: z.string().optional(),
        files: z.array(z.string()).optional(),
        artifacts: z.array(z.string()).optional(),
        assignee: z.string().optional(),
        role: ROLE_ENUM.optional(),
        model: z.string().optional(),
        effort: EFFORT_ENUM.optional(),
        updated_by: z.string().optional(),
        add_task: WORKFLOW_TASK_INPUT_SCHEMA.optional(),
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
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "dispatch_workflow_task",
    {
      title: "派發工作流任務",
      description: "派發已就緒的工作流任務至目標 Codex 會話／角色或 AGY 對話。",
      inputSchema: {
        workflow_id: z.string().min(1),
        task_id: z.string().min(1),
        target: z.string().optional(),
        instructions: z.string().optional(),
        model: z.string().optional(),
        effort: EFFORT_ENUM.optional(),
        sandbox: SANDBOX_ENUM.optional(),
        force: z.boolean().optional(),
        dispatched_by: z.string().optional(),
        wait_seconds: z.number().min(0).max(300).optional(),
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
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const limit = 2 * 1024 * 1024;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error("Request body exceeds 2 MiB limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function constantTimeBearerCheck(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length).trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

export class CodexReverseHttpServer {
  private readonly core: BridgeCore;
  private readonly host: string;
  private readonly preferredPort: number;
  public readonly token: string;
  private server: http.Server | null = null;
  public port: number | null = null;

  constructor(core: BridgeCore, options: CodexReverseHttpOptions = {}) {
    const requestedHost = (options.host ?? "127.0.0.1").trim().toLowerCase();
    if (!ALLOWED_LOOPBACK_HOSTS.has(requestedHost)) {
      throw new Error(
        `CodexReverseHttpServer only permits loopback hosts (127.0.0.1, ::1, localhost); received "${options.host}".`,
      );
    }
    this.core = core;
    this.host = requestedHost;
    this.preferredPort = options.port ?? 47835;
    this.token = options.token ?? crypto.randomBytes(24).toString("hex");
  }

  public get url(): string | null {
    return this.port !== null ? `http://${this.host}:${this.port}/mcp` : null;
  }

  public async start(): Promise<{ url: string; port: number; token: string }> {
    if (this.server && this.port !== null) {
      return { url: this.url!, port: this.port, token: this.token };
    }

    const createServer = () =>
      http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });

    const listenOnPort = (port: number): Promise<number> =>
      new Promise((resolve, reject) => {
        const srv = createServer();
        const onErr = (err: NodeJS.ErrnoException) => {
          srv.close();
          reject(err);
        };
        srv.once("error", onErr);
        srv.listen(port, this.host, () => {
          srv.off("error", onErr);
          this.server = srv;
          const addr = srv.address();
          const boundPort = typeof addr === "object" && addr ? addr.port : port;
          this.port = boundPort;
          resolve(boundPort);
        });
      });

    let boundPort: number;
    try {
      boundPort = await listenOnPort(this.preferredPort);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EADDRINUSE" && this.preferredPort !== 0) {
        boundPort = await listenOnPort(0);
      } else {
        throw err;
      }
    }

    return {
      url: `http://${this.host}:${boundPort}/mcp`,
      port: boundPort,
      token: this.token,
    };
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reqUrl = new URL(req.url || "/", `http://${this.host}:${this.port ?? 80}`);

    // Unauthenticated health probe returns minimal non-sensitive status.
    if (req.method === "GET" && reqUrl.pathname === "/healthz") {
      sendJson(res, 200, { ok: true, service: "hoshi-flow", version: flowVersion });
      return;
    }

    if (!constantTimeBearerCheck(req.headers.authorization, this.token)) {
      sendJson(res, 401, { error: "Unauthorized: valid Bearer token required" });
      return;
    }

    if (reqUrl.pathname === "/mcp") {
      if (req.method === "POST") {
        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            error: {
              code: -32700,
              message: err instanceof Error ? err.message : "Invalid JSON",
            },
            id: null,
          });
          return;
        }

        const mcpServer = new McpServer({
          name: "hoshi-flow-reverse",
          version: flowVersion,
        });
        registerCodexReverseTools(mcpServer, this.core);

        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });

        res.on("close", () => {
          void transport.close().catch(() => undefined);
          void mcpServer.close().catch(() => undefined);
        });

        try {
          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, body);
        } catch (err) {
          if (!res.headersSent) {
            sendJson(res, 500, {
              jsonrpc: "2.0",
              error: {
                code: -32603,
                message: err instanceof Error ? err.message : String(err),
              },
              id: null,
            });
          }
        }
        return;
      }

      if (req.method === "GET" || req.method === "DELETE") {
        res.writeHead(405, { Allow: "POST" });
        res.end();
        return;
      }
    }

    if (req.method === "POST" && reqUrl.pathname === "/rpc/tool") {
      try {
        const body = (await readJsonBody(req)) as {
          tool?: string;
          arguments?: Record<string, unknown>;
        };
        const tool = body?.tool ?? "";
        const args = body?.arguments ?? {};
        let result: unknown;
        switch (tool) {
          case "notify_orchestrator":
            result = await this.core.codexNotifyOrchestrator({
              fromSessionId: typeof args.from_session === "string" ? args.from_session : undefined,
              role: args.role as SessionRole | undefined,
              kind: (args.kind as BridgeMessageKind | undefined) ?? "progress",
              title: String(args.title ?? "Codex 回報"),
              message: String(args.message ?? ""),
              files: Array.isArray(args.files) ? args.files.map(String) : undefined,
              suggestedNextAction:
                typeof args.suggested_next_action === "string"
                  ? args.suggested_next_action
                  : undefined,
              triggerAgyConversation: Boolean(args.trigger_agy_conversation),
              source: "reverse_mcp",
            });
            break;
          case "ask_orchestrator":
            result = await this.core.codexAskOrchestrator({
              fromSessionId: typeof args.from_session === "string" ? args.from_session : undefined,
              role: args.role as SessionRole | undefined,
              question: String(args.question ?? ""),
              context: typeof args.context === "string" ? args.context : undefined,
              options: Array.isArray(args.options) ? args.options.map(String) : undefined,
              waitSeconds: typeof args.wait_seconds === "number" ? args.wait_seconds : 60,
              source: "reverse_mcp",
            });
            break;
          case "pull_orchestrator_reply":
            result = this.core.codexPullOrchestratorReply(
              typeof args.request_id === "string" ? args.request_id : undefined,
              typeof args.session_id === "string" ? args.session_id : undefined,
            );
            break;
          case "list_bridge_sessions":
            result = await this.core.codexListBridgeSessions();
            break;
          case "list_agy_conversations":
            result = {
              conversations: await this.core.listAgyConversations({
                limit: typeof args.limit === "number" ? args.limit : 15,
                searchTerm: typeof args.search_term === "string" ? args.search_term : undefined,
              }),
            };
            break;
          case "list_claude_sessions":
            result = {
              sessions: this.core.listClaudeSessions({
                limit: typeof args.limit === "number" ? args.limit : 20,
                searchTerm: typeof args.search_term === "string" ? args.search_term : undefined,
              }),
            };
            break;
          case "get_session_context":
            result = await this.core.getSessionContext(
              String(args.session_ref ?? ""),
              typeof args.turn_limit === "number" ? args.turn_limit : 6,
            );
            break;
          case "handoff_session":
            result = await this.core.handoffSession({
              sourceSession: String(args.source_session ?? ""),
              action: (args.action as HandoffAction) ?? "handoff",
              targetPlatform: args.target_platform as SessionPlatform | undefined,
              targetSession: typeof args.target_session === "string" ? args.target_session : undefined,
              targetRole: args.target_role as SessionRole | undefined,
              instructions: typeof args.instructions === "string" ? args.instructions : undefined,
              createNew: typeof args.create_new === "boolean" ? args.create_new : undefined,
              cwd: typeof args.cwd === "string" ? args.cwd : undefined,
              model: typeof args.model === "string" ? args.model : undefined,
              effort: args.effort as ReasoningEffort | undefined,
              sandbox: args.sandbox as SandboxMode | undefined,
            });
            break;
          case "archive_session":
            result = await this.core.archiveSession({
              sessionId: typeof args.session_id === "string" ? args.session_id : undefined,
              role: args.role as SessionRole | undefined,
            });
            break;
          case "unarchive_session":
            result = await this.core.unarchiveSession({
              sessionId: String(args.session_id ?? ""),
              bindRole: args.bind_role as SessionRole | undefined,
            });
            break;
          case "send_peer_message":
            result = await this.core.sendPeerMessage({
              fromSession: typeof args.from_session === "string" ? args.from_session : undefined,
              fromLabel: typeof args.from_label === "string" ? args.from_label : undefined,
              to: String(args.to ?? ""),
              title: String(args.title ?? ""),
              message: String(args.message ?? ""),
              kind: args.kind as PeerMessageKind | undefined,
              priority: args.priority as "normal" | "high" | undefined,
              workflowId: typeof args.workflow_id === "string" ? args.workflow_id : undefined,
              taskId: typeof args.task_id === "string" ? args.task_id : undefined,
              files: Array.isArray(args.files) ? args.files.map(String) : undefined,
              artifacts: Array.isArray(args.artifacts) ? args.artifacts.map(String) : undefined,
              replyToId: typeof args.reply_to_id === "string" ? args.reply_to_id : undefined,
              requiresReply: typeof args.requires_reply === "boolean" ? args.requires_reply : undefined,
              deliverLive: typeof args.deliver_live === "boolean" ? args.deliver_live : undefined,
              cwd: typeof args.cwd === "string" ? args.cwd : undefined,
              model: typeof args.model === "string" ? args.model : undefined,
              effort: args.effort as ReasoningEffort | undefined,
              sandbox: args.sandbox as SandboxMode | undefined,
              waitSeconds: typeof args.wait_seconds === "number" ? args.wait_seconds : undefined,
            });
            break;
          case "get_peer_messages":
            result = await this.core.getPeerMessages({
              sessionRef: typeof args.session_ref === "string" ? args.session_ref : undefined,
              workflowId: typeof args.workflow_id === "string" ? args.workflow_id : undefined,
              unreadOnly: typeof args.unread_only === "boolean" ? args.unread_only : undefined,
              sinceSeq: typeof args.since_seq === "number" ? args.since_seq : undefined,
              ackUpToSeq: typeof args.ack_up_to_seq === "number" ? args.ack_up_to_seq : undefined,
              waitSeconds: typeof args.wait_seconds === "number" ? args.wait_seconds : undefined,
              limit: typeof args.limit === "number" ? args.limit : undefined,
            });
            break;
          case "create_workflow":
            result = await this.core.createWorkflow({
              title: String(args.title ?? ""),
              goal: String(args.goal ?? ""),
              template: args.template as WorkflowTemplate | undefined,
              cwd: typeof args.cwd === "string" ? args.cwd : undefined,
              owner: typeof args.owner === "string" ? args.owner : undefined,
              participants: Array.isArray(args.participants)
                ? args.participants.map(String)
                : undefined,
              tasks: Array.isArray(args.tasks)
                ? (args.tasks as Array<Record<string, unknown>>).map((t) => ({
                    taskId: typeof t.task_id === "string" ? t.task_id : undefined,
                    title: String(t.title ?? ""),
                    description: typeof t.description === "string" ? t.description : undefined,
                    stage: typeof t.stage === "string" ? t.stage : undefined,
                    assignee: typeof t.assignee === "string" ? t.assignee : undefined,
                    assigneePlatform: t.assignee_platform as SessionPlatform | undefined,
                    role: t.role as SessionRole | undefined,
                    model: typeof t.model === "string" ? t.model : undefined,
                    effort: t.effort as ReasoningEffort | undefined,
                    dependsOn: Array.isArray(t.depends_on) ? t.depends_on.map(String) : undefined,
                  }))
                : undefined,
            });
            break;
          case "get_workflow":
            result = this.core.getWorkflow({
              workflowId: typeof args.workflow_id === "string" ? args.workflow_id : undefined,
              includeArchived:
                typeof args.include_archived === "boolean" ? args.include_archived : false,
            });
            break;
          case "update_workflow_task":
            result = await this.core.updateWorkflowTask({
              workflowId: String(args.workflow_id ?? ""),
              taskId: args.task_id === "_workflow" ? "" : String(args.task_id ?? ""),
              status: args.status as WorkflowTaskStatus | undefined,
              workflowStatus: args.workflow_status as WorkflowStatus | undefined,
              progressPct: typeof args.progress_pct === "number" ? args.progress_pct : undefined,
              progressNote: typeof args.progress_note === "string" ? args.progress_note : undefined,
              resultSummary: typeof args.result_summary === "string" ? args.result_summary : undefined,
              files: Array.isArray(args.files) ? args.files.map(String) : undefined,
              artifacts: Array.isArray(args.artifacts) ? args.artifacts.map(String) : undefined,
              assignee: typeof args.assignee === "string" ? args.assignee : undefined,
              role: args.role as SessionRole | undefined,
              model: typeof args.model === "string" ? args.model : undefined,
              effort: args.effort as ReasoningEffort | undefined,
              updatedBy: typeof args.updated_by === "string" ? args.updated_by : undefined,
            });
            break;
          case "dispatch_workflow_task":
            result = await this.core.dispatchWorkflowTask({
              workflowId: String(args.workflow_id ?? ""),
              taskId: String(args.task_id ?? ""),
              target: typeof args.target === "string" ? args.target : undefined,
              instructions: typeof args.instructions === "string" ? args.instructions : undefined,
              model: typeof args.model === "string" ? args.model : undefined,
              effort: args.effort as ReasoningEffort | undefined,
              sandbox: args.sandbox as SandboxMode | undefined,
              force: typeof args.force === "boolean" ? args.force : false,
              dispatchedBy: typeof args.dispatched_by === "string" ? args.dispatched_by : undefined,
              waitSeconds: typeof args.wait_seconds === "number" ? args.wait_seconds : undefined,
            });
            break;
          case "list_sessions":
            result = await this.core.listSessions({
              role: (args.role as SessionRole | "all" | undefined) ?? "all",
              cwd: typeof args.cwd === "string" ? args.cwd : undefined,
              includeArchived: Boolean(args.includeArchived),
              includeSubAgents: Boolean(args.includeSubAgents),
              limit: typeof args.limit === "number" ? args.limit : undefined,
              searchTerm: typeof args.searchTerm === "string" ? args.searchTerm : undefined,
            });
            break;
          case "send_message":
            result = await this.core.sendMessage({
              message: String(args.message ?? ""),
              sessionId: typeof args.session_id === "string" ? args.session_id : undefined,
              role: args.role as SessionRole | undefined,
              mode: args.mode as SendMode | undefined,
              cwd: typeof args.cwd === "string" ? args.cwd : undefined,
              model: typeof args.model === "string" ? args.model : undefined,
              effort: args.effort as ReasoningEffort | undefined,
              sandbox: args.sandbox as SandboxMode | undefined,
              approvalPolicy: args.approval_policy as ApprovalPolicy | undefined,
              approvalsReviewer: args.approvals_reviewer as ApprovalsReviewer | undefined,
              name: typeof args.name === "string" ? args.name : undefined,
              handoffFrom: typeof args.handoff_from === "string" ? args.handoff_from : undefined,
              ephemeral: Boolean(args.ephemeral),
              reviewTarget: args.review_target as ReviewTargetInput | undefined,
              waitSeconds: typeof args.wait_seconds === "number" ? args.wait_seconds : undefined,
            });
            break;
          case "get_reply":
            result = await this.core.getReply({
              sessionId: typeof args.session_id === "string" ? args.session_id : undefined,
              role: args.role as SessionRole | undefined,
              turnId: typeof args.turn_id === "string" ? args.turn_id : undefined,
              waitSeconds: typeof args.wait_seconds === "number" ? args.wait_seconds : undefined,
              includeEvents: Boolean(args.include_events),
              sinceSeq: typeof args.since_seq === "number" ? args.since_seq : undefined,
            });
            break;
          case "configure_model_defaults":
            result = await this.core.configureModelDefaults({
              model: typeof args.model === "string" ? args.model : undefined,
              defaultEffort: args.default_effort as ReasoningEffort | null | undefined,
              role: args.role as SessionRole | undefined,
              roleModel: args.role_model as string | null | undefined,
              roleEffort: args.role_effort as ReasoningEffort | null | undefined,
              roleSandbox: args.role_sandbox as SandboxMode | null | undefined,
            });
            break;
          case "respond_codex_request":
            result = this.core.respondCodexRequest({
              requestId: String(args.request_id ?? ""),
              decision: args.decision as "accept" | "acceptForSession" | "decline" | "cancel" | undefined,
              answers: args.answers as Record<string, string | string[]> | undefined,
              reply: typeof args.reply === "string" ? args.reply : undefined,
              success: typeof args.success === "boolean" ? args.success : undefined,
            });
            break;
          case "interrupt_session":
            result = await this.core.interruptSession({
              sessionId: typeof args.session_id === "string" ? args.session_id : undefined,
              role: args.role as SessionRole | undefined,
              turnId: typeof args.turn_id === "string" ? args.turn_id : undefined,
            });
            break;
          case "bind_role_session":
            result = this.core.bindRoleSession(
              args.role as SessionRole,
              typeof args.session_id === "string" ? args.session_id : null,
            );
            break;
          case "get_bridge_inbox":
            result = this.core.getBridgeInbox({
              sinceSeq: typeof args.since_seq === "number" ? args.since_seq : undefined,
              unreadOnly: Boolean(args.unread_only),
              sessionId: typeof args.session_id === "string" ? args.session_id : undefined,
              role: args.role as SessionRole | undefined,
              limit: typeof args.limit === "number" ? args.limit : undefined,
              ackUpToSeq: typeof args.ack_up_to_seq === "number" ? args.ack_up_to_seq : undefined,
            });
            break;
          case "app_get_dashboard_state":
            result = await this.core.getDashboardState({
              includeArchived: Boolean(args.includeArchived),
              role: (args.role as SessionRole | "all" | undefined) ?? "all",
            });
            break;
          case "app_get_session_transcript":
            result = await this.core.getSessionTranscript(
              String(args.session_id ?? ""),
              typeof args.limit === "number" ? args.limit : 6,
            );
            break;
          case "app_set_ui_preferences":
            result = {
              locale:
                args.locale !== undefined
                  ? (this.core.setUiLocale(args.locale as UiLocale | null) ?? null)
                  : ((await this.core.getDashboardState({ includeArchived: false, role: "all" }))
                      .uiLocale ?? null),
            };
            break;
          default:
            sendJson(res, 404, { error: `Unknown reverse tool: ${tool}` });
            return;
        }
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        if (err instanceof CodexAuthChangedError) {
          // The bridge is reachable. A transport failure would make reverse
          // clients silently retry via offline wake or queue the same input.
          sendJson(res, 200, {
            ok: true,
            result: { ok: false, code: "codex_login_changed", error: err.message, retryable: true },
          });
          return;
        }
        sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  }

  public async close(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.port = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }
}
