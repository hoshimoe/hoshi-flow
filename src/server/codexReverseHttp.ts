import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { BridgeCore } from "./bridgeCore.js";
import type {
  BridgeMessageKind,
  HandoffAction,
  ReasoningEffort,
  SandboxMode,
  SessionPlatform,
  SessionRole,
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
const PLATFORM_ENUM = z.enum(["codex", "agy"]);
const EFFORT_ENUM = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const SANDBOX_ENUM = z.enum(["read-only", "workspace-write", "danger-full-access"]);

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
    "get_session_context",
    {
      title: "讀取指定會話上下文",
      description:
        "依完整 ID、前綴（至少 6 碼）、codex:<id>、agy:<id> 或角色（dev/review/test）讀取任意 Codex 或 AGY 會話的近期回合、修改檔案與交接摘要。",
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
      sendJson(res, 200, { ok: true, service: "codex-agy-bridge" });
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
          name: "agy-bridge-reverse",
          version: "0.2.0",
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
          default:
            sendJson(res, 404, { error: `Unknown reverse tool: ${tool}` });
            return;
        }
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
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
