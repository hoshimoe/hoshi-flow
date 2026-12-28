import { version as flowVersion } from "../../package.json";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  resolveAgyLsConnection,
  tryDeliverOfflineAgyPeerMessage,
} from "../shared/agyConversations.js";
import {
  listClaudeSessions,
  readClaudeSessionTranscript,
  resolveClaudeSessionId,
} from "../shared/claudeSessions.js";
import { StateStore, resolveSharedDataDir } from "../shared/stateStore.js";
import type {
  DashboardSnapshot,
  PeerMessageKind,
  ReasoningEffort,
  SandboxMode,
  SessionPlatform,
  SessionRole,
  UiLocale,
  WorkflowRun,
  WorkflowStatus,
  WorkflowTask,
  WorkflowTaskStatus,
} from "../shared/types.js";
import { APP_MIME_TYPE, APP_RESOURCE_URI } from "./agyMcpServer.js";

const ROLE_ENUM = z.enum(["dev", "review", "test"]);
const ROLE_FILTER_ENUM = z.enum(["all", "dev", "review", "test"]);
const MODE_ENUM = z.enum(["auto", "start", "resume", "steer", "review"]);
const ACTION_ENUM = z.enum(["handoff", "resume", "review"]);
const PLATFORM_ENUM = z.enum(["codex", "agy", "claude"]);
const EFFORT_ENUM = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const SANDBOX_ENUM = z.enum(["read-only", "workspace-write", "danger-full-access"]);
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

export interface ClaudeDesktopMcpOptions {
  dataDir?: string;
  appHtmlPath?: string;
  peerId?: string;
  peerTitle?: string;
  env?: NodeJS.ProcessEnv;
}

function resolveClaudeAppHtmlPath(explicitPath?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath;
  const fromEnv = env.HOSHI_FLOW_APP_HTML?.trim();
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

function loadAppHtml(explicitPath?: string, env: NodeJS.ProcessEnv = process.env): string {
  const htmlPath = resolveClaudeAppHtmlPath(explicitPath, env);
  if (fs.existsSync(htmlPath)) {
    return fs.readFileSync(htmlPath, "utf8");
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hoshi Flow</title></head><body><p>Hoshi Flow UI bundle not found at ${htmlPath}. Run <code>hoshi build</code>.</p></body></html>`;
}

async function forwardToLiveBridge(
  store: StateStore,
  tool: string,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ forwarded: true; result: Record<string, unknown> } | { forwarded: false; reason: string }> {
  const runtime = store.readRuntimeInfo();
  if (!runtime?.url || !runtime.token) {
    return { forwarded: false, reason: "Hoshi Flow live hub is currently offline" };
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
    const payload = (await response.json()) as {
      ok?: boolean;
      result?: Record<string, unknown>;
      error?: string;
    };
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

async function buildStandaloneDashboard(
  store: StateStore,
  env: NodeJS.ProcessEnv,
  claudeManager?: ClaudeSessionManager,
): Promise<DashboardSnapshot> {
  const state = store.readState();
  const agyConversations = await listAgyConversations({ limit: 15, env, store }).catch(() => []);
  const claudeSessions = listClaudeSessions({ limit: 15, env, store });
  const lsConn = resolveAgyLsConnection(env, store);
  const claudeStatus = claudeManager?.getStatus();
  return {
    generatedAt: new Date().toISOString(),
    bridgeStatus: {
      connected: false,
      codexBinary: null,
      codexVersion: null,
      appServerPid: null,
      reverseHttpUrl: null,
      dataDir: store.dataDir,
      agyLsConnected: lsConn !== null,
      agyLsSource: lsConn?.source === "env" ? "mcp_env" : (lsConn?.source ?? null),
      agyLsAddress: lsConn?.lsAddress ?? null,
      claudeWakeAvailable: claudeStatus?.available ?? false,
      claudeBinary: claudeStatus?.binary ?? null,
      claudeVersion: claudeStatus?.version ?? null,
      claudeBinarySource: claudeStatus?.source ?? null,
      lastError: null,
    },
    roleBindings: state.roleBindings,
    sessions: [],
    agyConversations,
    claudeSessions,
    pendingRequests: store.listPendingQuestions(true),
    inbox: state.inbox.slice(-60).reverse(),
    peers: store.listPeers(),
    peerMessages: state.peerMessages.slice(-80).reverse(),
    workflows: store.listWorkflows(false),
    models: [],
    modelDefaultEfforts: state.modelDefaultEfforts,
    roleDefaults: state.roleDefaults,
    uiLocale: state.uiLocale,
  };
}

function normalizeClaudePeerId(raw?: string): { peerId: string; sessionId: string } {
  const trimmed = (raw ?? "").trim();
  const safe = trimmed && !trimmed.includes("${user_config.") ? trimmed : "";
  const cleaned = safe.replace(/^claude:/i, "").trim();
  const sessionId = cleaned || "desktop";
  return { peerId: `claude:${sessionId}`, sessionId };
}

export function createClaudeDesktopMcpServer(options: ClaudeDesktopMcpOptions = {}): McpServer {
  const env = options.env ?? process.env;
  const store = new StateStore(options.dataDir ?? resolveSharedDataDir(env));
  const { peerId: selfPeerId, sessionId: selfSessionId } = normalizeClaudePeerId(
    options.peerId ?? env.HOSHI_FLOW_PEER_ID,
  );
  const selfTitle = options.peerTitle?.trim() || env.HOSHI_FLOW_PEER_TITLE?.trim() || "Claude Desktop";

  // Register this Claude Desktop instance on the shared Peer Bus so AGY & Codex can address it.
  store.upsertPeer({
    peerId: selfPeerId,
    platform: "claude",
    sessionId: selfSessionId,
    shortId: selfSessionId.slice(0, 8),
    title: selfTitle,
  });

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
        fallbackMode: "standalone_store",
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
          fallbackMode: "standalone_store",
        },
        { env, manager: claudeManager },
      );
      return offlineClaude as unknown as Record<string, unknown>;
    }

    const offlineCodexRes = await offlineCodex.tryDeliver({
      ...input,
      to: trimmedTo,
      fallbackMode: "standalone_store",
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
      mode: "standalone_store",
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

  const server = new McpServer(
    {
      name: "hoshi-flow-claude",
      version: flowVersion,
    },
    {
      instructions: [
        `Hoshi Flow connects Claude Desktop / Claude Code (peer ID: "${selfPeerId}") with Antigravity (AGY / Gemini) conversations, OpenAI Codex sessions (dev/review/test), and other Claude sessions with unified cross-platform auto-wake.`,
        `Use send_peer_message / get_peer_messages to exchange messages, progress updates, and tasks across AGY (agy:<id> / new:agy), Codex (codex:<id> / dev / review / test / new:codex), Claude (${selfPeerId} / claude:<id> / new:claude), or workflow channels (workflow:<wfId>).`,
        "Use create_workflow / get_workflow / dispatch_workflow_task / update_workflow_task to coordinate multi-agent DAG workflows, or call open_bridge_panel to open the interactive Hoshi Flow MCP App console inline inside Claude Desktop.",
      ].join("\n"),
    },
  );

  // Register MCP App UI resource so Claude Desktop renders the interactive Hoshi Flow dashboard inline.
  server.registerResource(
    "Hoshi Flow Console",
    APP_RESOURCE_URI,
    {
      description:
        "Interactive Hoshi Flow cross-agent workflow & peer messaging console (Antigravity / Codex / Claude Desktop).",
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
          text: loadAppHtml(options.appHtmlPath, env),
        },
      ],
    }),
  );

  // 1. open_bridge_panel (MCP App inline UI inside Claude Desktop)
  server.registerTool(
    "open_bridge_panel",
    {
      title: "Open Hoshi Flow Console",
      description:
        "Render the interactive 4-language Hoshi Flow console inline inside Claude Desktop to inspect AGY conversations, Codex sessions, multi-agent workflows, and the Peer Bus.",
      inputSchema: {
        includeArchived: z.boolean().optional(),
        role: ROLE_FILTER_ENUM.optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "app_get_dashboard_state", args, 10_000);
      const snapshot = live.forwarded
        ? (live.result as unknown as DashboardSnapshot)
        : await buildStandaloneDashboard(store, env, claudeManager);
      const text = [
        `Hoshi Flow Console (${selfPeerId}) — live hub: ${live.forwarded ? "connected" : "standalone local store"}`,
        `Codex sessions: ${snapshot.sessions.length} · AGY chats: ${snapshot.agyConversations.length} · Workflows: ${snapshot.workflows.length} · Peer messages: ${snapshot.peerMessages.length}`,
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

  // 2. send_peer_message
  server.registerTool(
    "send_peer_message",
    {
      title: "Send Peer Message / Task",
      description:
        "Send a message, progress sync, task, blocker, or reply with automatic live wake to Antigravity (agy:<id> / new:agy), Codex (codex:<id> / dev / review / test / new:codex), Claude (claude:<id> / claude:desktop / new:claude), workflow:<wfId>, or broadcast.",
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
      const payload = {
        ...args,
        from_session: args.from_session?.trim() || selfPeerId,
        from_label: args.from_label?.trim() || selfTitle,
      };
      const live = await forwardToLiveBridge(
        store,
        "send_peer_message",
        payload,
        Math.max(15_000, ((args.wait_seconds ?? 0) + 15) * 1000),
      );
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }
      const offlineRes = await deliverOfflineUnified({
        from: payload.from_session,
        fromLabel: payload.from_label,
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

  // 3. get_peer_messages
  server.registerTool(
    "get_peer_messages",
    {
      title: "Read / Wait for Peer Messages",
      description:
        "Read or long-poll peer messages addressed to this Claude Desktop session (defaults to own peer ID), another session, or a workflow.",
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
      const targetPeer = args.session_ref?.trim() || selfPeerId;
      const waitSec = Math.max(0, Math.min(args.wait_seconds ?? 0, 120));
      const live = await forwardToLiveBridge(
        store,
        "get_peer_messages",
        { ...args, session_ref: targetPeer },
        Math.max(10_000, (waitSec + 15) * 1000),
      );
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }
      let ackedCount = 0;
      if (typeof args.ack_up_to_seq === "number") {
        ackedCount = store.markPeerMessagesRead(
          args.ack_up_to_seq,
          targetPeer === "all" ? undefined : targetPeer,
        );
      }
      const query = () =>
        store.listPeerMessages({
          targetPeer,
          workflowId: args.workflow_id,
          unreadOnly: args.unread_only,
          sinceSeq: args.since_seq,
          limit: args.limit ?? 30,
        });
      let listed = query();
      if (listed.messages.length === 0 && waitSec > 0) {
        const deadline = Date.now() + waitSec * 1000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 350));
          listed = query();
          if (listed.messages.length > 0) break;
        }
      }
      const fallback = {
        mode: "standalone_store",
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

  // 4. create_workflow
  server.registerTool(
    "create_workflow",
    {
      title: "Create Multi-Agent Workflow",
      description:
        "Create a stateful multi-agent workflow with templates (feature_dev, bugfix, parallel_review, custom) and task dependencies.",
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
      const payload = { ...args, owner: args.owner?.trim() || selfPeerId };
      const live = await forwardToLiveBridge(store, "create_workflow", payload, 15_000);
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
          updatedBy: payload.owner,
        }),
      );
      const wf: WorkflowRun = {
        workflowId,
        title: args.title,
        goal: args.goal,
        cwd: args.cwd,
        owner: payload.owner,
        participants: Array.from(new Set([payload.owner, ...(args.participants ?? [])])),
        status: "active",
        tasks,
        createdAt: now,
        updatedAt: now,
      };
      store.saveWorkflow(wf);
      const fallback = { ok: true, mode: "standalone_store", workflow: wf };
      return {
        content: [{ type: "text", text: JSON.stringify(fallback, null, 2) }],
        structuredContent: fallback,
      };
    },
  );

  // 5. get_workflow
  server.registerTool(
    "get_workflow",
    {
      title: "Inspect Workflows",
      description: "List active multi-agent workflows or inspect a specific workflow and its sync messages.",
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
          mode: "standalone_store",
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
      const result = { mode: "standalone_store", workflow: wf, recentMessages };
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      };
    },
  );

  // 6. update_workflow_task
  server.registerTool(
    "update_workflow_task",
    {
      title: "Update Workflow Task",
      description: "Update a workflow task's status, progress, summary, or files and broadcast sync updates.",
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
      const payload = { ...args, updated_by: args.updated_by?.trim() || selfPeerId };
      const live = await forwardToLiveBridge(store, "update_workflow_task", payload, 15_000);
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
          task.updatedBy = payload.updated_by;
        }
        return { ...draft };
      });
      const fallback = { ok: true, mode: "standalone_store", workflow: wf };
      return {
        content: [{ type: "text", text: JSON.stringify(fallback, null, 2) }],
        structuredContent: fallback,
      };
    },
  );

  // 7. dispatch_workflow_task
  server.registerTool(
    "dispatch_workflow_task",
    {
      title: "Dispatch Workflow Task",
      description: "Dispatch a ready workflow task to a Codex role/session, AGY conversation, or Claude peer.",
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
      const payload = { ...args, dispatched_by: args.dispatched_by?.trim() || selfPeerId };
      const live = await forwardToLiveBridge(store, "dispatch_workflow_task", payload, 30_000);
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
            text: `Hoshi Flow live hub is offline (${live.reason}). Open Antigravity with Hoshi Flow enabled to dispatch live Codex tasks, or use send_peer_message to queue peer tasks directly.`,
          },
        ],
      };
    },
  );

  // 8. list_sessions (with inline MCP App UI)
  server.registerTool(
    "list_sessions",
    {
      title: "List Codex Sessions & Peers",
      description: "List Codex sessions, role bindings, active peers, and open the Hoshi Flow dashboard.",
      inputSchema: {
        role: ROLE_FILTER_ENUM.optional(),
        cwd: z.string().optional(),
        includeArchived: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        searchTerm: z.string().optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "app_get_dashboard_state", args, 10_000);
      const snapshot = live.forwarded
        ? (live.result as unknown as DashboardSnapshot)
        : await buildStandaloneDashboard(store, env, claudeManager);
      return {
        content: [
          {
            type: "text",
            text: `Sessions: ${snapshot.sessions.length} · AGY chats: ${snapshot.agyConversations.length} · Peers: ${snapshot.peers.length} · Workflows: ${snapshot.workflows.length}`,
          },
        ],
        structuredContent: {
          view: "inline",
          ...snapshot,
        } as Record<string, unknown>,
      };
    },
  );

  // 9. send_message (Codex dispatch via live bridge)
  server.registerTool(
    "send_message",
    {
      title: "Send Task to Codex Session",
      description: "Dispatch or steer a task on a Codex session or role channel (dev/review/test) with optional model & effort override.",
      inputSchema: {
        message: z.string().min(1),
        session_id: z.string().optional(),
        role: ROLE_ENUM.optional(),
        mode: MODE_ENUM.optional(),
        cwd: z.string().optional(),
        model: z.string().optional(),
        effort: EFFORT_ENUM.optional(),
        sandbox: SANDBOX_ENUM.optional(),
        name: z.string().optional(),
        wait_seconds: z.number().min(0).max(300).optional(),
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(
        store,
        "send_message",
        { ...args, handoff_from: selfPeerId },
        Math.max(15_000, ((args.wait_seconds ?? 0) + 15) * 1000),
      );
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }
      return {
        isError: true,
        content: [{ type: "text", text: `Hoshi Flow live hub is offline (${live.reason}).` }],
      };
    },
  );

  // 10. get_reply
  server.registerTool(
    "get_reply",
    {
      title: "Get Codex Session Reply",
      description: "Read or wait for the latest reply, changed files, commands, and pending approvals from a Codex session.",
      inputSchema: {
        session_id: z.string().optional(),
        role: ROLE_ENUM.optional(),
        turn_id: z.string().optional(),
        wait_seconds: z.number().min(0).max(300).optional(),
        include_events: z.boolean().optional(),
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(
        store,
        "get_reply",
        args,
        Math.max(15_000, ((args.wait_seconds ?? 15) + 15) * 1000),
      );
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...live.result, mode: "live_http" }, null, 2) }],
          structuredContent: { ...live.result, mode: "live_http" },
        };
      }
      return {
        isError: true,
        content: [{ type: "text", text: `Hoshi Flow live hub is offline (${live.reason}).` }],
      };
    },
  );

  // 11. list_agy_conversations
  server.registerTool(
    "list_agy_conversations",
    {
      title: "List Antigravity (AGY) Conversations",
      description: "List local Antigravity (AGY / Gemini) conversations and their agy:<id> addresses.",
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

  // 11b. list_claude_sessions
  server.registerTool(
    "list_claude_sessions",
    {
      title: "List Claude Sessions",
      description: "List local Claude Code / Claude Desktop shared sessions (claude:<uuid>) and registered Claude peers.",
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

  // 12. get_session_context
  server.registerTool(
    "get_session_context",
    {
      title: "Read Any Session Context (AGY / Codex / Claude)",
      description: "Read recent turns, modified files, and handoff summary of any AGY, Codex, or Claude session by ID or prefix.",
      inputSchema: {
        session_ref: z.string().min(1),
        turn_limit: z.number().int().min(1).max(20).optional(),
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
            text: `Hoshi Flow live hub is offline (${live.reason}) and no local AGY or Claude session matched "${args.session_ref}".`,
          },
        ],
      };
    },
  );

  // 13. handoff_session
  server.registerTool(
    "handoff_session",
    {
      title: "Cross-Session Handoff / Resume / Review",
      description: "Extract context from any AGY, Codex, or Claude session ID and hand off, resume, or trigger an independent review.",
      inputSchema: {
        source_session: z.string().min(1),
        action: ACTION_ENUM,
        target_platform: PLATFORM_ENUM.optional(),
        target_session: z.string().optional(),
        target_role: ROLE_ENUM.optional(),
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
        content: [{ type: "text", text: `Hoshi Flow live hub is offline (${live.reason}).` }],
      };
    },
  );

  // 14-19: Codex management pass-through tools (used by both Claude and the embedded MCP App UI)
  server.registerTool(
    "archive_session",
    {
      title: "Archive Codex Session",
      description: "Release locks and archive a Codex session.",
      inputSchema: { session_id: z.string().optional(), role: ROLE_ENUM.optional() },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "archive_session", args, 15_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify(live.result, null, 2) }],
          structuredContent: live.result,
        };
      }
      return { isError: true, content: [{ type: "text", text: `Live hub offline (${live.reason}).` }] };
    },
  );

  server.registerTool(
    "unarchive_session",
    {
      title: "Unarchive Codex Session",
      description: "Restore an archived Codex session.",
      inputSchema: { session_id: z.string().min(1), bind_role: ROLE_ENUM.optional() },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "unarchive_session", args, 15_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify(live.result, null, 2) }],
          structuredContent: live.result,
        };
      }
      return { isError: true, content: [{ type: "text", text: `Live hub offline (${live.reason}).` }] };
    },
  );

  server.registerTool(
    "configure_model_defaults",
    {
      title: "Configure Model & Role Effort Defaults",
      description: "Read or update persisted default reasoning effort per model or workflow role.",
      inputSchema: {
        model: z.string().optional(),
        default_effort: EFFORT_ENUM.nullable().optional(),
        role: ROLE_ENUM.optional(),
        role_model: z.string().nullable().optional(),
        role_effort: EFFORT_ENUM.nullable().optional(),
        role_sandbox: SANDBOX_ENUM.nullable().optional(),
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "configure_model_defaults", args, 10_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify(live.result, null, 2) }],
          structuredContent: live.result,
        };
      }
      const state = store.readState();
      const res = {
        mode: "standalone_store",
        modelDefaultEfforts: state.modelDefaultEfforts,
        roleDefaults: state.roleDefaults,
        models: [],
      };
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    "respond_codex_request",
    {
      title: "Respond to Pending Codex Approval or Question",
      description: "Approve/decline a Codex command/file approval or reply to an ask_orchestrator question.",
      inputSchema: {
        request_id: z.string().min(1),
        decision: DECISION_ENUM.optional(),
        answers: z.record(z.union([z.string(), z.array(z.string())])).optional(),
        reply: z.string().optional(),
        success: z.boolean().optional(),
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "respond_codex_request", args, 10_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify(live.result, null, 2) }],
          structuredContent: live.result,
        };
      }
      return { isError: true, content: [{ type: "text", text: `Live hub offline (${live.reason}).` }] };
    },
  );

  server.registerTool(
    "interrupt_session",
    {
      title: "Interrupt Active Codex Turn",
      description: "Interrupt an active Codex session turn.",
      inputSchema: {
        session_id: z.string().optional(),
        role: ROLE_ENUM.optional(),
        turn_id: z.string().optional(),
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "interrupt_session", args, 10_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify(live.result, null, 2) }],
          structuredContent: live.result,
        };
      }
      return { isError: true, content: [{ type: "text", text: `Live hub offline (${live.reason}).` }] };
    },
  );

  server.registerTool(
    "bind_role_session",
    {
      title: "Bind Codex Role Slot",
      description: "Bind or unbind a Codex session to dev / review / test.",
      inputSchema: { role: ROLE_ENUM, session_id: z.string().nullable() },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "bind_role_session", args, 10_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify(live.result, null, 2) }],
          structuredContent: live.result,
        };
      }
      store.bindRole(args.role as SessionRole, args.session_id);
      const res = { ok: true, mode: "standalone_store", roleBindings: store.readState().roleBindings };
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    "get_bridge_inbox",
    {
      title: "Read / Acknowledge Bridge Inbox",
      description: "Read Codex <-> AGY inbox messages and optionally mark messages read up to ack_up_to_seq.",
      inputSchema: {
        since_seq: z.number().int().min(0).optional(),
        unread_only: z.boolean().optional(),
        session_id: z.string().optional(),
        role: ROLE_ENUM.optional(),
        limit: z.number().int().min(1).max(200).optional(),
        ack_up_to_seq: z.number().int().min(0).optional(),
      },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "get_bridge_inbox", args, 10_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: JSON.stringify(live.result, null, 2) }],
          structuredContent: live.result,
        };
      }
      const ackedCount =
        typeof args.ack_up_to_seq === "number" ? store.markMessagesRead(args.ack_up_to_seq) : 0;
      const listed = store.listMessages({
        sinceSeq: args.since_seq,
        unreadOnly: args.unread_only,
        sessionId: args.session_id,
        role: args.role as SessionRole | undefined,
        limit: args.limit ?? 50,
      });
      const res = {
        mode: "standalone_store",
        messages: listed.messages,
        lastSeq: listed.lastSeq,
        ackedCount,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        structuredContent: res,
      };
    },
  );

  // 20-22. App-only UI refresh tools for the embedded Hoshi Flow MCP App inside Claude Desktop
  server.registerTool(
    "app_get_dashboard_state",
    {
      title: "App Dashboard Snapshot",
      description: "Internal app-only tool to refresh the Hoshi Flow UI inside Claude Desktop.",
      inputSchema: {
        includeArchived: z.boolean().optional(),
        role: ROLE_FILTER_ENUM.optional(),
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "app_get_dashboard_state", args, 10_000);
      const snapshot = live.forwarded
        ? (live.result as unknown as DashboardSnapshot)
        : await buildStandaloneDashboard(store, env, claudeManager);
      return {
        content: [{ type: "text", text: `Updated ${snapshot.sessions.length} sessions` }],
        structuredContent: snapshot as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "app_get_session_transcript",
    {
      title: "App Session Transcript",
      description: "Internal app-only tool to load Codex session turn history.",
      inputSchema: {
        session_id: z.string().min(1),
        limit: z.number().int().min(1).max(20).optional(),
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      const live = await forwardToLiveBridge(store, "app_get_session_transcript", args, 12_000);
      if (live.forwarded) {
        return {
          content: [{ type: "text", text: `Loaded transcript for ${args.session_id}` }],
          structuredContent: live.result,
        };
      }
      return { isError: true, content: [{ type: "text", text: `Live hub offline (${live.reason}).` }] };
    },
  );

  server.registerTool(
    "app_set_ui_preferences",
    {
      title: "App UI Preferences",
      description: "Internal app-only tool to persist UI locale preferences.",
      inputSchema: {
        locale: z.enum(["zh-TW", "zh-CN", "en", "ja"]).nullable().optional(),
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      const saved =
        args.locale !== undefined
          ? store.setUiLocale(args.locale as UiLocale | null)
          : store.readState().uiLocale;
      return {
        content: [{ type: "text", text: `Saved UI locale: ${saved ?? "auto"}` }],
        structuredContent: { locale: saved ?? null } as Record<string, unknown>,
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

export async function runClaudeDesktopMcpServer(): Promise<void> {
  const server = createClaudeDesktopMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const shutdown = async () => {
    await server.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
