import { version as flowVersion } from "../../package.json";
import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  ClaudeSessionManager,
  tryDeliverOfflineClaudePeerMessage,
  type ClaudeAutoReplyPayload,
} from "../claude/claudeSessionManager.js";
import { OfflineCodexWakeHelper } from "../codex/offlineCodexWake.js";
import {
  listAgyConversations,
  readAgyConversationTranscript,
  resolveAgyConversationId,
  triggerAgyConversation,
  tryDeliverOfflineAgyPeerMessage,
} from "../shared/agyConversations.js";
import {
  listClaudeSessions,
  readClaudeSessionTranscript,
  resolveClaudeSessionId,
} from "../shared/claudeSessions.js";
import { StateStore, resolveSharedDataDir } from "../shared/stateStore.js";
import type {
  BridgeMessageKind,
  PeerMessageKind,
  PendingRequest,
  ReasoningEffort,
  SandboxMode,
  SessionPlatform,
  SessionRole,
  WorkflowRun,
  WorkflowStatus,
  WorkflowTask,
  WorkflowTaskStatus,
} from "../shared/types.js";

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

export function createCodexReverseStdioServer(
  dataDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): McpServer {
  const store = new StateStore(dataDir ?? resolveSharedDataDir(env));
  const offlineCodex = new OfflineCodexWakeHelper(store, env);
  let claudeManager!: ClaudeSessionManager;

  const deliverOfflineUnified = async (input: {
    from: string;
    fromLabel?: string;
    to: string;
    title: string;
    message: string;
    kind: PeerMessageKind;
    priority: "normal" | "high";
    workflowId?: string;
    taskId?: string;
    files?: string[];
    artifacts?: string[];
    replyToId?: string;
    requiresReply?: boolean;
    deliverLive?: boolean;
    cwd?: string;
    model?: string;
    effort?: ReasoningEffort;
    sandbox?: SandboxMode;
    waitSeconds?: number;
  }): Promise<Record<string, unknown>> => {
    const trimmedTo = input.to.trim();
    const offlineAgy = await tryDeliverOfflineAgyPeerMessage(
      store,
      {
        from: input.from,
        fromLabel: input.fromLabel,
        to: trimmedTo,
        kind: input.kind,
        priority: input.priority,
        title: input.title,
        message: input.message,
        workflowId: input.workflowId,
        taskId: input.taskId,
        files: input.files,
        artifacts: input.artifacts,
        replyToId: input.replyToId,
        requiresReply: input.requiresReply,
        deliverLive: input.deliverLive,
        cwd: input.cwd,
        model: input.model,
        fallbackMode: "offline_queued",
      },
      env,
    );
    if (offlineAgy) {
      return offlineAgy as unknown as Record<string, unknown>;
    }

    const isClaudeTarget =
      /^claude(:|$)/i.test(trimmedTo) ||
      /^new:claude$/i.test(trimmedTo) ||
      Boolean(resolveClaudeSessionId(trimmedTo, env));
    if (isClaudeTarget) {
      const resolvedId = /^new:claude$/i.test(trimmedTo)
        ? undefined
        : resolveClaudeSessionId(trimmedTo, env);
      const claudeTo = resolvedId ? `claude:${resolvedId}` : trimmedTo;
      const offlineClaude = await tryDeliverOfflineClaudePeerMessage(
        store,
        {
          ...input,
          to: claudeTo,
          fallbackMode: "offline_queued",
        },
        { env, manager: claudeManager },
      );
      return offlineClaude as unknown as Record<string, unknown>;
    }

    const offlineCodexRes = await offlineCodex.tryDeliver({
      ...input,
      to: trimmedTo,
      fallbackMode: "offline_queued",
    });
    if (offlineCodexRes) {
      return offlineCodexRes as unknown as Record<string, unknown>;
    }

    const msg = store.appendPeerMessage({
      from: input.from,
      fromLabel: input.fromLabel,
      to: trimmedTo,
      kind: input.kind,
      priority: input.priority,
      title: input.title,
      message: input.message,
      workflowId: input.workflowId,
      taskId: input.taskId,
      files: input.files,
      artifacts: input.artifacts,
      replyToId: input.replyToId,
      requiresReply: input.requiresReply,
      noAutoWake: input.deliverLive === false,
      deliveryStatus: "queued",
    });
    return {
      ok: true,
      mode: "offline_queued",
      message: msg,
      delivery: "queued",
      targetPeer: msg.to,
    };
  };

  claudeManager = new ClaudeSessionManager(store, {
    env,
    onAutoReply: async (payload: ClaudeAutoReplyPayload) => {
      await deliverOfflineUnified({
        from: payload.fromSession,
        fromLabel: payload.fromLabel,
        to: payload.to,
        title: payload.title,
        message: payload.message,
        kind: payload.kind,
        priority: payload.priority,
        workflowId: payload.workflowId,
        taskId: payload.taskId,
        replyToId: payload.replyToId,
        requiresReply: false,
        deliverLive: true,
      });
    },
  });

  const server = new McpServer({
    name: "hoshi-flow-reverse",
    version: flowVersion,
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
      let agyConversation: Record<string, unknown> | undefined;
      if (args.trigger_agy_conversation) {
        agyConversation = (await triggerAgyConversation(
          {
            title: `[Codex ${args.role ?? "回報"}] ${args.title}`,
            promptText: [
              `收到來自 Codex 的主動回報（${msg.kind}）：`,
              `標題：${args.title}`,
              args.from_session ? `Codex 會話 ID：${args.from_session}` : "",
              args.files?.length ? `相關檔案：${args.files.join(", ")}` : "",
              "",
              args.message,
              args.suggested_next_action ? `\n建議下一步：${args.suggested_next_action}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
            tags: ["hoshi-flow", args.role ?? "general"],
          },
          env,
          store,
        )) as unknown as Record<string, unknown>;
      }
      const fallbackResult = {
        ok: true,
        mode: agyConversation?.created ? "direct_agy_ls" : "offline_queued",
        messageId: msg.id,
        seq: msg.seq,
        ...(agyConversation ? { agyConversation } : {}),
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
        env,
        store,
      });
      const result = { mode: "local_disk", conversations };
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
      const live = await forwardToLiveBridge(store, "list_claude_sessions", args, 8_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }
      const sessions = listClaudeSessions({
        limit: args.limit ?? 20,
        searchTerm: args.search_term,
        env,
        store,
      });
      const result = { mode: "local_disk", sessions };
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

      // Offline fallback: read AGY or Claude session transcript directly from disk.
      const agyId = resolveAgyConversationId(args.session_ref, env);
      if (agyId) {
        const packet = await readAgyConversationTranscript(agyId, args.turn_limit ?? 6, env, store);
        return {
          content: [{ type: "text", text: packet.handoffSummaryText }],
          structuredContent: { ...packet, mode: "local_disk" } as unknown as Record<string, unknown>,
        };
      }
      const claudeCandidateId =
        resolveClaudeSessionId(args.session_ref, env) ??
        store.getClaudeAliasBinding(
          args.session_ref.trim().toLowerCase() === "claude"
            ? "claude:desktop"
            : args.session_ref.trim(),
        )?.sessionId;
      if (claudeCandidateId) {
        const packet = readClaudeSessionTranscript(
          claudeCandidateId,
          args.turn_limit ?? 6,
          env,
          store,
        );
        if (packet) {
          return {
            content: [{ type: "text", text: packet.handoffSummaryText }],
            structuredContent: { ...packet, mode: "local_disk" } as unknown as Record<string, unknown>,
          };
        }
      }

      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `AGY Bridge 目前離線（${live.reason}），且本機 AGY 或 Claude 會話找不到 "${args.session_ref}"。請開啟 Antigravity 後重試 Codex 會話查詢。`,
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
        content: [{ type: "text", text: `Hoshi Flow 目前離線（${live.reason}），無法透過橋接取消封存。` }],
      };
    },
  );

  server.registerTool(
    "send_peer_message",
    {
      title: "同來源／跨平台傳訊與自動喚醒派發",
      description:
        "向任意 Codex 會話（codex:<id> / dev / review / test / new:codex）、AGY 對話（agy:<id> / new:agy）、Claude 會話（claude:desktop / claude:<id> / new:claude）、工作流（workflow:<wfId>）或全體廣播（broadcast）傳送訊息、進度同步或任務並自動喚醒；若主橋接離線仍會直接喚醒 AGY、Claude 或本機 Codex。",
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
      const live = await forwardToLiveBridge(
        store,
        "send_peer_message",
        args,
        Math.max(15_000, ((args.wait_seconds ?? 0) + 15) * 1000),
      );
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }
      const offlineRes = await deliverOfflineUnified({
        from: args.from_session?.trim() || "codex:unknown",
        fromLabel: args.from_label,
        to: args.to.trim(),
        kind: (args.kind as PeerMessageKind | undefined) ?? "message",
        priority:
          args.priority ?? (args.kind === "blocker" || args.kind === "task" ? "high" : "normal"),
        title: args.title,
        message: args.message,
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
        content: [{ type: "text", text: JSON.stringify(offlineRes, null, 2) }],
        structuredContent: offlineRes,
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
      const waitSec = args.wait_seconds ?? 0;
      const live = await forwardToLiveBridge(
        store,
        "get_peer_messages",
        args,
        Math.max(10_000, (waitSec + 15) * 1000),
      );
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }
      const targetPeer = args.session_ref?.trim() || "all";
      let ackedCount = 0;
      if (typeof args.ack_up_to_seq === "number") {
        ackedCount = store.markPeerMessagesRead(
          args.ack_up_to_seq,
          targetPeer === "all" ? undefined : targetPeer,
        );
      }
      const listed = store.listPeerMessages({
        targetPeer,
        workflowId: args.workflow_id,
        unreadOnly: args.unread_only,
        sinceSeq: args.since_seq,
        limit: args.limit ?? 30,
      });
      const fallback = {
        mode: "offline_store",
        targetPeer,
        messages: listed.messages,
        lastSeq: listed.lastSeq,
        ackedCount,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(fallback, null, 2) }],
        structuredContent: fallback,
      };
    },
  );

  server.registerTool(
    "create_workflow",
    {
      title: "建立多 Agent 工作流",
      description: "建立具任務階段與相依關係的多 Agent 協作工作流。",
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
      const live = await forwardToLiveBridge(store, "create_workflow", args, 15_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }
      const now = new Date().toISOString();
      const workflowId = `wf_${crypto.randomBytes(4).toString("hex")}`;
      const tasks: WorkflowTask[] = (args.tasks ?? [{ task_id: "t1", title: "Primary Task" }]).map(
        (t, idx) => ({
          taskId: t.task_id?.trim() || `t${idx + 1}`,
          title: t.title,
          description: t.description,
          stage: t.stage,
          assignee: t.assignee,
          assigneePlatform: t.assignee_platform as SessionPlatform | undefined,
          role: t.role as SessionRole | undefined,
          model: t.model,
          effort: t.effort,
          dependsOn: t.depends_on,
          status: "pending",
          progressPct: 0,
          updatedAt: now,
          updatedBy: args.owner,
        }),
      );
      const wf: WorkflowRun = {
        workflowId,
        title: args.title,
        goal: args.goal,
        cwd: args.cwd,
        owner: args.owner,
        participants: args.participants ?? (args.owner ? [args.owner] : []),
        status: "active",
        tasks,
        createdAt: now,
        updatedAt: now,
      };
      store.saveWorkflow(wf);
      const fallback = { ok: true, mode: "offline_store", workflow: wf };
      return {
        content: [{ type: "text", text: JSON.stringify(fallback, null, 2) }],
        structuredContent: fallback,
      };
    },
  );

  server.registerTool(
    "get_workflow",
    {
      title: "檢視工作流狀態",
      description: "列出工作流或檢視指定工作流的任務進度與近期同步訊息。",
      inputSchema: {
        workflow_id: z.string().optional(),
        include_archived: z.boolean().optional(),
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "get_workflow", args, 10_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }
      if (!args.workflow_id) {
        const result = {
          mode: "offline_store",
          workflows: store.listWorkflows(args.include_archived ?? false),
        };
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
        };
      }
      const wf = store.getWorkflow(args.workflow_id);
      if (!wf) {
        return {
          isError: true,
          content: [{ type: "text", text: `Workflow "${args.workflow_id}" not found.` }],
        };
      }
      const recentMessages = store.listPeerMessages({ workflowId: wf.workflowId, limit: 30 }).messages;
      const result = { mode: "offline_store", workflow: wf, recentMessages };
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
      description: "回報任務狀態、進度、摘要與變更檔案，並寫入工作流同步訊息。",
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
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "update_workflow_task", args, 15_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }
      const wf = store.mutateWorkflow(args.workflow_id, (draft) => {
        if (args.workflow_status) draft.status = args.workflow_status as WorkflowStatus;
        if (args.task_id !== "_workflow") {
          const task = draft.tasks.find((t) => t.taskId === args.task_id);
          if (!task) throw new Error(`Task "${args.task_id}" not found.`);
          if (args.status) task.status = args.status as WorkflowTaskStatus;
          if (typeof args.progress_pct === "number") task.progressPct = args.progress_pct;
          else if (args.status === "done") task.progressPct = 100;
          if (args.progress_note !== undefined) task.progressNote = args.progress_note;
          if (args.result_summary !== undefined) task.resultSummary = args.result_summary;
          if (args.files?.length) task.files = Array.from(new Set([...(task.files ?? []), ...args.files]));
          if (args.artifacts?.length)
            task.artifacts = Array.from(new Set([...(task.artifacts ?? []), ...args.artifacts]));
          if (args.assignee) task.assignee = args.assignee;
          task.updatedAt = new Date().toISOString();
          task.updatedBy = args.updated_by;
        }
        return { ...draft };
      });
      store.appendPeerMessage({
        from: args.updated_by || "codex:offline",
        to: `workflow:${wf.workflowId}`,
        kind: args.status === "blocked" || args.status === "failed" ? "blocker" : "progress",
        priority: args.status === "blocked" || args.status === "failed" || args.status === "done" ? "high" : "normal",
        title: `[${wf.workflowId}/${args.task_id}] ${args.status ?? "updated"}`,
        message: args.result_summary || args.progress_note || "Task updated while Hoshi Flow HTTP bridge offline.",
        workflowId: wf.workflowId,
        taskId: args.task_id,
        files: args.files,
      });
      const fallback = { ok: true, mode: "offline_store", workflow: wf };
      return {
        content: [{ type: "text", text: JSON.stringify(fallback, null, 2) }],
        structuredContent: fallback,
      };
    },
  );

  server.registerTool(
    "dispatch_workflow_task",
    {
      title: "派發工作流任務",
      description: "派發工作流任務至目標 Codex 會話／角色或 AGY 對話。",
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
      const live = await forwardToLiveBridge(store, "dispatch_workflow_task", args, 30_000);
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
            text: `Hoshi Flow 目前離線（${live.reason}），無法即時派發工作流任務。請確認 Antigravity 的 Hoshi Flow 正在執行。`,
          },
        ],
      };
    },
  );

  const origClose = server.close.bind(server);
  server.close = async () => {
    claudeManager.close();
    await offlineCodex.close();
    return origClose();
  };

  return server;
}

export async function runCodexReverseStdioServer(): Promise<void> {
  const server = createCodexReverseStdioServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const shutdown = async () => {
    await server.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
