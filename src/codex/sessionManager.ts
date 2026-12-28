import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { triggerAgyConversation } from "../shared/agyConversations.js";
import { inspectCodexExternalTurn } from "../shared/codexRollout.js";
import { defaultSessionTitle, getRoleLabel, isSessionRole, resolveRoleConfig } from "../shared/roles.js";
import { StateStore } from "../shared/stateStore.js";
import type {
  ApprovalPolicy,
  ApprovalsReviewer,
  BridgeMessage,
  BridgeMessageKind,
  BridgeSessionMeta,
  CommandSummary,
  FileChangeSummary,
  PendingRequest,
  PlanStepSummary,
  ReasoningEffort,
  ReviewTargetInput,
  SandboxMode,
  SendMode,
  SessionReplyResult,
  SessionRole,
  SessionTranscriptTurn,
  TurnStatus,
} from "../shared/types.js";
import {
  CodexAppServerClient,
  CodexAuthChangedError,
  INTERACTIVE_SOURCE_KINDS,
  type CodexThread,
  type CodexTurn,
  type DynamicToolFunctionSpec,
  type JsonRpcNotification,
  type JsonRpcServerRequest,
  type ThreadSourceKind,
} from "./appServerClient.js";
import { JsonRpcError } from "./jsonRpcTransport.js";

const MAX_DIFF_CHARS = 32_000;
const MAX_OUTPUT_PREVIEW_CHARS = 2_000;
const MAX_REPLY_CHARS = 80_000;
const MAX_EVENTS_PER_SESSION = 100;

export const BRIDGE_DYNAMIC_TOOLS: DynamicToolFunctionSpec[] = [
  {
    type: "function",
    name: "notify_orchestrator",
    description:
      "Send a non-blocking status update, finding, blocker, completion report, or handoff note back to the AGY / Gemini Orchestrator and live Bridge dashboard.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["progress", "finding", "blocker", "handoff", "completed"],
          description: "Category of the message.",
        },
        title: { type: "string", description: "Short summary headline." },
        message: { type: "string", description: "Detailed report or handoff message." },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of relevant workspace file paths.",
        },
        suggested_next_action: {
          type: "string",
          description: "Optional recommended next step for Gemini or another session.",
        },
        trigger_agy_conversation: {
          type: "boolean",
          description: "If true, also start a new AGY conversation when available.",
        },
      },
      required: ["title", "message"],
    },
  },
  {
    type: "function",
    name: "ask_orchestrator",
    description:
      "Ask the AGY / Gemini Orchestrator (or user) a blocking question for architectural, product, scope, or approval decisions. Waits for a reply up to wait_seconds.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "Clear question requiring a decision." },
        context: { type: "string", description: "Relevant background, trade-offs, or diff summary." },
        options: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of concrete options.",
        },
        wait_seconds: {
          type: "number",
          description: "How long to wait for a reply before returning timedOut (default 120, max 300).",
        },
      },
      required: ["question"],
    },
  },
  {
    type: "function",
    name: "pull_orchestrator_reply",
    description:
      "Check whether a previously timed-out ask_orchestrator request has been answered, or read recent orchestrator replies.",
    inputSchema: {
      type: "object",
      properties: {
        request_id: { type: "string", description: "Optional request_id returned earlier by ask_orchestrator." },
      },
    },
  },
  {
    type: "function",
    name: "list_bridge_sessions",
    description:
      "List active Codex Bridge sessions and their assigned roles (dev / review / test) for cross-session coordination.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    type: "function",
    name: "get_session_context",
    description:
      "Read a structured handoff summary and recent turns of any Codex session or Antigravity (AGY) conversation by full ID, unique prefix (e.g. 8 chars), codex:<id>, agy:<id>, or role (dev/review/test).",
    inputSchema: {
      type: "object",
      properties: {
        session_ref: { type: "string", description: "Target Codex or AGY session ID, prefix, or role." },
        turn_limit: { type: "number", description: "Maximum recent turns to include (default 6)." },
      },
      required: ["session_ref"],
    },
  },
  {
    type: "function",
    name: "list_agy_conversations",
    description:
      "List recent Antigravity (AGY / Gemini) conversations and their IDs so you can inspect or hand off with a specific AGY conversation.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max conversations to return (default 15)." },
        search_term: { type: "string", description: "Optional title/ID filter." },
      },
    },
  },
  {
    type: "function",
    name: "list_claude_sessions",
    description:
      "List local Claude Code / Claude Desktop sessions (claude:<uuid>) and registered Claude peers.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max Claude sessions to return (default 20)." },
        search_term: { type: "string", description: "Optional title/ID/cwd filter." },
      },
    },
  },
  {
    type: "function",
    name: "handoff_session",
    description:
      "Hand off, resume, or trigger an independent review based on any source Codex or AGY session ID.",
    inputSchema: {
      type: "object",
      properties: {
        source_session: { type: "string", description: "Source Codex or AGY session ID, prefix, or role." },
        action: { type: "string", enum: ["handoff", "resume", "review"] },
        target_platform: { type: "string", enum: ["codex", "agy", "claude"] },
        target_session: { type: "string" },
        target_role: { type: "string", enum: ["dev", "review", "test"] },
        instructions: { type: "string" },
        create_new: { type: "boolean" },
        model: { type: "string" },
        effort: { type: "string", enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] },
      },
      required: ["source_session", "action"],
    },
  },
  {
    type: "function",
    name: "archive_session",
    description: "Archive a Codex session (releasing locks and unbinding any role slot).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        role: { type: "string", enum: ["dev", "review", "test"] },
      },
    },
  },
  {
    type: "function",
    name: "unarchive_session",
    description: "Unarchive a previously archived Codex session by ID or prefix.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        bind_role: { type: "string", enum: ["dev", "review", "test"] },
      },
      required: ["session_id"],
    },
  },
  {
    type: "function",
    name: "send_peer_message",
    description:
      "Send a message, progress sync, task, blocker, or reply to ANY peer conversation/session with automatic live wake: same-origin Codex (codex:<id>, dev/review/test, new:codex), Antigravity (agy:<id>, new:agy), Claude (claude:desktop, claude:<id>, new:claude), workflow broadcast (workflow:<wfId>), or broadcast.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Target peer (agy:<id>, codex:<id>, claude:<id>, claude:desktop, 6+ char prefix, dev/review/test, workflow:<wfId>, broadcast, new:codex, new:agy, new:claude)." },
        title: { type: "string", description: "Short summary title." },
        message: { type: "string", description: "Message, progress report, or task instructions." },
        kind: { type: "string", enum: ["message", "task", "progress", "sync", "handoff", "blocker", "reply"] },
        priority: { type: "string", enum: ["normal", "high"] },
        from_session: { type: "string", description: "Optional sender peer ID (auto-filled for current Codex thread)." },
        workflow_id: { type: "string" },
        task_id: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        reply_to_id: { type: "string" },
        requires_reply: { type: "boolean" },
        deliver_live: { type: "boolean", description: "Immediately wake/dispatch/steer the target AGY, Codex, or Claude session (default true)." },
        cwd: { type: "string" },
        model: { type: "string" },
        effort: { type: "string", enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] },
        sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] },
      },
      required: ["to", "title", "message"],
    },
  },
  {
    type: "function",
    name: "get_peer_messages",
    description:
      "Read or long-poll peer messages and workflow progress updates addressed to a session (defaults to current Codex thread) or workflow.",
    inputSchema: {
      type: "object",
      properties: {
        session_ref: { type: "string" },
        workflow_id: { type: "string" },
        unread_only: { type: "boolean" },
        since_seq: { type: "number" },
        ack_up_to_seq: { type: "number" },
        wait_seconds: { type: "number" },
        limit: { type: "number" },
      },
    },
  },
  {
    type: "function",
    name: "create_workflow",
    description: "Create a structured multi-agent workflow with tasks, stages, and dependencies.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        goal: { type: "string" },
        template: { type: "string", enum: ["custom", "feature_dev", "bugfix", "parallel_review"] },
        cwd: { type: "string" },
        owner: { type: "string" },
        participants: { type: "array", items: { type: "string" } },
        tasks: { type: "array", items: { type: "object" } },
      },
      required: ["title", "goal"],
    },
  },
  {
    type: "function",
    name: "get_workflow",
    description: "List active workflows (when workflow_id omitted) or inspect a workflow with task readiness and recent sync messages.",
    inputSchema: {
      type: "object",
      properties: {
        workflow_id: { type: "string" },
        include_archived: { type: "boolean" },
      },
    },
  },
  {
    type: "function",
    name: "update_workflow_task",
    description:
      "Update a workflow task's status, progress, files, or result summary (automatically notifies owner and newly unblocked downstream tasks).",
    inputSchema: {
      type: "object",
      properties: {
        workflow_id: { type: "string" },
        task_id: { type: "string" },
        status: { type: "string", enum: ["pending", "in_progress", "blocked", "in_review", "done", "failed"] },
        progress_pct: { type: "number" },
        progress_note: { type: "string" },
        result_summary: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        artifacts: { type: "array", items: { type: "string" } },
        assignee: { type: "string" },
      },
      required: ["workflow_id", "task_id"],
    },
  },
  {
    type: "function",
    name: "dispatch_workflow_task",
    description:
      "Dispatch a ready workflow task to its assigned Codex session/role or AGY conversation with upstream task summaries attached.",
    inputSchema: {
      type: "object",
      properties: {
        workflow_id: { type: "string" },
        task_id: { type: "string" },
        target: { type: "string" },
        instructions: { type: "string" },
        model: { type: "string" },
        effort: { type: "string", enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] },
        force: { type: "boolean" },
      },
      required: ["workflow_id", "task_id"],
    },
  },
];

export interface DynamicBridgeDelegate {
  getSessionContext(sessionRef: string, turnLimit?: number): Promise<unknown>;
  listAgyConversations(opts?: { limit?: number; searchTerm?: string }): Promise<unknown>;
  listClaudeSessions?(opts?: { limit?: number; searchTerm?: string }): unknown;
  handoffSession(opts: {
    sourceSession: string;
    action: "handoff" | "resume" | "review";
    targetPlatform?: "codex" | "agy" | "claude";
    targetSession?: string;
    targetRole?: SessionRole;
    instructions?: string;
    createNew?: boolean;
    model?: string;
    effort?: ReasoningEffort;
  }): Promise<unknown>;
  sendPeerMessage(opts: Record<string, unknown>): Promise<unknown>;
  getPeerMessages(opts: Record<string, unknown>): Promise<unknown>;
  createWorkflow(opts: Record<string, unknown>): Promise<unknown>;
  getWorkflow(opts: Record<string, unknown>): Promise<unknown>;
  updateWorkflowTask(opts: Record<string, unknown>): Promise<unknown>;
  dispatchWorkflowTask(opts: Record<string, unknown>): Promise<unknown>;
}

interface LiveSessionState {
  sessionId: string;
  ephemeral: boolean;
  loaded: boolean;
  status: string;
  name: string | null;
  cwd: string;
  model: string | null;
  effort: ReasoningEffort | null;
  activeTurnId: string | null;
  lastTurnId: string | null;
  turnStatus: TurnStatus;
  streamingText: string;
  finalAgentMessages: string[];
  planSteps: PlanStepSummary[];
  diffPreview: string;
  commands: Map<string, CommandSummary>;
  fileChanges: Map<string, FileChangeSummary>;
  error: string | null;
  eventSeq: number;
  events: Array<{ seq: number; timestamp: string; type: string; summary: string }>;
  updatedAt: number;
}

interface ActivePendingResolver {
  request: PendingRequest;
  resolve: (resolution: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

export interface SendMessageOptions {
  message: string;
  sessionId?: string;
  role?: SessionRole;
  mode?: SendMode;
  cwd?: string;
  model?: string;
  effort?: ReasoningEffort;
  sandbox?: SandboxMode;
  approvalPolicy?: ApprovalPolicy;
  approvalsReviewer?: ApprovalsReviewer;
  name?: string;
  ephemeral?: boolean;
  handoffFrom?: string;
  reviewTarget?: ReviewTargetInput;
  waitSeconds?: number;
}

export interface SendMessageResult {
  sessionId: string;
  role?: SessionRole;
  action: "started" | "resumed" | "steered" | "review_started";
  turnId: string | null;
  status: TurnStatus;
  model?: string;
  effort?: ReasoningEffort;
  sandbox?: SandboxMode;
  reply?: SessionReplyResult;
}

export interface SessionManagerOptions {
  idleUnsubscribeMs?: number;
}

export interface ListSessionsOptions {
  role?: SessionRole | "all";
  cwd?: string;
  includeArchived?: boolean;
  includeSubAgents?: boolean;
  limit?: number;
  searchTerm?: string;
}

export interface GetReplyOptions {
  sessionId?: string;
  role?: SessionRole;
  turnId?: string;
  waitSeconds?: number;
  includeEvents?: boolean;
  sinceSeq?: number;
}

export interface RespondRequestInput {
  requestId: string;
  decision?: "accept" | "acceptForSession" | "decline" | "cancel";
  answers?: Record<string, string | string[]>;
  reply?: string;
  success?: boolean;
}

export interface CodexNotifyInput {
  fromSessionId?: string;
  role?: SessionRole;
  kind?: BridgeMessageKind;
  title: string;
  message: string;
  files?: string[];
  suggestedNextAction?: string;
  triggerAgyConversation?: boolean;
  source?: "dynamic_tool" | "reverse_mcp";
}

export interface CodexAskInput {
  fromSessionId?: string;
  turnId?: string;
  role?: SessionRole;
  question: string;
  context?: string;
  options?: string[];
  waitSeconds?: number;
  source?: "dynamic_tool" | "reverse_mcp";
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...[truncated ${text.length - maxChars} chars]`;
}

function formatThreadSource(source: unknown): string {
  if (typeof source === "string") return source;
  if (source && typeof source === "object") {
    const keys = Object.keys(source as Record<string, unknown>);
    if (keys.length > 0) return keys[0];
  }
  return "unknown";
}

function extractPathsFromFileChangeItem(item: Record<string, unknown>): string[] {
  const changes = item.changes;
  if (!Array.isArray(changes)) return [];
  const paths: string[] = [];
  for (const ch of changes) {
    if (ch && typeof ch === "object") {
      const rec = ch as Record<string, unknown>;
      const p = rec.path ?? rec.filePath ?? rec.file;
      if (typeof p === "string" && p) paths.push(p);
    }
  }
  return paths;
}

export class CodexSessionManager extends EventEmitter {
  public readonly client: CodexAppServerClient;
  public readonly store: StateStore;
  private readonly defaultCwd: string;
  private readonly idleUnsubscribeMs: number;
  private readonly liveSessions = new Map<string, LiveSessionState>();
  private readonly activePending = new Map<string, ActivePendingResolver>();
  private readonly idleTimers = new Map<string, NodeJS.Timeout>();
  private dynamicDelegate: DynamicBridgeDelegate | null = null;

  constructor(
    client: CodexAppServerClient,
    store: StateStore,
    defaultCwd?: string,
    options: SessionManagerOptions = {},
  ) {
    super();
    this.client = client;
    this.store = store;
    this.defaultCwd = defaultCwd ?? process.cwd();
    this.idleUnsubscribeMs = options.idleUnsubscribeMs ?? 1500;

    this.client.setServerRequestHandler((req) => this.handleServerRequest(req));
    this.client.on("notification", (notif: JsonRpcNotification) => {
      this.handleNotification(notif);
    });
    this.client.on("disconnect", () => {
      // A replacement process has no loaded threads or idle timers.
      for (const timer of this.idleTimers.values()) clearTimeout(timer);
      this.idleTimers.clear();
      for (const live of this.liveSessions.values()) {
        live.loaded = false;
        if (live.turnStatus === "inProgress") {
          live.turnStatus = "interrupted";
          live.activeTurnId = null;
          live.error = "codex app-server disconnected while turn was in progress";
          this.emitSessionUpdate(live.sessionId);
        }
      }
    });
  }

  private getOrCreateLive(sessionId: string): LiveSessionState {
    let live = this.liveSessions.get(sessionId);
    if (!live) {
      live = {
        sessionId,
        ephemeral: false,
        loaded: false,
        status: "notLoaded",
        name: null,
        cwd: this.defaultCwd,
        model: null,
        effort: null,
        activeTurnId: null,
        lastTurnId: null,
        turnStatus: "idle",
        streamingText: "",
        finalAgentMessages: [],
        planSteps: [],
        diffPreview: "",
        commands: new Map(),
        fileChanges: new Map(),
        error: null,
        eventSeq: 0,
        events: [],
        updatedAt: Math.floor(Date.now() / 1000),
      };
      this.liveSessions.set(sessionId, live);
    }
    return live;
  }

  private pushEvent(live: LiveSessionState, type: string, summary: string): void {
    live.eventSeq += 1;
    live.events.push({
      seq: live.eventSeq,
      timestamp: new Date().toISOString(),
      type,
      summary: truncateText(summary, 400),
    });
    if (live.events.length > MAX_EVENTS_PER_SESSION) {
      live.events.shift();
    }
    live.updatedAt = Math.floor(Date.now() / 1000);
  }

  private emitSessionUpdate(sessionId: string): void {
    this.emit(`session:${sessionId}`);
    this.emit("update", { sessionId });
  }

  private handleNotification(notif: JsonRpcNotification): void {
    const params = (notif.params ?? {}) as Record<string, unknown>;
    const threadId =
      typeof params.threadId === "string"
        ? params.threadId
        : typeof (params.thread as Record<string, unknown> | undefined)?.id === "string"
          ? String((params.thread as Record<string, unknown>).id)
          : null;

    if (!threadId) return;
    const live = this.getOrCreateLive(threadId);

    switch (notif.method) {
      case "thread/started": {
        const thread = params.thread as CodexThread | undefined;
        live.loaded = true;
        live.status = thread?.status?.type ?? "idle";
        if (thread?.name) live.name = thread.name;
        if (thread?.cwd) live.cwd = thread.cwd;
        if (thread?.model) live.model = thread.model;
        this.pushEvent(live, "thread/started", `Thread started (${live.model ?? "default"})`);
        this.emitSessionUpdate(threadId);
        break;
      }
      case "thread/status/changed": {
        const status = params.status as { type?: string } | undefined;
        if (status?.type) {
          live.status = status.type;
          live.loaded = status.type !== "notLoaded";
        }
        this.pushEvent(live, "thread/status/changed", `Status -> ${live.status}`);
        this.emitSessionUpdate(threadId);
        break;
      }
      case "thread/name/updated": {
        if (typeof params.threadName === "string") {
          live.name = params.threadName;
        } else if (typeof params.name === "string") {
          live.name = params.name;
        }
        this.emitSessionUpdate(threadId);
        break;
      }
      case "thread/closed": {
        live.loaded = false;
        live.status = "notLoaded";
        live.activeTurnId = null;
        if (live.turnStatus === "inProgress") live.turnStatus = "interrupted";
        this.pushEvent(live, "thread/closed", "Thread closed");
        this.emitSessionUpdate(threadId);
        break;
      }
      case "thread/archived": {
        this.cancelIdleUnsubscribe(threadId);
        this.liveSessions.delete(threadId);
        this.store.unbindSessionFromAllRoles(threadId);
        this.emit("update", { sessionId: threadId, archived: true });
        break;
      }
      case "turn/started": {
        const turn = params.turn as CodexTurn | undefined;
        const turnId = turn?.id ?? (typeof params.turnId === "string" ? params.turnId : null);
        live.loaded = true;
        live.activeTurnId = turnId;
        if (turnId) live.lastTurnId = turnId;
        live.turnStatus = "inProgress";
        live.streamingText = "";
        live.finalAgentMessages = [];
        live.commands.clear();
        live.fileChanges.clear();
        live.diffPreview = "";
        live.error = null;
        this.pushEvent(live, "turn/started", `Turn ${turnId ?? ""} started`);
        this.emitSessionUpdate(threadId);
        break;
      }
      case "item/agentMessage/delta": {
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (delta) {
          live.streamingText += delta;
          if (live.streamingText.length > MAX_REPLY_CHARS * 2) {
            live.streamingText = live.streamingText.slice(-MAX_REPLY_CHARS);
          }
          live.updatedAt = Math.floor(Date.now() / 1000);
          this.emitSessionUpdate(threadId);
        }
        break;
      }
      case "item/started":
      case "item/completed": {
        const item = params.item as Record<string, unknown> | undefined;
        if (!item || typeof item.type !== "string") break;
        const itemId = String(item.id ?? crypto.randomUUID());

        if (item.type === "agentMessage") {
          const text = typeof item.text === "string" ? item.text : "";
          if (notif.method === "item/completed" && text) {
            live.finalAgentMessages.push(text);
            this.pushEvent(live, "agentMessage", truncateText(text, 160));
          }
        } else if (item.type === "commandExecution") {
          live.commands.set(itemId, {
            id: itemId,
            command: String(item.command ?? ""),
            cwd: String(item.cwd ?? live.cwd),
            status: String(item.status ?? (notif.method === "item/started" ? "inProgress" : "completed")),
            exitCode: typeof item.exitCode === "number" ? item.exitCode : null,
            durationMs: typeof item.durationMs === "number" ? item.durationMs : null,
            outputPreview:
              typeof item.aggregatedOutput === "string"
                ? truncateText(item.aggregatedOutput, MAX_OUTPUT_PREVIEW_CHARS)
                : undefined,
          });
          this.pushEvent(
            live,
            `command:${notif.method === "item/started" ? "start" : "done"}`,
            String(item.command ?? ""),
          );
        } else if (item.type === "fileChange") {
          const paths = extractPathsFromFileChangeItem(item);
          live.fileChanges.set(itemId, {
            id: itemId,
            status: String(item.status ?? "completed"),
            paths,
          });
          this.pushEvent(live, "fileChange", paths.join(", ") || "file change");
        } else if (item.type === "plan" && typeof item.text === "string") {
          this.pushEvent(live, "plan", truncateText(item.text, 200));
        } else if (item.type === "enteredReviewMode" || item.type === "exitedReviewMode") {
          const reviewText = typeof item.review === "string" ? item.review : "";
          if (item.type === "exitedReviewMode" && reviewText) {
            live.finalAgentMessages.push(reviewText);
          }
          this.pushEvent(live, item.type, truncateText(reviewText || item.type, 200));
        }
        this.emitSessionUpdate(threadId);
        break;
      }
      case "turn/diff/updated": {
        const diff = typeof params.diff === "string" ? params.diff : "";
        live.diffPreview = truncateText(diff, MAX_DIFF_CHARS);
        this.pushEvent(live, "turn/diff/updated", `Diff updated (${diff.length} chars)`);
        this.emitSessionUpdate(threadId);
        break;
      }
      case "turn/plan/updated": {
        const steps = Array.isArray(params.plan) ? params.plan : [];
        live.planSteps = steps.map((s: unknown) => {
          const rec = (s ?? {}) as Record<string, unknown>;
          return {
            step: String(rec.step ?? ""),
            status: String(rec.status ?? "pending"),
          };
        });
        this.pushEvent(live, "turn/plan/updated", `${live.planSteps.length} plan step(s)`);
        this.emitSessionUpdate(threadId);
        break;
      }
      case "turn/completed": {
        const turn = params.turn as CodexTurn | undefined;
        const turnId = turn?.id ?? live.activeTurnId;
        const status = (turn?.status as TurnStatus | undefined) ?? "completed";
        if (turnId) live.lastTurnId = turnId;
        live.activeTurnId = null;
        live.turnStatus =
          status === "completed" || status === "interrupted" || status === "failed"
            ? status
            : "completed";
        live.error = turn?.error?.message ?? null;
        // Also collect any finalized agentMessage items directly from the completed turn payload.
        if (Array.isArray(turn?.items) && live.finalAgentMessages.length === 0) {
          for (const item of turn.items) {
            if (item && item.type === "agentMessage" && typeof item.text === "string" && item.text) {
              live.finalAgentMessages.push(item.text);
            }
          }
        }
        this.pushEvent(live, "turn/completed", `Turn ${turnId ?? ""} ${live.turnStatus}`);
        this.emitSessionUpdate(threadId);
        this.scheduleIdleUnsubscribe(threadId);
        break;
      }
      case "error": {
        const errMsg =
          typeof params.message === "string"
            ? params.message
            : typeof (params.error as Record<string, unknown> | undefined)?.message === "string"
              ? String((params.error as Record<string, unknown>).message)
              : JSON.stringify(params);
        live.error = errMsg;
        this.pushEvent(live, "error", errMsg);
        this.emitSessionUpdate(threadId);
        break;
      }
      default:
        break;
    }
  }

  private async handleServerRequest(req: JsonRpcServerRequest): Promise<unknown> {
    const params = (req.params ?? {}) as Record<string, unknown>;

    if (req.method === "item/tool/call") {
      return this.handleDynamicToolCall(params);
    }

    if (req.method === "item/commandExecution/requestApproval") {
      const sessionId = typeof params.threadId === "string" ? params.threadId : undefined;
      const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
      const command = typeof params.command === "string" ? params.command : JSON.stringify(params);
      const resolution = await this.enqueueBlockingRequest({
        sessionId,
        turnId,
        kind: "command_approval",
        source: "app_server",
        summary: `請求核准執行指令：${truncateText(command, 160)}`,
        payload: params,
        timeoutSeconds: 600,
      });
      return { decision: (resolution.decision as string) ?? "decline" };
    }

    if (req.method === "item/fileChange/requestApproval") {
      const sessionId = typeof params.threadId === "string" ? params.threadId : undefined;
      const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
      const reason = typeof params.reason === "string" ? params.reason : "檔案變更核准";
      const resolution = await this.enqueueBlockingRequest({
        sessionId,
        turnId,
        kind: "file_change_approval",
        source: "app_server",
        summary: `請求核准檔案變更：${truncateText(reason, 160)}`,
        payload: params,
        timeoutSeconds: 600,
      });
      return { decision: (resolution.decision as string) ?? "decline" };
    }

    if (req.method === "item/tool/requestUserInput") {
      const sessionId = typeof params.threadId === "string" ? params.threadId : undefined;
      const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
      const questions = Array.isArray(params.questions)
        ? (params.questions as Array<Record<string, unknown>>)
        : [];
      const summary =
        questions.length > 0
          ? `Codex 提問：${questions.map((q) => String(q.question ?? q.header ?? q.id ?? "")).join(" / ")}`
          : "Codex 請求使用者輸入";
      const resolution = await this.enqueueBlockingRequest({
        sessionId,
        turnId,
        kind: "user_input",
        source: "app_server",
        summary: truncateText(summary, 200),
        payload: params,
        timeoutSeconds: 600,
      });
      const rawAnswers = (resolution.answers ?? {}) as Record<string, string | string[]>;
      const formatted: Record<string, { answers: string[] }> = {};
      for (const [qId, val] of Object.entries(rawAnswers)) {
        formatted[qId] = {
          answers: Array.isArray(val) ? val.map(String) : [String(val)],
        };
      }
      return { answers: formatted };
    }

    throw new JsonRpcError(-32601, `Unsupported server request method: ${req.method}`);
  }

  private async handleDynamicToolCall(
    params: Record<string, unknown>,
  ): Promise<{ contentItems: Array<{ type: "inputText"; text: string }>; success: boolean }> {
    const toolName = String(params.tool ?? "");
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
    const role = threadId ? this.store.getSessionRole(threadId) : undefined;

    try {
      let result: unknown;
      switch (toolName) {
        case "notify_orchestrator": {
          result = await this.handleCodexNotify({
            fromSessionId: threadId,
            role,
            kind: (args.kind as BridgeMessageKind) ?? "progress",
            title: String(args.title ?? "Codex 回報"),
            message: String(args.message ?? ""),
            files: Array.isArray(args.files) ? args.files.map(String) : undefined,
            suggestedNextAction:
              typeof args.suggested_next_action === "string"
                ? args.suggested_next_action
                : undefined,
            triggerAgyConversation: Boolean(args.trigger_agy_conversation),
            source: "dynamic_tool",
          });
          break;
        }
        case "ask_orchestrator": {
          result = await this.handleCodexAsk({
            fromSessionId: threadId,
            turnId,
            role,
            question: String(args.question ?? ""),
            context: typeof args.context === "string" ? args.context : undefined,
            options: Array.isArray(args.options) ? args.options.map(String) : undefined,
            waitSeconds: typeof args.wait_seconds === "number" ? args.wait_seconds : 120,
            source: "dynamic_tool",
          });
          break;
        }
        case "pull_orchestrator_reply": {
          result = this.handleCodexPullReply(
            typeof args.request_id === "string" ? args.request_id : undefined,
            threadId,
          );
          break;
        }
        case "list_bridge_sessions": {
          const sessions = await this.listSessions({ limit: 20 });
          result = {
            roleBindings: this.store.readState().roleBindings,
            sessions: sessions.map((s) => ({
              sessionId: s.sessionId,
              shortId: s.shortId,
              role: s.role,
              name: s.name,
              status: s.status,
              turnStatus: s.turnStatus,
              cwd: s.cwd,
              model: s.model,
            })),
          };
          break;
        }
        case "get_session_context": {
          if (!this.dynamicDelegate) {
            throw new Error("Bridge context delegate not initialized.");
          }
          result = await this.dynamicDelegate.getSessionContext(
            String(args.session_ref ?? ""),
            typeof args.turn_limit === "number" ? args.turn_limit : 6,
          );
          break;
        }
        case "list_agy_conversations": {
          if (!this.dynamicDelegate) {
            throw new Error("Bridge context delegate not initialized.");
          }
          result = await this.dynamicDelegate.listAgyConversations({
            limit: typeof args.limit === "number" ? args.limit : 15,
            searchTerm: typeof args.search_term === "string" ? args.search_term : undefined,
          });
          break;
        }
        case "list_claude_sessions": {
          if (!this.dynamicDelegate?.listClaudeSessions) {
            throw new Error("Bridge Claude session delegate not initialized.");
          }
          result = await this.dynamicDelegate.listClaudeSessions({
            limit: typeof args.limit === "number" ? args.limit : 20,
            searchTerm: typeof args.search_term === "string" ? args.search_term : undefined,
          });
          break;
        }
        case "handoff_session": {
          if (!this.dynamicDelegate) {
            throw new Error("Bridge handoff delegate not initialized.");
          }
          result = await this.dynamicDelegate.handoffSession({
            sourceSession: String(args.source_session ?? ""),
            action: (args.action as "handoff" | "resume" | "review") ?? "handoff",
            targetPlatform: args.target_platform as "codex" | "agy" | "claude" | undefined,
            targetSession: typeof args.target_session === "string" ? args.target_session : undefined,
            targetRole: args.target_role as SessionRole | undefined,
            instructions: typeof args.instructions === "string" ? args.instructions : undefined,
            createNew: typeof args.create_new === "boolean" ? args.create_new : undefined,
            model: typeof args.model === "string" ? args.model : undefined,
            effort: args.effort as ReasoningEffort | undefined,
          });
          break;
        }
        case "archive_session": {
          result = await this.archiveSession({
            sessionId: typeof args.session_id === "string" ? args.session_id : undefined,
            role: args.role as SessionRole | undefined,
          });
          break;
        }
        case "unarchive_session": {
          result = await this.unarchiveSession({
            sessionId: String(args.session_id ?? ""),
            bindRole: args.bind_role as SessionRole | undefined,
          });
          break;
        }
        case "send_peer_message": {
          if (!this.dynamicDelegate) throw new Error("Bridge peer delegate not initialized.");
          result = await this.dynamicDelegate.sendPeerMessage({
            fromSession:
              typeof args.from_session === "string"
                ? args.from_session
                : threadId
                  ? `codex:${threadId}`
                  : undefined,
            to: String(args.to ?? ""),
            title: String(args.title ?? ""),
            message: String(args.message ?? ""),
            kind: typeof args.kind === "string" ? args.kind : "message",
            priority: typeof args.priority === "string" ? args.priority : "normal",
            workflowId: typeof args.workflow_id === "string" ? args.workflow_id : undefined,
            taskId: typeof args.task_id === "string" ? args.task_id : undefined,
            files: Array.isArray(args.files) ? args.files.map(String) : undefined,
            replyToId: typeof args.reply_to_id === "string" ? args.reply_to_id : undefined,
            requiresReply: typeof args.requires_reply === "boolean" ? args.requires_reply : undefined,
            deliverLive: typeof args.deliver_live === "boolean" ? args.deliver_live : true,
            cwd: typeof args.cwd === "string" ? args.cwd : undefined,
            model: typeof args.model === "string" ? args.model : undefined,
            effort: args.effort as ReasoningEffort | undefined,
            sandbox: args.sandbox as SandboxMode | undefined,
          });
          break;
        }
        case "get_peer_messages": {
          if (!this.dynamicDelegate) throw new Error("Bridge peer delegate not initialized.");
          result = await this.dynamicDelegate.getPeerMessages({
            sessionRef:
              typeof args.session_ref === "string"
                ? args.session_ref
                : threadId
                  ? `codex:${threadId}`
                  : "all",
            workflowId: typeof args.workflow_id === "string" ? args.workflow_id : undefined,
            unreadOnly: typeof args.unread_only === "boolean" ? args.unread_only : undefined,
            sinceSeq: typeof args.since_seq === "number" ? args.since_seq : undefined,
            ackUpToSeq: typeof args.ack_up_to_seq === "number" ? args.ack_up_to_seq : undefined,
            waitSeconds: typeof args.wait_seconds === "number" ? args.wait_seconds : 0,
            limit: typeof args.limit === "number" ? args.limit : 30,
          });
          break;
        }
        case "create_workflow": {
          if (!this.dynamicDelegate) throw new Error("Bridge workflow delegate not initialized.");
          result = await this.dynamicDelegate.createWorkflow({
            title: String(args.title ?? ""),
            goal: String(args.goal ?? ""),
            template: typeof args.template === "string" ? args.template : undefined,
            cwd: typeof args.cwd === "string" ? args.cwd : undefined,
            owner:
              typeof args.owner === "string"
                ? args.owner
                : threadId
                  ? `codex:${threadId}`
                  : undefined,
            participants: Array.isArray(args.participants)
              ? args.participants.map(String)
              : undefined,
            tasks: Array.isArray(args.tasks) ? args.tasks : undefined,
          });
          break;
        }
        case "get_workflow": {
          if (!this.dynamicDelegate) throw new Error("Bridge workflow delegate not initialized.");
          result = await this.dynamicDelegate.getWorkflow({
            workflowId: typeof args.workflow_id === "string" ? args.workflow_id : undefined,
            includeArchived: typeof args.include_archived === "boolean" ? args.include_archived : false,
          });
          break;
        }
        case "update_workflow_task": {
          if (!this.dynamicDelegate) throw new Error("Bridge workflow delegate not initialized.");
          result = await this.dynamicDelegate.updateWorkflowTask({
            workflowId: String(args.workflow_id ?? ""),
            taskId: String(args.task_id ?? ""),
            status: typeof args.status === "string" ? args.status : undefined,
            progressPct: typeof args.progress_pct === "number" ? args.progress_pct : undefined,
            progressNote: typeof args.progress_note === "string" ? args.progress_note : undefined,
            resultSummary: typeof args.result_summary === "string" ? args.result_summary : undefined,
            files: Array.isArray(args.files) ? args.files.map(String) : undefined,
            artifacts: Array.isArray(args.artifacts) ? args.artifacts.map(String) : undefined,
            assignee: typeof args.assignee === "string" ? args.assignee : undefined,
            updatedBy: threadId ? `codex:${threadId}` : undefined,
          });
          break;
        }
        case "dispatch_workflow_task": {
          if (!this.dynamicDelegate) throw new Error("Bridge workflow delegate not initialized.");
          result = await this.dynamicDelegate.dispatchWorkflowTask({
            workflowId: String(args.workflow_id ?? ""),
            taskId: String(args.task_id ?? ""),
            target: typeof args.target === "string" ? args.target : undefined,
            instructions: typeof args.instructions === "string" ? args.instructions : undefined,
            model: typeof args.model === "string" ? args.model : undefined,
            effort: args.effort as ReasoningEffort | undefined,
            force: typeof args.force === "boolean" ? args.force : false,
            dispatchedBy: threadId ? `codex:${threadId}` : undefined,
          });
          break;
        }
        default:
          return {
            contentItems: [{ type: "inputText", text: JSON.stringify({ error: `Unknown dynamic tool: ${toolName}` }) }],
            success: false,
          };
      }

      return {
        contentItems: [{ type: "inputText", text: JSON.stringify(result) }],
        success: true,
      };
    } catch (err) {
      return {
        contentItems: [
          {
            type: "inputText",
            text: JSON.stringify({
              error: err instanceof Error ? err.message : String(err),
            }),
          },
        ],
        success: false,
      };
    }
  }

  public async handleCodexNotify(input: CodexNotifyInput): Promise<{
    ok: boolean;
    messageId: string;
    seq: number;
    agyConversation?: { created: boolean; conversationId?: string; error?: string };
  }> {
    const resolvedRole =
      input.role ?? (input.fromSessionId ? this.store.getSessionRole(input.fromSessionId) : undefined);
    const msg = this.store.appendMessage({
      direction: "codex_to_agy",
      source: input.source ?? "reverse_mcp",
      fromSessionId: input.fromSessionId,
      role: resolvedRole,
      kind: input.kind ?? "progress",
      title: input.title,
      message: input.message,
      files: input.files,
      suggestedNextAction: input.suggestedNextAction,
    });

    if (input.fromSessionId) {
      const live = this.liveSessions.get(input.fromSessionId);
      if (live) {
        this.pushEvent(live, "codex_notify", `[${msg.kind}] ${msg.title}`);
      }
      this.emitSessionUpdate(input.fromSessionId);
    } else {
      this.emit("update", { messageId: msg.id });
    }

    let agyConversation: { created: boolean; conversationId?: string; error?: string } | undefined;
    if (input.triggerAgyConversation) {
      agyConversation = await triggerAgyConversation(
        {
          title: `[Codex ${resolvedRole ? getRoleLabel(resolvedRole) : "回報"}] ${input.title}`,
          promptText: [
            `收到來自 Codex 的主動回報（${msg.kind}）：`,
            `標題：${input.title}`,
            input.fromSessionId ? `Codex 會話 ID：${input.fromSessionId}` : "",
            input.files?.length ? `相關檔案：${input.files.join(", ")}` : "",
            "",
            input.message,
            input.suggestedNextAction ? `\n建議下一步：${input.suggestedNextAction}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
          tags: ["hoshi-flow", resolvedRole ?? "general"],
          cwd: this.defaultCwd,
        },
        process.env,
        this.store,
      );
    }

    return {
      ok: true,
      messageId: msg.id,
      seq: msg.seq,
      agyConversation,
    };
  }

  public async handleCodexAsk(input: CodexAskInput): Promise<{
    answered: boolean;
    timedOut?: boolean;
    requestId: string;
    reply?: string;
    resolution?: Record<string, unknown>;
    hint?: string;
  }> {
    const waitSec = Math.max(0, Math.min(input.waitSeconds ?? 120, 300));
    const resolvedRole =
      input.role ?? (input.fromSessionId ? this.store.getSessionRole(input.fromSessionId) : undefined);

    const requestId = `req_${crypto.randomUUID()}`;
    const pending: PendingRequest = {
      requestId,
      sessionId: input.fromSessionId,
      turnId: input.turnId,
      role: resolvedRole,
      kind: "orchestrator_question",
      source: input.source ?? "reverse_mcp",
      summary: truncateText(input.question, 220),
      payload: {
        question: input.question,
        context: input.context ?? null,
        options: input.options ?? null,
      },
      createdAt: new Date().toISOString(),
      status: "pending",
    };

    this.store.savePendingQuestion(pending);
    this.store.appendMessage({
      direction: "codex_to_agy",
      source: input.source ?? "reverse_mcp",
      fromSessionId: input.fromSessionId,
      role: resolvedRole,
      kind: "question",
      title: truncateText(input.question, 100),
      message: [
        input.question,
        input.context ? `\n背景：${input.context}` : "",
        input.options?.length ? `\n選項：\n- ${input.options.join("\n- ")}` : "",
      ]
        .filter(Boolean)
        .join(""),
      requestId,
    });

    const emitAskUpdate = () => {
      if (input.fromSessionId) {
        const live = this.liveSessions.get(input.fromSessionId);
        if (live) {
          this.pushEvent(live, "ask_orchestrator", input.question);
        }
        this.emitSessionUpdate(input.fromSessionId);
      } else {
        this.emit("update", { requestId });
      }
    };

    if (waitSec === 0) {
      emitAskUpdate();
      return {
        answered: false,
        timedOut: false,
        requestId,
        hint: "Question queued. Call pull_orchestrator_reply with this requestId to check for the answer.",
      };
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.activePending.delete(requestId);
        // Keep status as pending in StateStore so Gemini can still answer later and Codex can pull it.
        resolve({
          answered: false,
          timedOut: true,
          requestId,
          hint: "Timed out waiting for orchestrator reply. Call pull_orchestrator_reply(request_id) later.",
        });
      }, waitSec * 1000);
      timer.unref();

      this.activePending.set(requestId, {
        request: pending,
        timer,
        resolve: (resolution) => {
          clearTimeout(timer);
          this.activePending.delete(requestId);
          resolve({
            answered: true,
            requestId,
            reply: typeof resolution.reply === "string" ? resolution.reply : JSON.stringify(resolution),
            resolution,
          });
        },
        reject: () => {
          clearTimeout(timer);
          this.activePending.delete(requestId);
          resolve({
            answered: false,
            timedOut: true,
            requestId,
          });
        },
      });

      // Notify waiters only after activePending contains the live resolver.
      emitAskUpdate();
    });
  }

  public handleCodexPullReply(requestId?: string, sessionId?: string): Record<string, unknown> {
    if (requestId) {
      const stored = this.store.getPendingQuestion(requestId);
      if (!stored) {
        return { found: false, requestId };
      }
      return {
        found: true,
        requestId: stored.requestId,
        status: stored.status,
        answered: stored.status === "resolved",
        reply:
          stored.resolution && typeof stored.resolution.reply === "string"
            ? stored.resolution.reply
            : undefined,
        resolution: stored.resolution,
        resolvedAt: stored.resolvedAt,
      };
    }

    const { messages } = this.store.listMessages({
      sessionId,
      limit: 20,
    });
    const replies = messages.filter((m) => m.direction === "agy_to_codex");
    const pendingQuestions = this.store
      .listPendingQuestions(false)
      .filter((q) => !sessionId || q.sessionId === sessionId)
      .slice(-10);

    return {
      replies,
      questions: pendingQuestions.map((q) => ({
        requestId: q.requestId,
        status: q.status,
        summary: q.summary,
        resolution: q.resolution,
      })),
    };
  }

  private enqueueBlockingRequest(opts: {
    sessionId?: string;
    turnId?: string;
    kind: PendingRequest["kind"];
    source: PendingRequest["source"];
    summary: string;
    payload: Record<string, unknown>;
    timeoutSeconds: number;
  }): Promise<Record<string, unknown>> {
    const requestId = `req_${crypto.randomUUID()}`;
    const role = opts.sessionId ? this.store.getSessionRole(opts.sessionId) : undefined;
    const pending: PendingRequest = {
      requestId,
      sessionId: opts.sessionId,
      turnId: opts.turnId,
      role,
      kind: opts.kind,
      source: opts.source,
      summary: opts.summary,
      payload: opts.payload,
      createdAt: new Date().toISOString(),
      status: "pending",
    };

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.activePending.delete(requestId);
        pending.status = "timed_out";
        resolve({ decision: "decline", answers: {}, timedOut: true });
      }, opts.timeoutSeconds * 1000);
      timer.unref();

      this.activePending.set(requestId, {
        request: pending,
        timer,
        resolve: (resolution) => {
          clearTimeout(timer);
          this.activePending.delete(requestId);
          pending.status = "resolved";
          pending.resolution = resolution;
          pending.resolvedAt = new Date().toISOString();
          resolve(resolution);
        },
        reject: (err) => {
          clearTimeout(timer);
          this.activePending.delete(requestId);
          reject(err);
        },
      });

      // Notify waiters only after activePending holds this request.
      if (opts.sessionId) {
        const live = this.getOrCreateLive(opts.sessionId);
        this.pushEvent(live, opts.kind, opts.summary);
        this.emitSessionUpdate(opts.sessionId);
      } else {
        this.emit("update", { requestId });
      }
    });
  }

  public listPendingRequests(sessionId?: string): PendingRequest[] {
    this.store.expireStalePendingQuestions();
    const map = new Map<string, PendingRequest>();
    for (const stored of this.store.listPendingQuestions(true)) {
      map.set(stored.requestId, stored);
    }
    for (const entry of this.activePending.values()) {
      if (entry.request.status === "pending") {
        map.set(entry.request.requestId, entry.request);
      }
    }
    const all = Array.from(map.values()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return sessionId ? all.filter((r) => r.sessionId === sessionId) : all;
  }

  public respondCodexRequest(input: RespondRequestInput): {
    ok: boolean;
    requestId: string;
    kind?: PendingRequest["kind"];
    deliveredLive: boolean;
    message?: string;
  } {
    const resolution: Record<string, unknown> = {};
    if (input.decision !== undefined) resolution.decision = input.decision;
    if (input.answers !== undefined) resolution.answers = input.answers;
    if (input.reply !== undefined) resolution.reply = input.reply;
    if (input.success !== undefined) resolution.success = input.success;

    const liveEntry = this.activePending.get(input.requestId);
    const isCancelOnly =
      !liveEntry &&
      (input.decision === "cancel" || input.decision === "decline") &&
      !input.reply;
    const stored = this.store.updatePendingQuestion(
      input.requestId,
      isCancelOnly ? "timed_out" : "resolved",
      isCancelOnly ? { ...resolution, dismissed: true } : resolution,
    );

    if (!liveEntry && !stored) {
      return {
        ok: false,
        requestId: input.requestId,
        deliveredLive: false,
        message: `Pending request "${input.requestId}" not found or already resolved.`,
      };
    }

    const reqMeta = liveEntry?.request ?? stored!;
    if (!isCancelOnly) {
      this.store.appendMessage({
        direction: "agy_to_codex",
        source: "orchestrator",
        fromSessionId: reqMeta.sessionId,
        role: reqMeta.role,
        kind: "reply",
        title: `已回覆請求 ${input.requestId.slice(0, 12)}`,
        message:
          input.reply ??
          (input.decision ? `核准決定：${input.decision}` : JSON.stringify(input.answers ?? resolution)),
        requestId: input.requestId,
      });
    }

    if (liveEntry) {
      liveEntry.resolve(resolution);
      if (reqMeta.sessionId) {
        this.emitSessionUpdate(reqMeta.sessionId);
      }
      return {
        ok: true,
        requestId: input.requestId,
        kind: reqMeta.kind,
        deliveredLive: true,
      };
    }

    return {
      ok: true,
      requestId: input.requestId,
      kind: stored!.kind,
      deliveredLive: false,
      message: "Stored resolution for Codex pull_orchestrator_reply.",
    };
  }

  public setDynamicBridgeDelegate(delegate: DynamicBridgeDelegate): void {
    this.dynamicDelegate = delegate;
  }

  private cancelIdleUnsubscribe(threadId: string): void {
    const existing = this.idleTimers.get(threadId);
    if (existing) {
      clearTimeout(existing);
      this.idleTimers.delete(threadId);
    }
  }

  private scheduleIdleUnsubscribe(threadId: string): void {
    if (this.idleUnsubscribeMs < 0) return;
    this.cancelIdleUnsubscribe(threadId);
    const timer = setTimeout(() => {
      this.idleTimers.delete(threadId);
      const live = this.liveSessions.get(threadId);
      if (!live || live.ephemeral || !live.loaded || live.turnStatus === "inProgress") return;
      if (this.listPendingRequests(threadId).length > 0) return;

      // Release Codex thread writer lock so Codex Desktop can archive or continue the thread.
      void this.client
        .threadUnsubscribe(threadId)
        .then(() => {
          live.loaded = false;
          live.status = "notLoaded";
          this.pushEvent(live, "thread/unsubscribe", "Released writer lock while idle");
          this.emitSessionUpdate(threadId);
        })
        .catch(() => {
          // Best-effort release; thread may already be unloaded or ephemeral.
        });
    }, this.idleUnsubscribeMs);
    timer.unref();
    this.idleTimers.set(threadId, timer);
  }

  public resolveTargetSessionId(sessionId?: string, role?: SessionRole): string | undefined {
    if (sessionId?.trim()) return sessionId.trim();
    if (role) return this.store.getRoleBinding(role);
    return undefined;
  }

  public async resolveCodexThreadRef(ref: string): Promise<{
    threadId: string;
    archived: boolean;
    thread?: CodexThread;
  }> {
    const raw = ref.trim();
    if (!raw) {
      throw new Error("Session reference cannot be empty.");
    }
    if (isSessionRole(raw)) {
      const bound = this.store.getRoleBinding(raw);
      if (!bound) {
        throw new Error(`No Codex session is currently bound to role "${raw}".`);
      }
      return { threadId: bound, archived: false };
    }

    const cleaned = raw.replace(/^codex:/i, "").trim();
    const lower = cleaned.toLowerCase();

    // Direct hit in live sessions
    for (const live of this.liveSessions.values()) {
      if (live.sessionId.toLowerCase() === lower) {
        return { threadId: live.sessionId, archived: false };
      }
    }

    // A failed lookup can fall back to another source. A rejected dispatch
    // must stay rejected, not turn into "not found" and get queued for wake.
    const emptyList = (err: unknown) => {
      if (err instanceof CodexAuthChangedError) throw err;
      return { data: [] as CodexThread[] };
    };
    // Query active and archived Codex threads (fast indexed state DB lookup)
    const [activeRes, archivedRes] = await Promise.all([
      this.client
        .threadList({ limit: 100, archived: false, sourceKinds: INTERACTIVE_SOURCE_KINDS, useStateDbOnly: true })
        .catch(emptyList),
      this.client
        .threadList({ limit: 100, archived: true, sourceKinds: INTERACTIVE_SOURCE_KINDS, useStateDbOnly: true })
        .catch(emptyList),
    ]);

    const exactActive = (activeRes.data ?? []).find((t) => t.id.toLowerCase() === lower);
    if (exactActive) return { threadId: exactActive.id, archived: false, thread: exactActive };

    const exactArchived = (archivedRes.data ?? []).find((t) => t.id.toLowerCase() === lower);
    if (exactArchived) return { threadId: exactArchived.id, archived: true, thread: exactArchived };

    // Prefix lookup (>= 6 characters)
    if (lower.length >= 6) {
      const matches = new Map<string, { threadId: string; archived: boolean; thread?: CodexThread }>();
      for (const live of this.liveSessions.values()) {
        if (live.sessionId.toLowerCase().startsWith(lower)) {
          matches.set(live.sessionId, { threadId: live.sessionId, archived: false });
        }
      }
      for (const t of activeRes.data ?? []) {
        if (t.id.toLowerCase().startsWith(lower)) {
          matches.set(t.id, { threadId: t.id, archived: false, thread: t });
        }
      }
      for (const t of archivedRes.data ?? []) {
        if (t.id.toLowerCase().startsWith(lower) && !matches.has(t.id)) {
          matches.set(t.id, { threadId: t.id, archived: true, thread: t });
        }
      }
      if (matches.size === 1) {
        return Array.from(matches.values())[0];
      }
      if (matches.size > 1) {
        throw new Error(
          `Codex session prefix "${ref}" is ambiguous (${Array.from(matches.keys()).slice(0, 5).join(", ")}). Provide more characters.`,
        );
      }
    }

    // Fallback: if caller passed a full UUID not in the first 100 list page, verify via thread/read.
    if (/^[0-9a-f-]{32,}$/i.test(cleaned)) {
      const readRes = await this.client.threadRead(cleaned, false).catch((err) => {
        if (err instanceof CodexAuthChangedError) throw err;
        return null;
      });
      if (readRes?.thread?.id) {
        return { threadId: readRes.thread.id, archived: false, thread: readRes.thread };
      }
    }

    throw new Error(`Codex session "${ref}" not found.`);
  }

  public async archiveSession(opts: {
    sessionId?: string;
    role?: SessionRole;
  }): Promise<{
    ok: boolean;
    sessionId: string;
    archived: boolean;
    unboundRoles: SessionRole[];
    dismissedPendingCount: number;
    markedInboxReadCount: number;
  }> {
    const rawRef = this.resolveTargetSessionId(opts.sessionId, opts.role);
    if (!rawRef) {
      throw new Error("Either session_id or role with a bound session is required to archive.");
    }
    const resolved = await this.resolveCodexThreadRef(rawRef);
    const threadId = resolved.threadId;

    const live = this.liveSessions.get(threadId);
    if (live?.turnStatus === "inProgress") {
      throw new Error(
        `Session "${threadId}" is currently running a turn. Call interrupt_session first before archiving.`,
      );
    }

    this.cancelIdleUnsubscribe(threadId);
    await this.client.threadUnsubscribe(threadId).catch(() => undefined);
    if (live) {
      live.loaded = false;
      live.status = "notLoaded";
    }

    await this.client.threadArchive(threadId);
    const unboundRoles = this.store.unbindSessionFromAllRoles(threadId);
    const dismissedPendingCount = this.store.dismissPendingQuestionsForSession(
      threadId,
      "session_archived",
    );
    const markedInboxReadCount = this.store.markSessionMessagesRead(threadId);
    this.liveSessions.delete(threadId);
    this.emit("update", { sessionId: threadId, archived: true });

    return {
      ok: true,
      sessionId: threadId,
      archived: true,
      unboundRoles,
      dismissedPendingCount,
      markedInboxReadCount,
    };
  }

  public async unarchiveSession(opts: {
    sessionId: string;
    bindRole?: SessionRole;
  }): Promise<{
    ok: boolean;
    sessionId: string;
    archived: boolean;
    role?: SessionRole;
  }> {
    const resolved = await this.resolveCodexThreadRef(opts.sessionId);
    const threadId = resolved.threadId;
    await this.client.threadUnarchive(threadId);
    if (opts.bindRole && isSessionRole(opts.bindRole)) {
      this.store.bindRole(opts.bindRole, threadId);
    }
    this.emit("update", { sessionId: threadId, archived: false });
    return {
      ok: true,
      sessionId: threadId,
      archived: false,
      role: opts.bindRole,
    };
  }

  public async listSessions(opts: ListSessionsOptions = {}): Promise<BridgeSessionMeta[]> {
    const state = this.store.readState();
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
    const sourceKinds: ThreadSourceKind[] = opts.includeSubAgents
      ? [
          "cli",
          "vscode",
          "exec",
          "appServer",
          "subAgent",
          "subAgentReview",
          "subAgentCompact",
          "subAgentThreadSpawn",
          "subAgentOther",
          "unknown",
        ]
      : INTERACTIVE_SOURCE_KINDS;

    const loadedSet = new Set<string>();
    const merged = new Map<string, BridgeSessionMeta>();

    const [activeRes, archivedRes, loadedRes] = await Promise.all([
      this.client.threadList({
        limit,
        archived: false,
        cwd: opts.cwd,
        searchTerm: opts.searchTerm,
        sourceKinds,
        useStateDbOnly: true,
      }),
      opts.includeArchived
        ? this.client.threadList({
            limit,
            archived: true,
            cwd: opts.cwd,
            searchTerm: opts.searchTerm,
            sourceKinds,
            useStateDbOnly: true,
          })
        : Promise.resolve({ data: [] as CodexThread[], nextCursor: null }),
      this.client.threadLoadedList().catch(() => ({ data: [] as string[], nextCursor: null })),
    ]);

    for (const id of loadedRes.data ?? []) {
      loadedSet.add(id);
    }

    const pendingAll = this.listPendingRequests();
    const pendingCountBySession = new Map<string, number>();
    for (const req of pendingAll) {
      if (req.sessionId) {
        pendingCountBySession.set(req.sessionId, (pendingCountBySession.get(req.sessionId) ?? 0) + 1);
      }
    }

    const unreadCountBySession = new Map<string, number>();
    for (const msg of state.inbox) {
      if (!msg.read && msg.fromSessionId) {
        unreadCountBySession.set(
          msg.fromSessionId,
          (unreadCountBySession.get(msg.fromSessionId) ?? 0) + 1,
        );
      }
    }

    const codexHome = this.client.initializeResult?.codexHome || undefined;
    const nowSec = Math.floor(Date.now() / 1000);
    let externalProbeCount = 0;

    const addThread = (t: CodexThread, archived: boolean) => {
      const live = this.liveSessions.get(t.id);
      const role = this.store.getSessionRole(t.id);
      const isRoleBound = Boolean(role && state.roleBindings[role] === t.id);
      const isLoaded = loadedSet.has(t.id) || Boolean(live?.loaded);

      // When a thread is not loaded in our own App Server, check rollout tail for recent threads
      // so turns actively running in an external client (e.g., Codex Desktop) are not mislabeled as idle/unlocked.
      let externalWriter = false;
      let externalTurnId: string | null = null;
      let externallyInProgress = false;
      if (
        !isLoaded &&
        !archived &&
        externalProbeCount < limit &&
        (Boolean(t.path) || (t.updatedAt ?? 0) >= nowSec - 900)
      ) {
        externalProbeCount += 1;
        const ext = inspectCodexExternalTurn({
          threadId: t.id,
          rolloutPath: t.path,
          codexHome,
        });
        if (ext.externallyInProgress) {
          externalWriter = true;
          externallyInProgress = true;
          externalTurnId = ext.turnId;
        } else if (t.status?.type === "active") {
          externalWriter = true;
        }
      }

      const replyPreview = live
        ? truncateText(
            live.finalAgentMessages.at(-1) || live.streamingText || t.preview || "",
            180,
          )
        : truncateText(t.preview || "", 180);

      merged.set(t.id, {
        sessionId: t.id,
        shortId: t.id.slice(0, 8),
        role,
        roleLabel: getRoleLabel(role),
        isRoleBound,
        handoffFrom: state.sessionRoles[t.id]?.handoffFrom,
        name: live?.name ?? t.name ?? state.sessionRoles[t.id]?.customName ?? null,
        preview: truncateText(t.preview || "", 200),
        cwd: live?.cwd ?? t.cwd ?? this.defaultCwd,
        model: live?.model ?? t.model ?? null,
        effort: live?.effort ?? null,
        sandbox: state.sessionRoles[t.id]?.sandbox ?? null,
        status: live?.loaded
          ? live.status
          : externallyInProgress
            ? "externalActive"
            : t.status?.type ?? "notLoaded",
        turnStatus: live?.turnStatus ?? (externallyInProgress ? "inProgress" : "idle"),
        activeTurnId: live?.activeTurnId ?? externalTurnId,
        lastTurnId: live?.lastTurnId ?? externalTurnId,
        lastReplyPreview: replyPreview,
        updatedAt: Math.max(t.updatedAt ?? 0, live?.updatedAt ?? 0),
        createdAt: t.createdAt,
        source: formatThreadSource(t.source),
        archived,
        loaded: isLoaded,
        externalWriter: externalWriter || undefined,
        pendingRequestCount: pendingCountBySession.get(t.id) ?? 0,
        unreadInboxCount: unreadCountBySession.get(t.id) ?? 0,
      });
    };

    for (const t of activeRes.data ?? []) addThread(t, false);
    for (const t of archivedRes.data ?? []) {
      if (!merged.has(t.id)) addThread(t, true);
    }

    // Include ephemeral or brand-new/active live sessions that haven't materialized in SQLite yet.
    // Once a persisted thread is unloaded and idle, rely on SQLite so external archives disappear immediately.
    for (const live of this.liveSessions.values()) {
      if (!merged.has(live.sessionId) && (live.ephemeral || live.loaded || live.turnStatus === "inProgress")) {
        const role = this.store.getSessionRole(live.sessionId);
        const isRoleBound = Boolean(role && state.roleBindings[role] === live.sessionId);
        merged.set(live.sessionId, {
          sessionId: live.sessionId,
          shortId: live.sessionId.slice(0, 8),
          role,
          roleLabel: getRoleLabel(role),
          isRoleBound,
          handoffFrom: state.sessionRoles[live.sessionId]?.handoffFrom,
          name: live.name ?? state.sessionRoles[live.sessionId]?.customName ?? null,
          preview: truncateText(live.finalAgentMessages.at(-1) || live.streamingText || "", 200),
          cwd: live.cwd,
          model: live.model,
          effort: live.effort,
          sandbox: state.sessionRoles[live.sessionId]?.sandbox ?? null,
          status: live.status,
          turnStatus: live.turnStatus,
          activeTurnId: live.activeTurnId,
          lastTurnId: live.lastTurnId,
          lastReplyPreview: truncateText(
            live.finalAgentMessages.at(-1) || live.streamingText || "",
            180,
          ),
          updatedAt: live.updatedAt,
          source: "appServer",
          archived: false,
          loaded: live.loaded,
          pendingRequestCount: pendingCountBySession.get(live.sessionId) ?? 0,
          unreadInboxCount: unreadCountBySession.get(live.sessionId) ?? 0,
        });
      }
    }

    let list = Array.from(merged.values());
    if (opts.role && opts.role !== "all") {
      list = list.filter((s) => s.role === opts.role);
    }

    list.sort((a, b) => {
      // Bound active sessions first, then recency.
      if (a.turnStatus === "inProgress" && b.turnStatus !== "inProgress") return -1;
      if (b.turnStatus === "inProgress" && a.turnStatus !== "inProgress") return 1;
      if (a.isRoleBound && !b.isRoleBound) return -1;
      if (b.isRoleBound && !a.isRoleBound) return 1;
      return b.updatedAt - a.updatedAt;
    });

    return list.slice(0, limit);
  }

  public readonly hasActiveWork = () => this.activePending.size > 0 ||
    Array.from(this.liveSessions.values()).some((live) => live.turnStatus === "inProgress");

  /** Refresh an idle bridge even before the next dispatch. A failed probe
   * never disables the mandatory login check in sendMessage. */
  public async syncLogin(): Promise<void> {
    if (!this.client.isConnected || this.hasActiveWork()) return;
    await this.client.withCurrentLogin(this.hasActiveWork, async () => undefined);
  }

  public async sendMessage(opts: SendMessageOptions): Promise<SendMessageResult> {
    return this.client.withCurrentLogin(this.hasActiveWork, () => this.dispatchMessage(opts));
  }

  private async dispatchMessage(opts: SendMessageOptions): Promise<SendMessageResult> {
    const mode: SendMode = opts.mode ?? "auto";
    const effectiveRole: SessionRole | undefined =
      opts.role ?? (mode === "review" ? "review" : undefined);

    const persistedState = this.store.readState();
    const roleConfig = resolveRoleConfig(
      effectiveRole,
      {
        model: opts.model,
        effort: opts.effort,
        sandbox: opts.sandbox,
        approvalPolicy: opts.approvalPolicy,
        approvalsReviewer: opts.approvalsReviewer,
      },
      {
        modelDefaultEfforts: persistedState.modelDefaultEfforts,
        roleDefaults: persistedState.roleDefaults,
      },
    );

    const cwd = opts.cwd ?? this.defaultCwd;
    let targetId: string | undefined;
    let targetWasArchived = false;
    if (mode !== "start") {
      if (opts.sessionId?.trim()) {
        const resolved = await this.resolveCodexThreadRef(opts.sessionId);
        targetId = resolved.threadId;
        targetWasArchived = resolved.archived;
      } else if (effectiveRole && !opts.ephemeral) {
        targetId = this.store.getRoleBinding(effectiveRole);
      }
    }

    if (targetId) {
      this.cancelIdleUnsubscribe(targetId);
    }

    if (mode === "steer") {
      if (!targetId) {
        throw new Error("steer mode requires an existing session_id or a role with an active bound session.");
      }
      const live = this.liveSessions.get(targetId);
      if (!live?.activeTurnId) {
        throw new Error(`Session "${targetId}" does not currently have an active turn to steer.`);
      }
      const steered = await this.client.turnSteer({
        threadId: targetId,
        expectedTurnId: live.activeTurnId,
        text: opts.message,
      });
      this.pushEvent(live, "turn/steer", truncateText(opts.message, 160));
      const reply =
        opts.waitSeconds && opts.waitSeconds > 0
          ? await this.getReply({ sessionId: targetId, waitSeconds: opts.waitSeconds })
          : undefined;
      return {
        sessionId: targetId,
        role: effectiveRole ?? this.store.getSessionRole(targetId),
        action: "steered",
        turnId: steered.turnId,
        status: reply?.turnStatus ?? "inProgress",
        model: live.model ?? undefined,
        effort: live.effort ?? roleConfig.effort,
        reply,
      };
    }

    // Auto-steer if target already has an active in-progress turn.
    if (mode === "auto" && targetId) {
      const existingLive = this.liveSessions.get(targetId);
      if (existingLive?.activeTurnId && existingLive.turnStatus === "inProgress") {
        try {
          const steered = await this.client.turnSteer({
            threadId: targetId,
            expectedTurnId: existingLive.activeTurnId,
            text: opts.message,
          });
          this.pushEvent(existingLive, "turn/steer", truncateText(opts.message, 160));
          const reply =
            opts.waitSeconds && opts.waitSeconds > 0
              ? await this.getReply({ sessionId: targetId, waitSeconds: opts.waitSeconds })
              : undefined;
          return {
            sessionId: targetId,
            role: effectiveRole ?? this.store.getSessionRole(targetId),
            action: "steered",
            turnId: steered.turnId,
            status: reply?.turnStatus ?? "inProgress",
            model: existingLive.model ?? undefined,
            effort: existingLive.effort ?? roleConfig.effort,
            reply,
          };
        } catch (err) {
          if (err instanceof CodexAuthChangedError) throw err;
          // Turn likely finished between check and steer; fall through to start a new turn.
          existingLive.activeTurnId = null;
        }
      }
    }

    const creatingThread = !targetId;
    let action: SendMessageResult["action"] = "started";

    if (!targetId) {
      const started = await this.client.threadStart({
        model: roleConfig.model,
        cwd,
        sandbox: roleConfig.sandbox,
        approvalPolicy: roleConfig.approvalPolicy,
        approvalsReviewer: roleConfig.approvalsReviewer,
        developerInstructions: roleConfig.developerInstructions,
        ephemeral: opts.ephemeral ?? false,
        dynamicTools: BRIDGE_DYNAMIC_TOOLS,
      });
      targetId = started.thread.id;
      const live = this.getOrCreateLive(targetId);
      live.ephemeral = Boolean(opts.ephemeral);
      live.loaded = true;
      live.status = started.thread.status?.type ?? "idle";
      live.cwd = started.cwd || cwd;
      live.model = started.model || roleConfig.model;
      live.effort = roleConfig.effort;

      const title = defaultSessionTitle(effectiveRole, opts.name);
      if (title) {
        live.name = title;
        // Best-effort title update; ephemeral threads may ignore naming.
        await this.client.threadSetName(targetId, title).catch(() => undefined);
      }

      if (opts.handoffFrom || (effectiveRole && opts.ephemeral)) {
        this.store.setSessionMeta(targetId, {
          role: effectiveRole,
          customName: title,
          sandbox: roleConfig.sandbox,
          handoffFrom: opts.handoffFrom,
        });
      }
      action = "started";
    } else {
      if (targetWasArchived) {
        await this.client.threadUnarchive(targetId).catch(() => undefined);
      }
      const live = this.getOrCreateLive(targetId);
      if (!live.loaded || mode === "resume") {
        const resumed = await this.client.threadResume({
          threadId: targetId,
          excludeTurns: true,
          model: opts.model ? roleConfig.model : undefined,
          cwd: opts.cwd,
          sandbox: opts.sandbox,
          approvalPolicy: opts.approvalPolicy,
          approvalsReviewer: opts.approvalsReviewer,
        });
        live.loaded = true;
        live.status = resumed.thread.status?.type ?? "idle";
        live.cwd = resumed.cwd || live.cwd;
        live.model = resumed.model || live.model;
        if (resumed.thread.name) live.name = resumed.thread.name;
      }
      if (effectiveRole && !this.store.getSessionRole(targetId)) {
        this.store.setSessionMeta(targetId, { role: effectiveRole, handoffFrom: opts.handoffFrom });
      } else if (opts.handoffFrom) {
        this.store.setSessionMeta(targetId, { handoffFrom: opts.handoffFrom });
      }
      action = "resumed";
    }

    const live = this.getOrCreateLive(targetId);
    const boundRole = effectiveRole ?? this.store.getSessionRole(targetId);
    const preserveUnboundModel =
      action === "resumed" && !opts.model && !boundRole && !live.model;
    const effectiveModelForTurn = opts.model ? roleConfig.model : (live.model ?? roleConfig.model);
    const effectiveTurnConfig = resolveRoleConfig(
      boundRole,
      {
        model: effectiveModelForTurn,
        effort: opts.effort,
        sandbox: opts.sandbox,
        approvalPolicy: opts.approvalPolicy,
        approvalsReviewer: opts.approvalsReviewer,
      },
      {
        modelDefaultEfforts: persistedState.modelDefaultEfforts,
        roleDefaults: persistedState.roleDefaults,
      },
    );
    live.model = preserveUnboundModel ? null : effectiveTurnConfig.model;
    live.effort = effectiveTurnConfig.effort;

    let turnId: string | null = null;

    if (mode === "review") {
      const target: ReviewTargetInput = opts.reviewTarget ??
        (opts.message.trim()
          ? { type: "custom", instructions: opts.message }
          : { type: "uncommittedChanges" });
      const rev = await this.client.reviewStart(targetId, target, "inline");
      turnId = rev.turn?.id ?? live.activeTurnId;
      action = "review_started";
    } else {
      const startedTurn = await this.client.turnStart({
        threadId: targetId,
        text: opts.message,
        cwd: opts.cwd,
        model: preserveUnboundModel ? undefined : effectiveTurnConfig.model,
        effort: preserveUnboundModel && !opts.effort ? undefined : effectiveTurnConfig.effort,
        approvalPolicy: opts.approvalPolicy,
        approvalsReviewer: opts.approvalsReviewer,
      });
      turnId = startedTurn.turn?.id ?? live.activeTurnId;
    }

    // readline may deliver turn/started and turn/completed in the same chunk
    // as the response, before this continuation. Preserve the newer state.
    if (!turnId || live.lastTurnId !== turnId) {
      if (turnId) {
        live.activeTurnId = turnId;
        live.lastTurnId = turnId;
      }
      live.turnStatus = "inProgress";
      live.streamingText = "";
      live.finalAgentMessages = [];
      live.error = null;
    }

    // A login change between thread/start and turn/start must not displace
    // the previous role with an empty thread.
    if (creatingThread && effectiveRole && !opts.ephemeral) {
      this.store.bindRole(effectiveRole, targetId, roleConfig.sandbox);
    }
    this.emitSessionUpdate(targetId);

    const reply =
      opts.waitSeconds && opts.waitSeconds > 0
        ? await this.getReply({ sessionId: targetId, turnId: turnId ?? undefined, waitSeconds: opts.waitSeconds })
        : undefined;

    return {
      sessionId: targetId,
      role: effectiveRole ?? this.store.getSessionRole(targetId),
      action,
      turnId,
      status: reply?.turnStatus ?? live.turnStatus,
      model: live.model ?? effectiveTurnConfig.model,
      effort: live.effort ?? effectiveTurnConfig.effort,
      sandbox: roleConfig.sandbox,
      reply,
    };
  }

  public async getReply(opts: GetReplyOptions): Promise<SessionReplyResult> {
    let targetId = this.resolveTargetSessionId(opts.sessionId, opts.role);
    if (opts.sessionId?.trim()) {
      const resolved = await this.resolveCodexThreadRef(opts.sessionId);
      targetId = resolved.threadId;
    }
    if (!targetId) {
      throw new Error(
        opts.role
          ? `No session is currently bound to role "${opts.role}". Call send_message(role="${opts.role}", ...) first.`
          : "Either session_id or role is required for get_reply.",
      );
    }

    const waitSeconds = Math.max(0, Math.min(opts.waitSeconds ?? 15, 300));
    let live = this.liveSessions.get(targetId);

    let timedOutWait = false;
    if (live && live.turnStatus === "inProgress" && waitSeconds > 0) {
      // Return immediately if Codex is already blocked waiting on a pending approval/question.
      if (this.listPendingRequests(targetId).length === 0) {
        timedOutWait = await this.waitForSessionEvent(targetId, waitSeconds * 1000, () => {
          const current = this.liveSessions.get(targetId);
          if (!current || current.turnStatus !== "inProgress") return true;
          return this.listPendingRequests(targetId).length > 0;
        });
      }
      live = this.liveSessions.get(targetId);
    }

    const role = opts.role ?? this.store.getSessionRole(targetId);
    const pendingRequests = this.listPendingRequests(targetId);
    const { messages: inboxMessages, lastSeq } = this.store.listMessages({
      sessionId: targetId,
      sinceSeq: opts.sinceSeq,
      limit: 30,
    });

    // Auto-acknowledge consumed Codex -> AGY inbox messages returned by get_reply
    // so unreadInboxCount reflects genuinely unseen reports instead of accumulating indefinitely.
    if (inboxMessages.length > 0 && (!live || live.turnStatus !== "inProgress")) {
      const maxReturnedSeq = inboxMessages.reduce((acc, m) => Math.max(acc, m.seq), 0);
      if (maxReturnedSeq > 0) {
        this.store.markSessionMessagesRead(targetId, maxReturnedSeq);
      }
    }

    if (live && (live.lastTurnId || live.activeTurnId || live.finalAgentMessages.length > 0 || live.streamingText)) {
      const replyText = truncateText(
        live.finalAgentMessages.length > 0
          ? live.finalAgentMessages.join("\n\n")
          : live.streamingText,
        MAX_REPLY_CHARS,
      );
      return {
        sessionId: targetId,
        role,
        turnId: opts.turnId ?? live.activeTurnId ?? live.lastTurnId,
        turnStatus: live.turnStatus,
        replyText,
        streamingText:
          live.turnStatus === "inProgress" ? truncateText(live.streamingText, MAX_REPLY_CHARS) : undefined,
        changedFiles: Array.from(live.fileChanges.values()),
        commandsSummary: Array.from(live.commands.values()),
        plan: live.planSteps,
        diffPreview: live.diffPreview || undefined,
        error: live.error,
        pendingRequests,
        inboxMessages,
        lastSeq,
        timedOutWait,
        events: opts.includeEvents ? live.events.slice(-40) : undefined,
      };
    }

    // Fallback: hydrate latest turn directly from Codex persistent history,
    // and cross-check rollout tail so an in-flight external client (e.g. Codex Desktop) turn
    // is reported as "inProgress" instead of mislabeled as "interrupted".
    const codexHome = this.client.initializeResult?.codexHome || undefined;
    const readExternalTurnSnapshot = async () => {
      const transcript = await this.getSessionTranscript(targetId, 3);
      const latest = opts.turnId
        ? transcript.turns.find((t) => t.turnId === opts.turnId) ?? transcript.turns[0]
        : transcript.turns[0];

      let turnStatus: TurnStatus =
        latest?.status === "completed" ||
        latest?.status === "interrupted" ||
        latest?.status === "failed" ||
        latest?.status === "inProgress"
          ? latest.status
          : "idle";

      let externalWriter = false;
      if (turnStatus === "interrupted" || turnStatus === "inProgress" || turnStatus === "idle") {
        const ext = inspectCodexExternalTurn({
          threadId: targetId,
          rolloutPath: transcript.thread?.path,
          codexHome,
          turnId: latest?.turnId ?? opts.turnId,
        });
        if (ext.externallyInProgress && (turnStatus === "interrupted" || turnStatus === "inProgress")) {
          turnStatus = "inProgress";
          externalWriter = true;
        } else if (turnStatus === "interrupted" && ext.terminal === "completed") {
          turnStatus = "completed";
        }
      }

      return { latest, turnStatus, externalWriter };
    };

    let snapshot = await readExternalTurnSnapshot();
    if (snapshot.turnStatus === "inProgress" && snapshot.externalWriter && waitSeconds > 0) {
      const deadline = Date.now() + waitSeconds * 1000;
      const pollMs = Math.min(1000, Math.max(100, Math.floor(waitSeconds * 250)));
      while (snapshot.turnStatus === "inProgress" && Date.now() < deadline) {
        const sleepMs = Math.min(pollMs, Math.max(50, deadline - Date.now()));
        await new Promise<void>((r) => setTimeout(r, sleepMs));
        snapshot = await readExternalTurnSnapshot();
      }
      if (snapshot.turnStatus === "inProgress") {
        timedOutWait = true;
      }
    }

    const { latest, turnStatus, externalWriter } = snapshot;

    return {
      sessionId: targetId,
      role,
      turnId: latest?.turnId ?? null,
      turnStatus,
      replyText: truncateText(latest?.agentMessages.join("\n\n") ?? "", MAX_REPLY_CHARS),
      changedFiles: latest?.fileChanges ?? [],
      commandsSummary: latest?.commands ?? [],
      plan: [],
      error: latest?.error ?? null,
      pendingRequests,
      inboxMessages,
      lastSeq,
      externalWriter: externalWriter || undefined,
      timedOutWait: timedOutWait || undefined,
    };
  }

  public async getSessionTranscript(
    sessionId: string,
    turnLimit = 6,
  ): Promise<{ thread: CodexThread | null; turns: SessionTranscriptTurn[] }> {
    const readRes = await this.client.threadRead(sessionId, false).catch(() => null);
    const turnsRes = await this.client
      .threadTurnsList(sessionId, { limit: turnLimit, sortDirection: "desc", itemsView: "summary" })
      .catch(() => ({ data: [] as CodexTurn[], nextCursor: null }));

    const turns: SessionTranscriptTurn[] = [];
    for (const turn of turnsRes.data ?? []) {
      let items: Array<Record<string, unknown>> = Array.isArray(turn.items) ? turn.items : [];
      // If summary view omitted full agent messages, fetch turn items explicitly.
      const hasAgentText = items.some(
        (item) => item?.type === "agentMessage" && typeof item.text === "string" && item.text.length > 0,
      );
      if (!hasAgentText) {
        const itemsRes = await this.client.threadItemsList(sessionId, turn.id, { limit: 100 }).catch(() => null);
        if (itemsRes?.data) {
          items = itemsRes.data.map((entry) =>
            entry.item && typeof entry.item === "object" ? entry.item : entry,
          );
        }
      }

      const userMessages: string[] = [];
      const agentMessages: string[] = [];
      const commands: CommandSummary[] = [];
      const fileChanges: FileChangeSummary[] = [];

      for (const item of items) {
        if (!item || typeof item.type !== "string") continue;
        if (item.type === "userMessage" && Array.isArray(item.content)) {
          const texts = item.content
            .map((c: unknown) => {
              const rec = (c ?? {}) as Record<string, unknown>;
              return typeof rec.text === "string" ? rec.text : "";
            })
            .filter(Boolean);
          if (texts.length > 0) userMessages.push(texts.join("\n"));
        } else if (item.type === "agentMessage" && typeof item.text === "string" && item.text) {
          agentMessages.push(item.text);
        } else if (item.type === "exitedReviewMode" && typeof item.review === "string" && item.review) {
          agentMessages.push(item.review);
        } else if (item.type === "commandExecution") {
          commands.push({
            id: String(item.id ?? ""),
            command: String(item.command ?? ""),
            cwd: String(item.cwd ?? ""),
            status: String(item.status ?? "completed"),
            exitCode: typeof item.exitCode === "number" ? item.exitCode : null,
            durationMs: typeof item.durationMs === "number" ? item.durationMs : null,
            outputPreview:
              typeof item.aggregatedOutput === "string"
                ? truncateText(item.aggregatedOutput, MAX_OUTPUT_PREVIEW_CHARS)
                : undefined,
          });
        } else if (item.type === "fileChange") {
          fileChanges.push({
            id: String(item.id ?? ""),
            status: String(item.status ?? "completed"),
            paths: extractPathsFromFileChangeItem(item),
          });
        }
      }

      turns.push({
        turnId: turn.id,
        status: turn.status,
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
        durationMs: turn.durationMs,
        userMessages,
        agentMessages,
        commands,
        fileChanges,
        error: turn.error?.message ?? null,
      });
    }

    return {
      thread: readRes?.thread ?? null,
      turns,
    };
  }

  public async interruptSession(opts: {
    sessionId?: string;
    role?: SessionRole;
    turnId?: string;
  }): Promise<{ ok: boolean; sessionId: string; turnId: string | null; message: string }> {
    const targetId = this.resolveTargetSessionId(opts.sessionId, opts.role);
    if (!targetId) {
      throw new Error("Either session_id or role with a bound session is required.");
    }
    const live = this.liveSessions.get(targetId);
    const turnId = opts.turnId ?? live?.activeTurnId ?? null;
    if (!turnId) {
      return {
        ok: false,
        sessionId: targetId,
        turnId: null,
        message: "No active turn to interrupt.",
      };
    }
    await this.client.turnInterrupt(targetId, turnId);
    return {
      ok: true,
      sessionId: targetId,
      turnId,
      message: `Sent turn/interrupt for turn ${turnId}.`,
    };
  }

  public bindRoleSession(role: SessionRole, sessionId: string | null): {
    role: SessionRole;
    sessionId: string | null;
    roleBindings: Partial<Record<SessionRole, string>>;
  } {
    if (!isSessionRole(role)) {
      throw new Error(`Invalid role "${String(role)}". Expected dev, review, or test.`);
    }
    this.store.bindRole(role, sessionId);
    this.emit("update", { role, sessionId });
    return {
      role,
      sessionId,
      roleBindings: this.store.readState().roleBindings,
    };
  }

  private waitForSessionEvent(
    sessionId: string,
    timeoutMs: number,
    predicate: () => boolean,
  ): Promise<boolean> {
    if (predicate()) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const eventName = `session:${sessionId}`;
      const onUpdate = () => {
        if (predicate()) {
          cleanup();
          resolve(false);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(true);
      }, timeoutMs);
      timer.unref();

      const cleanup = () => {
        clearTimeout(timer);
        this.off(eventName, onUpdate);
      };

      this.on(eventName, onUpdate);
    });
  }

  public async close(): Promise<void> {
    for (const timer of this.idleTimers.values()) {
      clearTimeout(timer);
    }
    this.idleTimers.clear();
    for (const entry of this.activePending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error("Bridge shutting down"));
    }
    this.activePending.clear();
    await this.client.close();
  }
}
