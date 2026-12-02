import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  listAgyConversations,
  readAgyConversationTranscript,
  resolveAgyConversationId,
} from "../shared/agyConversations.js";
import { StateStore, resolveSharedDataDir } from "../shared/stateStore.js";
import type { BridgeMessageKind, PendingRequest, SessionRole } from "../shared/types.js";

const ROLE_ENUM = z.enum(["dev", "review", "test"]);
const KIND_ENUM = z.enum(["progress", "finding", "blocker", "handoff", "completed"]);
const ACTION_ENUM = z.enum(["handoff", "resume", "review"]);
const PLATFORM_ENUM = z.enum(["codex", "agy"]);
const EFFORT_ENUM = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const SANDBOX_ENUM = z.enum(["read-only", "workspace-write", "danger-full-access"]);

async function forwardToLiveBridge(
  store: StateStore,
  tool: string,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ forwarded: true; result: Record<string, unknown> } | { forwarded: false; reason: string }> {
  const runtime = store.readRuntimeInfo();
  if (!runtime?.url || !runtime.token) {
    return { forwarded: false, reason: "AGY bridge runtime.json not present" };
  }

  const rpcUrl = runtime.url.replace(/\/mcp\/?$/, "/rpc/tool");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();

  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${runtime.token}`,
      },
      body: JSON.stringify({ tool, arguments: args }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      return { forwarded: false, reason: `HTTP ${response.status} ${errText.slice(0, 160)}` };
    }
    const payload = (await response.json()) as { ok?: boolean; result?: Record<string, unknown>; error?: string };
    if (!payload.ok || !payload.result) {
      return { forwarded: false, reason: payload.error ?? "Invalid bridge response" };
    }
    return { forwarded: true, result: payload.result };
  } catch (err) {
    return {
      forwarded: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createCodexReverseStdioServer(dataDir?: string): McpServer {
  const store = new StateStore(dataDir ?? resolveSharedDataDir());
  const server = new McpServer({
    name: "hoshi-flow-reverse",
    version: "0.2.0",
  });

  server.registerTool(
    "notify_orchestrator",
    {
      title: "回報給 AGY / Gemini 主控",
      description:
        "向 AGY / Gemini 主控（Orchestrator）與 Bridge 面板傳送進度、審查發現、阻塞原因或交接摘要。若 AGY 暫未開啟會自動寫入共用離線佇列。",
      inputSchema: {
        from_session: z.string().optional().describe("目前 Codex 會話 ID（若有）"),
        role: ROLE_ENUM.optional().describe("會話角色：dev / review / test"),
        kind: KIND_ENUM.optional().describe("訊息類型：progress / finding / blocker / handoff / completed"),
        title: z.string().min(1).describe("簡短標題"),
        message: z.string().min(1).describe("詳細回報內容"),
        files: z.array(z.string()).optional().describe("相關檔案路徑清單"),
        suggested_next_action: z.string().optional().describe("建議主控或下一個會話執行的動作"),
        trigger_agy_conversation: z.boolean().optional().describe("若 AGY 連線中，是否同時開新 AGY 對話喚醒 Gemini"),
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "notify_orchestrator", args, 8_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }

      const msg = store.appendMessage({
        direction: "codex_to_agy",
        source: "reverse_mcp",
        fromSessionId: args.from_session,
        role: args.role as SessionRole | undefined,
        kind: (args.kind as BridgeMessageKind | undefined) ?? "progress",
        title: args.title,
        message: args.message,
        files: args.files,
        suggestedNextAction: args.suggested_next_action,
      });
      const fallbackResult = {
        ok: true,
        mode: "offline_queued",
        messageId: msg.id,
        seq: msg.seq,
        note: `AGY bridge currently offline (${live.reason}); message persisted to shared inbox.`,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(fallbackResult, null, 2) }],
        structuredContent: fallbackResult,
      };
    },
  );

  server.registerTool(
    "ask_orchestrator",
    {
      title: "向 AGY / Gemini 主控提問",
      description:
        "向 AGY / Gemini 主控發送決策或審批問題並等待回覆；若 AGY 暫離線則將問題寫入共用佇列並回傳 request_id。",
      inputSchema: {
        from_session: z.string().optional().describe("目前 Codex 會話 ID（若有）"),
        role: ROLE_ENUM.optional().describe("會話角色：dev / review / test"),
        question: z.string().min(1).describe("需要決策或確認的問題"),
        context: z.string().optional().describe("相關背景或權衡說明"),
        options: z.array(z.string()).optional().describe("可選方案清單"),
        wait_seconds: z.number().min(0).max(300).optional().describe("等待秒數（預設 60）"),
      },
    },
    async (args) => {
      const waitSeconds = args.wait_seconds ?? 60;
      const live = await forwardToLiveBridge(
        store,
        "ask_orchestrator",
        { ...args, wait_seconds: waitSeconds },
        Math.max(10_000, (waitSeconds + 15) * 1000),
      );
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }

      const requestId = `req_${crypto.randomUUID()}`;
      const pending: PendingRequest = {
        requestId,
        sessionId: args.from_session,
        role: args.role as SessionRole | undefined,
        kind: "orchestrator_question",
        source: "reverse_mcp",
        summary: args.question.slice(0, 220),
        payload: {
          question: args.question,
          context: args.context ?? null,
          options: args.options ?? null,
        },
        createdAt: new Date().toISOString(),
        status: "pending",
      };
      store.savePendingQuestion(pending);
      store.appendMessage({
        direction: "codex_to_agy",
        source: "reverse_mcp",
        fromSessionId: args.from_session,
        role: args.role as SessionRole | undefined,
        kind: "question",
        title: args.question.slice(0, 100),
        message: args.context ? `${args.question}\n背景：${args.context}` : args.question,
        requestId,
      });

      const fallbackResult = {
        answered: false,
        mode: "offline_queued",
        requestId,
        hint: `AGY bridge currently offline (${live.reason}); question queued. Call pull_orchestrator_reply(request_id) later.`,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(fallbackResult, null, 2) }],
        structuredContent: fallbackResult,
      };
    },
  );

  server.registerTool(
    "pull_orchestrator_reply",
    {
      title: "拉取 AGY / Gemini 主控回覆",
      description: "查詢指定 request_id 的主控回覆或讀取最新主控指示。",
      inputSchema: {
        request_id: z.string().optional().describe("ask_orchestrator 回傳的 request_id"),
        session_id: z.string().optional().describe("篩選特定 Codex 會話 ID"),
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "pull_orchestrator_reply", args, 8_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }

      if (args.request_id) {
        const stored = store.getPendingQuestion(args.request_id);
        const result = stored
          ? {
              mode: "offline_store",
              found: true,
              requestId: stored.requestId,
              status: stored.status,
              answered: stored.status === "resolved",
              reply:
                stored.resolution && typeof stored.resolution.reply === "string"
                  ? stored.resolution.reply
                  : undefined,
              resolution: stored.resolution,
            }
          : { mode: "offline_store", found: false, requestId: args.request_id };
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
        };
      }

      const { messages } = store.listMessages({ sessionId: args.session_id, limit: 20 });
      const result = {
        mode: "offline_store",
        replies: messages.filter((m) => m.direction === "agy_to_codex"),
        pendingQuestions: store.listPendingQuestions(false).slice(-10),
      };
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
      description: "查詢目前 Bridge 中開發／審查／測試會話的綁定與狀態。",
      inputSchema: {},
    },
    async () => {
      const live = await forwardToLiveBridge(store, "list_bridge_sessions", {}, 8_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }

      const state = store.readState();
      const result = {
        mode: "offline_store",
        roleBindings: state.roleBindings,
        sessions: Object.entries(state.sessionRoles).map(([sessionId, meta]) => ({
          sessionId,
          shortId: sessionId.slice(0, 8),
          role: meta.role,
          name: meta.customName ?? null,
          updatedAt: meta.updatedAt,
        })),
      };
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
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
      const live = await forwardToLiveBridge(store, "list_agy_conversations", args, 8_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }
      const conversations = await listAgyConversations({
        limit: args.limit ?? 15,
        searchTerm: args.search_term,
      });
      const result = { mode: "local_disk", conversations };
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
        "依完整 ID、前綴（至少 6 碼）、codex:<id>、agy:<id> 或角色（dev/review/test）讀取任意 Codex 或 AGY 會話的交接摘要與近期回合。",
      inputSchema: {
        session_ref: z.string().min(1).describe("來源會話 ID、前綴或角色"),
        turn_limit: z.number().int().min(1).max(20).optional().describe("擷取最近回合數（預設 6）"),
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "get_session_context", args, 15_000);
      if (live.forwarded) {
        const text =
          typeof live.result.handoffSummaryText === "string"
            ? live.result.handoffSummaryText
            : JSON.stringify(live.result, null, 2);
        return {
          content: [{ type: "text", text }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }

      // Offline fallback: read AGY conversation directly from ~/.gemini/antigravity/brain/<id>.
      const agyId = resolveAgyConversationId(args.session_ref);
      if (agyId) {
        const packet = await readAgyConversationTranscript(agyId, args.turn_limit ?? 6);
        return {
          content: [{ type: "text", text: packet.handoffSummaryText }],
          structuredContent: { ...packet, mode: "local_disk" } as unknown as Record<string, unknown>,
        };
      }

      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `AGY Bridge 目前離線（${live.reason}），且本機 AGY 對話找不到 "${args.session_ref}"。請開啟 Antigravity 後重試 Codex 會話查詢。`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "handoff_session",
    {
      title: "指定會話 ID 交接／續接／審查",
      description:
        "依指定來源會話 ID（Codex 或 AGY）進行跨會話交接、續接或獨立審查；支援覆寫本次 model 與 effort（如 6astra + xhigh）。",
      inputSchema: {
        source_session: z.string().min(1).describe("來源 Codex/AGY 會話 ID、前綴或角色"),
        action: ACTION_ENUM.describe("handoff / resume / review"),
        target_platform: PLATFORM_ENUM.optional().describe("目標平台：codex（預設）或 agy"),
        target_session: z.string().optional().describe("目標既有 Codex 會話 ID 或前綴"),
        target_role: ROLE_ENUM.optional().describe("目標角色：dev / review / test"),
        instructions: z.string().optional(),
        create_new: z.boolean().optional(),
        cwd: z.string().optional(),
        model: z.string().optional(),
        effort: EFFORT_ENUM.optional(),
        sandbox: SANDBOX_ENUM.optional(),
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "handoff_session", args, 30_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `AGY Bridge 目前離線（${live.reason}），無法即時派發跨會話交接。請確認 Antigravity 的 Codex Bridge 正在執行。`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "archive_session",
    {
      title: "封存 Codex 會話",
      description: "釋放鎖定並封存指定的 Codex 會話。",
      inputSchema: {
        session_id: z.string().optional(),
        role: ROLE_ENUM.optional(),
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "archive_session", args, 15_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }
      return {
        isError: true,
        content: [{ type: "text", text: `AGY Bridge 目前離線（${live.reason}），無法透過橋接封存。` }],
      };
    },
  );

  server.registerTool(
    "unarchive_session",
    {
      title: "取消封存 Codex 會話",
      description: "將已封存的 Codex 會話取消封存。",
      inputSchema: {
        session_id: z.string().min(1),
        bind_role: ROLE_ENUM.optional(),
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "unarchive_session", args, 15_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }
      return {
        isError: true,
        content: [{ type: "text", text: `AGY Bridge 目前離線（${live.reason}），無法透過橋接取消封存。` }],
      };
    },
  );

  return server;
}

export async function runCodexReverseStdioServer(): Promise<void> {
  const server = createCodexReverseStdioServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
