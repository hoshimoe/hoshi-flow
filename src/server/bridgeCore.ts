import crypto from "node:crypto";
import { CodexAuthChangedError } from "../codex/appServerClient.js";
import { EventEmitter } from "node:events";
import { ClaudeSessionManager } from "../claude/claudeSessionManager.js";
import {
  CodexSessionManager,
  type CodexAskInput,
  type CodexNotifyInput,
  type GetReplyOptions,
  type ListSessionsOptions,
  type RespondRequestInput,
  type SendMessageOptions,
  type SendMessageResult,
} from "../codex/sessionManager.js";
import {
  buildAgyLsMissingHint,
  formatAgyPeerWakeContent,
  hasAgyLsConnection,
  listAgyConversations,
  readAgyConversationTranscript,
  resolveAgyConversationId,
  resolveAgyLsConnection,
  triggerAgyConversation,
  wakeAgyConversation,
  type TriggerAgyConversationResult,
} from "../shared/agyConversations.js";
import {
  listClaudeSessions,
  readClaudeSessionTranscript,
  resolveClaudeSessionId,
} from "../shared/claudeSessions.js";
import { isCodexWriterLockError } from "../shared/codexRollout.js";
import { getRoleLabel, isSessionRole, normalizeModelAlias, ROLE_PRESETS } from "../shared/roles.js";
import type {
  AgyConversationMeta,
  AgyLsRuntimeInfo,
  AgyWakeResult,
  BridgeMessage,
  BridgeSessionMeta,
  ClaudeSessionMeta,
  ClaudeWakeResult,
  CodexModelSummary,
  CodexWakeResult,
  DashboardSnapshot,
  HandoffAction,
  PeerMessage,
  PeerMessageKind,
  PendingRequest,
  ReasoningEffort,
  RoleDefaultOverride,
  SandboxMode,
  SessionContextPacket,
  SessionContextTurn,
  SessionPlatform,
  SessionReplyResult,
  SessionRole,
  SessionTranscriptTurn,
  UiLocale,
  WorkflowRun,
  WorkflowStatus,
  WorkflowTask,
  WorkflowTaskStatus,
  WorkflowTemplate,
} from "../shared/types.js";

export interface BridgeCoreOptions {
  getReverseHttpUrl?: () => string | null;
  env?: NodeJS.ProcessEnv;
  defaultCwd?: string;
  claudeManager?: ClaudeSessionManager;
}

export interface HandoffSessionOptions {
  sourceSession: string;
  action: HandoffAction;
  targetPlatform?: SessionPlatform;
  targetSession?: string;
  targetRole?: SessionRole;
  instructions?: string;
  createNew?: boolean;
  cwd?: string;
  model?: string;
  effort?: ReasoningEffort;
  sandbox?: SandboxMode;
  waitSeconds?: number;
}

export interface ConfigureModelDefaultsInput {
  model?: string;
  defaultEffort?: ReasoningEffort | null;
  role?: SessionRole;
  roleModel?: string | null;
  roleEffort?: ReasoningEffort | null;
  roleSandbox?: SandboxMode | null;
}

export interface SendPeerMessageOptions {
  fromSession?: string;
  fromLabel?: string;
  to: string;
  title: string;
  message: string;
  kind?: PeerMessageKind;
  priority?: "normal" | "high";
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
}

export interface SendPeerMessageResult {
  ok: boolean;
  message: PeerMessage;
  delivery:
    | "delivered_live"
    | "queued_for_agy"
    | "queued_for_claude"
    | "queued_for_codex"
    | "queued"
    | "broadcast_queued";
  targetPeer: string;
  sendResult?: SendMessageResult;
  agyConversation?: TriggerAgyConversationResult;
  agyWake?: AgyWakeResult;
  claudeWake?: ClaudeWakeResult;
  codexWake?: CodexWakeResult;
  deliveryHint?: string;
}

export interface GetPeerMessagesOptions {
  sessionRef?: string;
  workflowId?: string;
  unreadOnly?: boolean;
  sinceSeq?: number;
  ackUpToSeq?: number;
  waitSeconds?: number;
  limit?: number;
}

export interface WorkflowTaskInput {
  taskId?: string;
  title: string;
  description?: string;
  stage?: string;
  assignee?: string;
  assigneePlatform?: SessionPlatform;
  role?: SessionRole;
  model?: string;
  effort?: ReasoningEffort;
  dependsOn?: string[];
}

export interface CreateWorkflowOptions {
  title: string;
  goal: string;
  template?: WorkflowTemplate;
  cwd?: string;
  owner?: string;
  participants?: string[];
  tasks?: WorkflowTaskInput[];
}

export interface UpdateWorkflowTaskOptions {
  workflowId: string;
  taskId: string;
  status?: WorkflowTaskStatus;
  workflowStatus?: WorkflowStatus;
  progressPct?: number;
  progressNote?: string;
  resultSummary?: string;
  files?: string[];
  artifacts?: string[];
  assignee?: string;
  role?: SessionRole;
  model?: string;
  effort?: ReasoningEffort;
  updatedBy?: string;
  addTask?: WorkflowTaskInput;
}

export interface DispatchWorkflowTaskOptions {
  workflowId: string;
  taskId: string;
  target?: string;
  instructions?: string;
  model?: string;
  effort?: ReasoningEffort;
  sandbox?: SandboxMode;
  force?: boolean;
  dispatchedBy?: string;
  waitSeconds?: number;
}

type ResolvedPeerAddress =
  | { kind: "all"; canonical: "all"; label: string }
  | { kind: "broadcast"; canonical: "broadcast"; label: string }
  | { kind: "workflow"; canonical: string; workflowId: string; label: string }
  | { kind: "new_agy"; canonical: "new:agy"; platform: "agy"; label: string }
  | { kind: "new_codex"; canonical: "new:codex"; platform: "codex"; label: string }
  | { kind: "new_claude"; canonical: "new:claude"; platform: "claude"; label: string }
  | { kind: "codex_role"; canonical: string; platform: "codex"; role: SessionRole; label: string }
  | {
      kind: "peer";
      canonical: string;
      platform: SessionPlatform;
      sessionId: string;
      role?: SessionRole;
      label: string;
    };

export interface WorkflowComputedSummary {
  progressPct: number;
  readyTaskIds: string[];
  completedTaskIds: string[];
  blockedTaskIds: string[];
  inProgressTaskIds: string[];
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

function mergeUniqueStrings(existing?: string[], incoming?: string[]): string[] | undefined {
  const merged = Array.from(
    new Set([...(existing ?? []), ...(incoming ?? [])].map((s) => s.trim()).filter(Boolean)),
  );
  return merged.length > 0 ? merged : undefined;
}

function isTaskReady(task: WorkflowTask, taskMap: Map<string, WorkflowTask>): boolean {
  if (task.status !== "pending") return false;
  const deps = task.dependsOn ?? [];
  for (const depId of deps) {
    const dep = taskMap.get(depId);
    if (!dep || dep.status !== "done") return false;
  }
  return true;
}

export function computeWorkflowSummary(wf: WorkflowRun): WorkflowComputedSummary {
  const taskMap = new Map<string, WorkflowTask>(wf.tasks.map((t) => [t.taskId, t]));
  const completedTaskIds: string[] = [];
  const blockedTaskIds: string[] = [];
  const inProgressTaskIds: string[] = [];
  const readyTaskIds: string[] = [];

  let progressTotal = 0;
  for (const task of wf.tasks) {
    if (task.status === "done") {
      completedTaskIds.push(task.taskId);
      progressTotal += 100;
    } else if (task.status === "blocked" || task.status === "failed") {
      blockedTaskIds.push(task.taskId);
      progressTotal += Math.max(0, Math.min(95, task.progressPct ?? 0));
    } else if (task.status === "in_progress" || task.status === "in_review") {
      inProgressTaskIds.push(task.taskId);
      progressTotal += Math.max(
        task.status === "in_review" ? 80 : 10,
        Math.min(95, task.progressPct ?? (task.status === "in_review" ? 80 : 25)),
      );
    } else if (isTaskReady(task, taskMap)) {
      readyTaskIds.push(task.taskId);
    }
  }

  const progressPct = wf.tasks.length > 0 ? Math.round(progressTotal / wf.tasks.length) : 0;
  return {
    progressPct,
    readyTaskIds,
    completedTaskIds,
    blockedTaskIds,
    inProgressTaskIds,
  };
}

function buildTemplateTasks(template: WorkflowTemplate, owner?: string): WorkflowTaskInput[] {
  switch (template) {
    case "feature_dev":
      return [
        {
          taskId: "plan",
          title: "Plan & Architecture",
          description: "Define implementation plan, interfaces, and acceptance criteria.",
          stage: "plan",
          assignee: owner,
          assigneePlatform: "agy",
        },
        {
          taskId: "implement",
          title: "Core Implementation",
          description: "Implement the planned changes cleanly with unit tests.",
          stage: "dev",
          assigneePlatform: "codex",
          role: "dev",
          dependsOn: ["plan"],
        },
        {
          taskId: "review",
          title: "Independent Code Review",
          description: "Audit correctness, edge cases, security, and regressions in read-only mode.",
          stage: "review",
          assigneePlatform: "codex",
          role: "review",
          dependsOn: ["implement"],
        },
        {
          taskId: "test",
          title: "Verification & Test Suite",
          description: "Run typechecks, unit/integration tests, and validate edge cases.",
          stage: "test",
          assigneePlatform: "codex",
          role: "test",
          dependsOn: ["implement"],
        },
        {
          taskId: "finalize",
          title: "Integration & Final Report",
          description: "Synthesize review/test results and deliver final summary.",
          stage: "release",
          assignee: owner,
          assigneePlatform: "agy",
          dependsOn: ["review", "test"],
        },
      ];
    case "bugfix":
      return [
        {
          taskId: "reproduce",
          title: "Reproduce & Root Cause Analysis",
          description: "Create a reliable reproduction and identify the root cause.",
          stage: "triage",
          assigneePlatform: "codex",
          role: "test",
        },
        {
          taskId: "fix",
          title: "Implement Fix",
          description: "Apply the minimal targeted fix and add regression tests.",
          stage: "dev",
          assigneePlatform: "codex",
          role: "dev",
          dependsOn: ["reproduce"],
        },
        {
          taskId: "verify",
          title: "Independent Review & Verification",
          description: "Verify the fix resolves the issue without regressions.",
          stage: "review",
          assigneePlatform: "codex",
          role: "review",
          dependsOn: ["fix"],
        },
      ];
    case "parallel_review":
      return [
        {
          taskId: "correctness",
          title: "Correctness & Logic Audit",
          description: "Review architecture, data invariants, error handling, and edge cases.",
          stage: "review",
          assigneePlatform: "codex",
          role: "review",
        },
        {
          taskId: "security",
          title: "Security & Privacy Audit",
          description: "Audit permissions, input validation, secret leakage, and boundary safety.",
          stage: "review",
          assigneePlatform: "codex",
          role: "review",
        },
        {
          taskId: "tests",
          title: "Test Coverage & Execution",
          description: "Execute test suites and verify critical paths.",
          stage: "test",
          assigneePlatform: "codex",
          role: "test",
        },
        {
          taskId: "synthesize",
          title: "Consolidate Audit Findings",
          description: "Merge findings across reviewers and prioritize action items.",
          stage: "summary",
          assignee: owner,
          assigneePlatform: "agy",
          dependsOn: ["correctness", "security", "tests"],
        },
      ];
    case "custom":
    default:
      return [
        {
          taskId: "t1",
          title: "Primary Task",
          description: "Execute primary workflow objective.",
          stage: "work",
          assignee: owner,
        },
      ];
  }
}

export class BridgeCore {
  public readonly manager: CodexSessionManager;
  public readonly claudeManager: ClaudeSessionManager;
  private readonly options: BridgeCoreOptions;
  private readonly peerEvents = new EventEmitter();
  private readonly activePeerWaiters = new Map<string, number>();
  private cachedModels: CodexModelSummary[] = [];

  constructor(manager: CodexSessionManager, options: BridgeCoreOptions = {}) {
    this.manager = manager;
    this.options = options;
    this.peerEvents.setMaxListeners(100);
    manager.client.on("disconnect", () => { this.cachedModels = []; });
    this.claudeManager =
      options.claudeManager ??
      new ClaudeSessionManager(manager.store, {
        env: options.env,
        defaultCwd: options.defaultCwd,
        onAutoReply: async (payload) => {
          await this.sendPeerMessage({
            fromSession: payload.fromSession,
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

    // Bind dynamicTools delegate so Codex threads use the exact same cross-session & workflow logic.
    this.manager.setDynamicBridgeDelegate({
      getSessionContext: (sessionRef, turnLimit) => this.getSessionContext(sessionRef, turnLimit),
      listAgyConversations: (opts) => this.listAgyConversations(opts),
      listClaudeSessions: (opts) => this.listClaudeSessions(opts),
      handoffSession: (opts) => this.handoffSession(opts),
      sendPeerMessage: (opts) =>
        this.sendPeerMessage(opts as unknown as SendPeerMessageOptions),
      getPeerMessages: (opts) =>
        this.getPeerMessages(opts as unknown as GetPeerMessagesOptions),
      createWorkflow: (opts) =>
        this.createWorkflow(opts as unknown as CreateWorkflowOptions),
      getWorkflow: async (opts) =>
        this.getWorkflow(opts as { workflowId?: string; includeArchived?: boolean }),
      updateWorkflowTask: (opts) =>
        this.updateWorkflowTask(opts as unknown as UpdateWorkflowTaskOptions),
      dispatchWorkflowTask: (opts) =>
        this.dispatchWorkflowTask(opts as unknown as DispatchWorkflowTaskOptions),
    });
  }

  public close(): void {
    this.claudeManager.close();
  }

  private get env(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  public async listSessions(opts: ListSessionsOptions = {}): Promise<{
    sessions: BridgeSessionMeta[];
    roleBindings: Partial<Record<SessionRole, string>>;
    pendingRequests: PendingRequest[];
    unreadInboxCount: number;
  }> {
    const sessions = await this.manager.listSessions(opts);
    const state = this.manager.store.readState();
    const pendingRequests = this.manager.listPendingRequests();
    const unreadInboxCount = state.inbox.filter((m) => !m.read).length;
    return {
      sessions,
      roleBindings: state.roleBindings,
      pendingRequests,
      unreadInboxCount,
    };
  }

  public async listAgyConversations(opts: {
    limit?: number;
    searchTerm?: string;
  } = {}): Promise<AgyConversationMeta[]> {
    return listAgyConversations({
      limit: opts.limit ?? 15,
      searchTerm: opts.searchTerm,
      env: this.env,
      store: this.manager.store,
    });
  }

  public listClaudeSessions(opts: {
    limit?: number;
    searchTerm?: string;
  } = {}): ClaudeSessionMeta[] {
    return listClaudeSessions({
      limit: opts.limit ?? 20,
      searchTerm: opts.searchTerm,
      env: this.env,
      store: this.manager.store,
    });
  }

  public async resolveAnySessionRef(ref: string): Promise<{
    platform: SessionPlatform;
    id: string;
    archived?: boolean;
  }> {
    const raw = ref.trim();
    if (!raw) {
      throw new Error("Session reference cannot be empty.");
    }

    if (/^agy:/i.test(raw)) {
      const agyId = resolveAgyConversationId(raw, this.env);
      if (!agyId) throw new Error(`AGY conversation "${raw}" not found.`);
      return { platform: "agy", id: agyId };
    }

    if (/^claude:/i.test(raw) || raw.toLowerCase() === "claude") {
      if (raw.toLowerCase() === "claude") {
        const bound = this.manager.store.getClaudeAliasBinding("claude:desktop");
        return { platform: "claude", id: bound?.sessionId ?? "desktop" };
      }
      const claudeId = resolveClaudeSessionId(raw, this.env);
      if (claudeId) return { platform: "claude", id: claudeId };
      const suffix = raw.slice(7).trim();
      const bound = this.manager.store.getClaudeAliasBinding(raw);
      if (bound) return { platform: "claude", id: bound.sessionId };
      const reg = this.findRegisteredPeerByPrefix(suffix, "claude");
      if (reg) return { platform: "claude", id: reg.sessionId };
      throw new Error(`Claude session "${raw}" not found.`);
    }

    if (/^codex:/i.test(raw) || raw === "dev" || raw === "review" || raw === "test") {
      const codex = await this.manager.resolveCodexThreadRef(raw);
      return { platform: "codex", id: codex.threadId, archived: codex.archived };
    }

    // Bare UUID or prefix: check AGY, Codex, and Claude and disambiguate cleanly.
    const agyId = resolveAgyConversationId(raw, this.env);
    const claudeId = resolveClaudeSessionId(raw, this.env);
    let codexMatch: { threadId: string; archived: boolean } | null = null;
    try {
      codexMatch = await this.manager.resolveCodexThreadRef(raw);
    } catch (err) {
      if (err instanceof Error && /ambiguous/i.test(err.message)) {
        throw err;
      }
    }

    const hits: Array<{ platform: SessionPlatform; id: string; archived?: boolean }> = [];
    if (codexMatch) hits.push({ platform: "codex", id: codexMatch.threadId, archived: codexMatch.archived });
    if (agyId) hits.push({ platform: "agy", id: agyId });
    if (claudeId) hits.push({ platform: "claude", id: claudeId });

    if (hits.length > 1) {
      const desc = hits.map((h) => `${h.platform}:${h.id}`).join(" and ");
      throw new Error(
        `Session reference "${raw}" matches both ${desc}. Prefix with "agy:", "codex:", or "claude:".`,
      );
    }
    if (hits.length === 1) {
      return hits[0];
    }

    throw new Error(`Session "${raw}" was not found in Codex threads, AGY conversations, or Claude sessions.`);
  }

  private findRegisteredPeerByPrefix(
    cleaned: string,
    platformFilter?: SessionPlatform,
  ): { platform: SessionPlatform; sessionId: string; peerId: string; title?: string; role?: SessionRole } | null {
    const lower = cleaned.toLowerCase();
    const peers = this.manager.store.listPeers();
    const matches = peers.filter((p) => {
      if (platformFilter && p.platform !== platformFilter) return false;
      return (
        p.peerId.toLowerCase() === lower ||
        p.sessionId.toLowerCase() === lower ||
        p.sessionId.toLowerCase().startsWith(lower)
      );
    });
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const exact = matches.find(
        (m) => m.peerId.toLowerCase() === lower || m.sessionId.toLowerCase() === lower,
      );
      if (exact) return exact;
      throw new Error(
        `Peer reference "${cleaned}" is ambiguous (${matches.slice(0, 4).map((m) => m.peerId).join(", ")}).`,
      );
    }
    return null;
  }

  public async resolvePeerAddress(
    ref: string,
    opts: { allowUnseenExplicit?: boolean; allowAll?: boolean } = {},
  ): Promise<ResolvedPeerAddress> {
    const raw = ref.trim();
    if (!raw) {
      throw new Error("Target peer address cannot be empty.");
    }
    const lower = raw.toLowerCase();

    if (lower === "all" && opts.allowAll) {
      return { kind: "all", canonical: "all", label: "All" };
    }
    if (lower === "broadcast") {
      return { kind: "broadcast", canonical: "broadcast", label: "Broadcast" };
    }
    if (lower === "new:agy") {
      return { kind: "new_agy", canonical: "new:agy", platform: "agy", label: "New AGY" };
    }
    if (lower === "new:codex") {
      return { kind: "new_codex", canonical: "new:codex", platform: "codex", label: "New Codex" };
    }
    if (lower === "new:claude") {
      return { kind: "new_claude", canonical: "new:claude", platform: "claude", label: "New Claude" };
    }
    if (/^workflow:/i.test(raw)) {
      const wfId = raw.slice("workflow:".length).trim();
      if (!wfId) throw new Error("Workflow address must include a workflow ID (workflow:<id>).");
      const wf = this.manager.store.getWorkflow(wfId);
      return {
        kind: "workflow",
        canonical: `workflow:${wfId}`,
        workflowId: wfId,
        label: wf ? `Workflow: ${wf.title}` : `workflow:${wfId}`,
      };
    }

    // Bare wf_<id> matching an existing workflow
    if (lower.startsWith("wf_")) {
      const wf = this.manager.store.getWorkflow(raw);
      if (wf) {
        return {
          kind: "workflow",
          canonical: `workflow:${wf.workflowId}`,
          workflowId: wf.workflowId,
          label: `Workflow: ${wf.title}`,
        };
      }
    }

    // Role shortcut: dev / review / test
    if (isSessionRole(lower)) {
      const boundId = this.manager.store.getRoleBinding(lower);
      if (boundId) {
        return {
          kind: "peer",
          canonical: `codex:${boundId}`,
          platform: "codex",
          sessionId: boundId,
          role: lower,
          label: `Codex ${getRoleLabel(lower)} (${boundId.slice(0, 8)})`,
        };
      }
      return {
        kind: "codex_role",
        canonical: `role:${lower}`,
        platform: "codex",
        role: lower,
        label: `Codex ${getRoleLabel(lower)}`,
      };
    }

    // Explicit claude:<id> or "claude" shortcut (resolves to latest Claude Desktop peer or claude:desktop)
    if (lower === "claude") {
      const latestClaude = this.manager.store
        .listPeers()
        .find((p) => p.platform === "claude");
      if (latestClaude) {
        return {
          kind: "peer",
          canonical: latestClaude.peerId,
          platform: "claude",
          sessionId: latestClaude.sessionId,
          label: latestClaude.title ? `Claude: ${latestClaude.title}` : latestClaude.peerId,
        };
      }
      return {
        kind: "peer",
        canonical: "claude:desktop",
        platform: "claude",
        sessionId: "desktop",
        label: "Claude Desktop",
      };
    }

    if (/^claude:/i.test(raw)) {
      const suffix = raw.slice(7).trim();
      if (!suffix) throw new Error("Claude peer address must include an ID (e.g. claude:desktop).");
      const diskId = resolveClaudeSessionId(raw, this.env);
      if (diskId) {
        const peer = this.manager.store.readState().peers[`claude:${diskId}`];
        return {
          kind: "peer",
          canonical: `claude:${diskId}`,
          platform: "claude",
          sessionId: diskId,
          label: peer?.title ? `Claude: ${peer.title}` : `claude:${diskId.slice(0, 8)}`,
        };
      }
      const reg = this.findRegisteredPeerByPrefix(suffix, "claude");
      if (reg) {
        return {
          kind: "peer",
          canonical: reg.peerId,
          platform: "claude",
          sessionId: reg.sessionId,
          label: reg.title ? `Claude: ${reg.title}` : `claude:${reg.sessionId.slice(0, 12)}`,
        };
      }
      if (opts.allowUnseenExplicit !== false && suffix.length >= 2) {
        return {
          kind: "peer",
          canonical: `claude:${suffix}`,
          platform: "claude",
          sessionId: suffix,
          label: `claude:${suffix.slice(0, 12)}`,
        };
      }
      throw new Error(`Claude peer "${raw}" not found.`);
    }

    // Explicit agy:<id or prefix>
    if (/^agy:/i.test(raw)) {
      const suffix = raw.slice(4).trim();
      if (!suffix) throw new Error("AGY peer address must include a conversation ID or prefix.");
      const diskId = resolveAgyConversationId(raw, this.env);
      if (diskId) {
        const peer = this.manager.store.readState().peers[`agy:${diskId}`];
        return {
          kind: "peer",
          canonical: `agy:${diskId}`,
          platform: "agy",
          sessionId: diskId,
          label: peer?.title ? `AGY: ${peer.title}` : `agy:${diskId.slice(0, 8)}`,
        };
      }
      const reg = this.findRegisteredPeerByPrefix(suffix, "agy");
      if (reg) {
        return {
          kind: "peer",
          canonical: reg.peerId,
          platform: "agy",
          sessionId: reg.sessionId,
          label: reg.title ? `AGY: ${reg.title}` : `agy:${reg.sessionId.slice(0, 8)}`,
        };
      }
      if (opts.allowUnseenExplicit !== false && suffix.length >= 4) {
        return {
          kind: "peer",
          canonical: `agy:${suffix}`,
          platform: "agy",
          sessionId: suffix,
          label: `agy:${suffix.slice(0, 8)}`,
        };
      }
      throw new Error(`AGY conversation "${raw}" not found.`);
    }

    // Explicit codex:<id or prefix>
    if (/^codex:/i.test(raw)) {
      const suffix = raw.slice(6).trim();
      if (!suffix) throw new Error("Codex peer address must include a session ID or prefix.");
      try {
        const codex = await this.manager.resolveCodexThreadRef(raw);
        const role = this.manager.store.getSessionRole(codex.threadId);
        return {
          kind: "peer",
          canonical: `codex:${codex.threadId}`,
          platform: "codex",
          sessionId: codex.threadId,
          role,
          label: role
            ? `Codex ${getRoleLabel(role)} (${codex.threadId.slice(0, 8)})`
            : `codex:${codex.threadId.slice(0, 8)}`,
        };
      } catch (err) {
        if (err instanceof Error && /ambiguous/i.test(err.message)) throw err;
      }
      const reg = this.findRegisteredPeerByPrefix(suffix, "codex");
      if (reg) {
        return {
          kind: "peer",
          canonical: reg.peerId,
          platform: "codex",
          sessionId: reg.sessionId,
          role: reg.role,
          label: reg.title ? `Codex: ${reg.title}` : `codex:${reg.sessionId.slice(0, 8)}`,
        };
      }
      if (opts.allowUnseenExplicit !== false && suffix.length >= 4) {
        return {
          kind: "peer",
          canonical: `codex:${suffix}`,
          platform: "codex",
          sessionId: suffix,
          label: `codex:${suffix.slice(0, 8)}`,
        };
      }
      throw new Error(`Codex session "${raw}" not found.`);
    }

    // Bare ID or prefix: check live sessions + AGY transcripts, then registered peers.
    try {
      const resolved = await this.resolveAnySessionRef(raw);
      const role =
        resolved.platform === "codex" ? this.manager.store.getSessionRole(resolved.id) : undefined;
      return {
        kind: "peer",
        canonical: `${resolved.platform}:${resolved.id}`,
        platform: resolved.platform,
        sessionId: resolved.id,
        role,
        label: `${resolved.platform}:${resolved.id.slice(0, 8)}`,
      };
    } catch (err) {
      if (err instanceof Error && /ambiguous|matches both/i.test(err.message)) {
        throw err;
      }
    }

    const reg = this.findRegisteredPeerByPrefix(raw);
    if (reg) {
      return {
        kind: "peer",
        canonical: reg.peerId,
        platform: reg.platform,
        sessionId: reg.sessionId,
        role: reg.role,
        label: reg.title ? `${reg.platform.toUpperCase()}: ${reg.title}` : `${reg.platform}:${reg.sessionId.slice(0, 8)}`,
      };
    }

    throw new Error(
      `Peer target "${raw}" not found. Use agy:<id>, codex:<id>, claude:<id>, claude:desktop, dev/review/test, workflow:<id>, broadcast, new:agy, new:codex, or new:claude.`,
    );
  }

  private async normalizeOptionalPeerId(ref?: string): Promise<string | undefined> {
    const trimmed = ref?.trim();
    if (!trimmed) return undefined;
    if (trimmed === "orchestrator" || trimmed === "ui" || trimmed === "system") {
      return trimmed;
    }
    try {
      const resolved = await this.resolvePeerAddress(trimmed, { allowUnseenExplicit: true });
      if (resolved.kind === "peer") {
        this.manager.store.upsertPeer({
          peerId: resolved.canonical,
          platform: resolved.platform,
          sessionId: resolved.sessionId,
          shortId: resolved.sessionId.slice(0, 8),
          role: resolved.role,
        });
        return resolved.canonical;
      }
      return resolved.canonical;
    } catch {
      return trimmed;
    }
  }

  private buildPeerEnvelopePrompt(input: {
    from: string;
    fromLabel?: string;
    kind: PeerMessageKind;
    priority: "normal" | "high";
    title: string;
    message: string;
    workflowId?: string;
    taskId?: string;
    files?: string[];
    artifacts?: string[];
    replyToId?: string;
    requiresReply?: boolean;
  }): string {
    const lines = [
      `【Hoshi Flow Peer ${input.kind.toUpperCase()}${input.priority === "high" ? " / HIGH" : ""}】`,
      `From: ${input.from}${input.fromLabel ? ` (${input.fromLabel})` : ""}`,
      input.workflowId ? `Workflow: ${input.workflowId}${input.taskId ? ` / Task: ${input.taskId}` : ""}` : "",
      `Title: ${input.title}`,
      input.files?.length ? `Files: ${input.files.join(", ")}` : "",
      input.artifacts?.length ? `Artifacts: ${input.artifacts.join(", ")}` : "",
      input.replyToId ? `Reply-To: ${input.replyToId}` : "",
      "",
      input.message,
      "",
      "--- Hoshi Flow Callback ---",
      input.workflowId && input.taskId
        ? `- Update task status/progress via update_workflow_task(workflow_id="${input.workflowId}", task_id="${input.taskId}", status="in_progress"|"in_review"|"done"|"blocked", result_summary="...", files=[...]).`
        : "",
      `- Send messages or replies back to sender via send_peer_message(to="${input.from}", title="...", message="...", kind="reply"|"progress"${input.workflowId ? `, workflow_id="${input.workflowId}"` : ""}${input.taskId ? `, task_id="${input.taskId}"` : ""}).`,
    ];
    return lines.filter((line, idx) => line !== "" || idx >= 5).join("\n");
  }

  private async deliverDirectAgyPeerMessage(input: {
    fromCanonical: string;
    fromLabel?: string;
    targetCanonical: string;
    targetSessionId: string;
    targetLabel?: string;
    kind: PeerMessageKind;
    priority: "normal" | "high";
    title: string;
    message: string;
    workflowId?: string;
    taskId?: string;
    files?: string[];
    artifacts?: string[];
    replyToId?: string;
    requiresReply?: boolean;
    deliverLive?: boolean;
  }): Promise<{
    message: PeerMessage;
    delivery: "delivered_live" | "queued_for_agy";
    agyWake?: AgyWakeResult;
    deliveryHint: string;
  }> {
    const isSelf = input.fromCanonical === input.targetCanonical;
    const shouldTryLiveWake = input.deliverLive !== false && (!isSelf || input.deliverLive === true);

    if (!shouldTryLiveWake) {
      const peerMsg = this.manager.store.appendPeerMessage({
        from: input.fromCanonical,
        fromLabel: input.fromLabel,
        to: input.targetCanonical,
        toLabel: input.targetLabel,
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
      this.peerEvents.emit("message", peerMsg);
      return {
        message: peerMsg,
        delivery: "queued_for_agy",
        deliveryHint:
          input.deliverLive === false
            ? "Queued for target AGY conversation (deliver_live=false). Auto-delivered via Hoshi Flow lifecycle hooks or readable via get_peer_messages."
            : "Queued for target AGY conversation (self-addressed; skipped live wake). Auto-delivered via Hoshi Flow lifecycle hooks or readable via get_peer_messages.",
      };
    }

    if (!hasAgyLsConnection(this.env, this.manager.store)) {
      const peerMsg = this.manager.store.appendPeerMessage({
        from: input.fromCanonical,
        fromLabel: input.fromLabel,
        to: input.targetCanonical,
        toLabel: input.targetLabel,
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
        deliveryStatus: "queued",
      });
      this.peerEvents.emit("message", peerMsg);
      const agyWake: AgyWakeResult = {
        woken: false,
        conversationId: input.targetSessionId,
        reason: "missing_ls_runtime",
        error: buildAgyLsMissingHint(),
      };
      return {
        message: peerMsg,
        delivery: "queued_for_agy",
        agyWake,
        deliveryHint: `Queued for target AGY conversation (auto-wake unavailable: ${agyWake.error}). Auto-delivered via Hoshi Flow AGY lifecycle hooks (SessionStart / PreInvocation / Stop) or readable anytime via get_peer_messages / Hoshi Flow UI.`,
      };
    }

    // Optimistically mark delivered_live before waking so the target's PreInvocation hook will not double-inject.
    const optimisticMsg = this.manager.store.appendPeerMessage({
      from: input.fromCanonical,
      fromLabel: input.fromLabel,
      to: input.targetCanonical,
      toLabel: input.targetLabel,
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
      deliveryStatus: "delivered_live",
      deliveredTo: [input.targetCanonical],
    });

    const formatted = formatAgyPeerWakeContent(optimisticMsg);
    const agyWake = await wakeAgyConversation(
      {
        conversationId: input.targetSessionId,
        title: formatted.title,
        message: formatted.content,
        seq: optimisticMsg.seq,
      },
      { env: this.env, store: this.manager.store },
    );

    if (agyWake.woken) {
      this.peerEvents.emit("message", optimisticMsg);
      return {
        message: optimisticMsg,
        delivery: "delivered_live",
        agyWake,
        deliveryHint: `Delivered live and woke AGY conversation ${input.targetCanonical} via ${agyWake.method ?? "agentapi"}.`,
      };
    }

    // Roll back to queued so lifecycle hooks can still deliver on next invocation.
    const reverted =
      this.manager.store.updatePeerMessageDelivery(optimisticMsg.id, {
        deliveryStatus: "queued",
        deliveredTo: null,
        deliveredAt: null,
      }) ?? {
        ...optimisticMsg,
        deliveryStatus: "queued" as const,
        deliveredTo: undefined,
        deliveredAt: undefined,
      };
    this.peerEvents.emit("message", reverted);
    return {
      message: reverted,
      delivery: "queued_for_agy",
      agyWake,
      deliveryHint: `Queued for target AGY conversation (live wake failed: ${agyWake.error ?? agyWake.reason ?? "unknown"}). Auto-delivered via Hoshi Flow AGY lifecycle hooks on next invocation or readable anytime via get_peer_messages.`,
    };
  }

  private hasActiveWaiter(targets: string[]): boolean {
    for (const t of targets) {
      if ((this.activePeerWaiters.get(t) ?? 0) > 0) {
        return true;
      }
    }
    return false;
  }

  private async deliverDirectClaudePeerMessage(input: {
    fromCanonical: string;
    fromLabel?: string;
    targetCanonical: string;
    targetSessionId?: string;
    targetLabel?: string;
    forceNewSession?: boolean;
    kind: PeerMessageKind;
    priority: "normal" | "high";
    title: string;
    message: string;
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
  }): Promise<{
    message: PeerMessage;
    delivery: "delivered_live" | "queued_for_claude";
    targetPeer: string;
    claudeWake?: ClaudeWakeResult;
    deliveryHint: string;
  }> {
    const isSelf = !input.forceNewSession && input.fromCanonical === input.targetCanonical;
    const shouldTryLiveWake = input.deliverLive !== false && (!isSelf || input.deliverLive === true);

    if (!shouldTryLiveWake) {
      const peerMsg = this.manager.store.appendPeerMessage({
        from: input.fromCanonical,
        fromLabel: input.fromLabel,
        to: input.targetCanonical,
        toLabel: input.targetLabel,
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
      this.peerEvents.emit("message", peerMsg);
      return {
        message: peerMsg,
        delivery: "queued_for_claude",
        targetPeer: input.targetCanonical,
        deliveryHint:
          input.deliverLive === false
            ? "Queued for target Claude peer (deliver_live=false)."
            : "Queued for target Claude peer (self-addressed; skipped live wake).",
      };
    }

    // 1. Live active waiter short-circuit: if Claude Desktop is actively long-polling get_peer_messages, deliver directly!
    if (!input.forceNewSession) {
      const boundSession = this.manager.store.getClaudeAliasBinding(input.targetCanonical);
      const waiterCandidates = [
        input.targetCanonical,
        ...(boundSession ? [`claude:${boundSession.sessionId}`] : []),
      ];
      if (this.hasActiveWaiter(waiterCandidates)) {
        const peerMsg = this.manager.store.appendPeerMessage({
          from: input.fromCanonical,
          fromLabel: input.fromLabel,
          to: input.targetCanonical,
          toLabel: input.targetLabel,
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
          deliveryStatus: "delivered_live",
          deliveredTo: [input.targetCanonical],
        });
        this.peerEvents.emit("message", peerMsg);
        const claudeWake: ClaudeWakeResult = {
          woken: true,
          peerId: input.targetCanonical,
          sessionId: boundSession?.sessionId ?? input.targetSessionId,
          method: "live_waiter",
          status: "completed",
        };
        return {
          message: peerMsg,
          delivery: "delivered_live",
          targetPeer: input.targetCanonical,
          claudeWake,
          deliveryHint: `Delivered immediately to active Claude long-poll waiter on ${input.targetCanonical}.`,
        };
      }
    }

    // 2. Check Claude Code CLI availability before optimistic marking.
    const claudeStatus = this.claudeManager.getStatus();
    if (!claudeStatus.available) {
      const peerMsg = this.manager.store.appendPeerMessage({
        from: input.fromCanonical,
        fromLabel: input.fromLabel,
        to: input.targetCanonical,
        toLabel: input.targetLabel,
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
        deliveryStatus: "queued",
      });
      this.peerEvents.emit("message", peerMsg);
      const claudeWake: ClaudeWakeResult = {
        woken: false,
        peerId: input.targetCanonical,
        reason: "claude_binary_missing",
        error:
          "Claude CLI executable not found (checked HOSHI_FLOW_CLAUDE_BIN, PATH, Claude Desktop bundled claude-code, and ~/.local/bin).",
      };
      return {
        message: peerMsg,
        delivery: "queued_for_claude",
        targetPeer: input.targetCanonical,
        claudeWake,
        deliveryHint: `Queued for target Claude peer (auto-wake unavailable: ${claudeWake.error}). Claude can still read via get_peer_messages or Claude Code hooks.`,
      };
    }

    // 3. Optimistically mark delivered_live before spawning Claude CLI so Claude Code hooks never double-inject.
    const preGeneratedSessionId = input.forceNewSession ? crypto.randomUUID() : undefined;
    const optimisticTarget = preGeneratedSessionId
      ? `claude:${preGeneratedSessionId}`
      : input.targetCanonical;

    const optimisticMsg = this.manager.store.appendPeerMessage({
      from: input.fromCanonical,
      fromLabel: input.fromLabel,
      to: optimisticTarget,
      toLabel: input.targetLabel,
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
      deliveryStatus: "delivered_live",
      deliveredTo: [optimisticTarget],
    });

    const claudeWake = await this.claudeManager.wakeOrDispatch({
      targetPeer: preGeneratedSessionId ? optimisticTarget : input.targetCanonical,
      sessionIdOverride: preGeneratedSessionId ?? input.targetSessionId,
      forceNewSession: false,
      message: optimisticMsg,
      cwd: input.cwd,
      model: input.model,
      effort: input.effort,
      sandbox: input.sandbox,
      waitSeconds: input.waitSeconds,
    });

    if (claudeWake.woken) {
      const resolvedPeer = claudeWake.peerId || optimisticTarget;
      if (resolvedPeer !== optimisticTarget) {
        this.manager.store.updatePeerMessageDelivery(optimisticMsg.id, {
          deliveryStatus: "delivered_live",
          deliveredTo: Array.from(new Set([optimisticTarget, resolvedPeer])),
        });
      }
      if (input.workflowId && resolvedPeer.startsWith("claude:")) {
        const existingWf = this.manager.store.getWorkflow(input.workflowId);
        if (existingWf && !existingWf.participants.includes(resolvedPeer)) {
          this.manager.store.mutateWorkflow(input.workflowId, (wf) => {
            if (!wf.participants.includes(resolvedPeer)) {
              wf.participants.push(resolvedPeer);
            }
          });
        }
      }
      this.peerEvents.emit("message", optimisticMsg);
      return {
        message: optimisticMsg,
        delivery: "delivered_live",
        targetPeer: resolvedPeer,
        claudeWake,
        deliveryHint: claudeWake.replyText
          ? `Delivered live and woke Claude session ${resolvedPeer} via ${claudeWake.method ?? "claude_cli"} (completed).`
          : `Delivered live and woke Claude session ${resolvedPeer} via ${claudeWake.method ?? "claude_cli"} (${claudeWake.resumed ? "resumed" : "started"}${claudeWake.queuedBehindActiveTurn ? ", queued behind active turn" : ""}).${
              (claudeWake.method ?? "claude_cli") === "claude_cli" && claudeWake.resumed
                ? " Note: Headless Claude CLI is running on the shared transcript in the background (Claude Desktop UI does not stream background CLI writes live); the final reply will auto-callback on completion."
                : ""
            }`,
      };
    }

    // Roll back to queued so Claude Code hooks or manual get_peer_messages can still deliver.
    const reverted =
      this.manager.store.updatePeerMessageDelivery(optimisticMsg.id, {
        deliveryStatus: "queued",
        deliveredTo: null,
        deliveredAt: null,
      }) ?? {
        ...optimisticMsg,
        deliveryStatus: "queued" as const,
        deliveredTo: undefined,
        deliveredAt: undefined,
      };
    this.peerEvents.emit("message", reverted);
    return {
      message: reverted,
      delivery: "queued_for_claude",
      targetPeer: input.targetCanonical,
      claudeWake,
      deliveryHint: `Queued for target Claude peer (live wake failed: ${claudeWake.error ?? claudeWake.reason ?? "unknown"}). Auto-delivered via Claude Code hooks or readable via get_peer_messages.`,
    };
  }

  private async deliverDirectCodexPeerMessage(input: {
    fromCanonical: string;
    fromLabel?: string;
    targetKind: "new_codex" | "codex_role" | "peer";
    targetCanonical: string;
    targetSessionId?: string;
    targetRole?: SessionRole;
    targetLabel?: string;
    kind: PeerMessageKind;
    priority: "normal" | "high";
    title: string;
    body: string;
    envelopeText: string;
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
    addWorkflowParticipant: (peerId?: string) => void;
  }): Promise<SendPeerMessageResult> {
    const isSelf = input.targetKind === "peer" && input.fromCanonical === input.targetCanonical;
    const shouldDeliverLive =
      input.deliverLive !== false && (!isSelf || input.deliverLive === true);

    if (shouldDeliverLive) {
      // 1. Live active waiter short-circuit: if Codex (e.g. Codex Desktop) is actively long-polling
      // get_peer_messages on this session/role, deliver directly without contending for the thread writer lock.
      if (input.targetKind !== "new_codex") {
        const waiterCandidates = [
          input.targetCanonical,
          ...(input.targetRole ? [`role:${input.targetRole}`] : []),
        ];
        if (this.hasActiveWaiter(waiterCandidates)) {
          const peerMsg = this.manager.store.appendPeerMessage({
            from: input.fromCanonical,
            fromLabel: input.fromLabel,
            to: input.targetCanonical,
            toLabel: input.targetLabel,
            kind: input.kind,
            priority: input.priority,
            title: input.title,
            message: input.body,
            workflowId: input.workflowId,
            taskId: input.taskId,
            files: input.files,
            artifacts: input.artifacts,
            replyToId: input.replyToId,
            requiresReply: input.requiresReply,
            deliveryStatus: "delivered_live",
            deliveredTo: [input.targetCanonical],
          });
          this.peerEvents.emit("message", peerMsg);
          const codexWake: CodexWakeResult = {
            woken: true,
            sessionId: input.targetSessionId,
            method: "live_waiter",
          };
          return {
            ok: true,
            message: peerMsg,
            delivery: "delivered_live",
            targetPeer: input.targetCanonical,
            codexWake,
            deliveryHint: `Delivered immediately to active Codex long-poll waiter on ${input.targetCanonical}.`,
          };
        }
      }

      try {
        const sendResult = await this.manager.sendMessage({
          sessionId: input.targetKind === "peer" ? input.targetSessionId : undefined,
          role: input.targetRole,
          mode: input.targetKind === "new_codex" ? "start" : "auto",
          message: input.envelopeText,
          cwd: input.cwd,
          model: input.model,
          effort: input.effort,
          sandbox: input.sandbox,
          name: input.targetKind === "new_codex" ? truncateText(input.title, 60) : undefined,
          handoffFrom: input.fromCanonical,
          waitSeconds: input.waitSeconds ?? 0,
        });

        const canonicalTo = `codex:${sendResult.sessionId}`;
        this.manager.store.upsertPeer({
          peerId: canonicalTo,
          platform: "codex",
          sessionId: sendResult.sessionId,
          shortId: sendResult.sessionId.slice(0, 8),
          role: sendResult.role,
          cwd: input.cwd,
          workflowIds: input.workflowId ? [input.workflowId] : undefined,
        });
        input.addWorkflowParticipant(canonicalTo);

        const peerMsg = this.manager.store.appendPeerMessage({
          from: input.fromCanonical,
          fromLabel: input.fromLabel,
          to: canonicalTo,
          toLabel: input.targetLabel,
          kind: input.kind,
          priority: input.priority,
          title: input.title,
          message: input.body,
          workflowId: input.workflowId,
          taskId: input.taskId,
          files: input.files,
          artifacts: input.artifacts,
          replyToId: input.replyToId,
          requiresReply: input.requiresReply,
          deliveryStatus: "delivered_live",
          deliveredTo: [canonicalTo],
        });
        this.peerEvents.emit("message", peerMsg);
        const codexWake: CodexWakeResult = {
          woken: true,
          sessionId: sendResult.sessionId,
          method: "app_server",
          action: sendResult.action,
        };
        return {
          ok: true,
          message: peerMsg,
          delivery: "delivered_live",
          targetPeer: canonicalTo,
          sendResult,
          codexWake,
          deliveryHint: `Delivered live and woke Codex session ${canonicalTo} (${sendResult.action}).`,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (err instanceof CodexAuthChangedError) throw err;
        const isWriterLock = isCodexWriterLockError(errMsg);
        const reason: CodexWakeResult["reason"] = /not found|ENOENT|cannot find codex/i.test(errMsg)
          ? "codex_binary_missing"
          : isWriterLock
            ? "active_writer_locked"
            : "rpc_error";
        const canonicalTo = input.targetCanonical;
        const peerMsg = this.manager.store.appendPeerMessage({
          from: input.fromCanonical,
          fromLabel: input.fromLabel,
          to: canonicalTo,
          toLabel: input.targetLabel,
          kind: input.kind,
          priority: input.priority,
          title: input.title,
          message: input.body,
          workflowId: input.workflowId,
          taskId: input.taskId,
          files: input.files,
          artifacts: input.artifacts,
          replyToId: input.replyToId,
          requiresReply: input.requiresReply,
          deliveryStatus: "queued",
        });
        this.peerEvents.emit("message", peerMsg);
        const codexWake: CodexWakeResult = {
          woken: false,
          sessionId: input.targetSessionId,
          method: "app_server",
          reason,
          error: errMsg,
        };
        return {
          ok: true,
          message: peerMsg,
          delivery: "queued_for_codex",
          targetPeer: canonicalTo,
          codexWake,
          deliveryHint: isWriterLock
            ? `Queued for ${canonicalTo}: currently locked by an active external writer (e.g. Codex Desktop). The message will be injected via Codex lifecycle hooks on next turn/stop or read via get_peer_messages; to run in parallel without waiting, target "new:codex" or a role slot.`
            : `Queued for target Codex session (live wake failed: ${errMsg}).`,
        };
      }
    }

    const canonicalTo = input.targetCanonical;
    if (input.targetKind === "peer" && input.targetSessionId) {
      this.manager.store.upsertPeer({
        peerId: canonicalTo,
        platform: "codex",
        sessionId: input.targetSessionId,
        shortId: input.targetSessionId.slice(0, 8),
        role: input.targetRole,
        workflowIds: input.workflowId ? [input.workflowId] : undefined,
      });
      input.addWorkflowParticipant(canonicalTo);
    }
    const peerMsg = this.manager.store.appendPeerMessage({
      from: input.fromCanonical,
      fromLabel: input.fromLabel,
      to: canonicalTo,
      toLabel: input.targetLabel,
      kind: input.kind,
      priority: input.priority,
      title: input.title,
      message: input.body,
      workflowId: input.workflowId,
      taskId: input.taskId,
      files: input.files,
      artifacts: input.artifacts,
      replyToId: input.replyToId,
      requiresReply: input.requiresReply,
      noAutoWake: input.deliverLive === false,
      deliveryStatus: "queued",
    });
    this.peerEvents.emit("message", peerMsg);
    return {
      ok: true,
      message: peerMsg,
      delivery: "queued",
      targetPeer: canonicalTo,
      deliveryHint: isSelf
        ? "Queued for target Codex session (self-addressed; skipped live wake)."
        : "Queued for target Codex session (deliver_live=false).",
    };
  }

  public async sendPeerMessage(opts: SendPeerMessageOptions): Promise<SendPeerMessageResult> {
    const title = opts.title?.trim();
    const body = opts.message?.trim();
    if (!title || !body) {
      throw new Error("Both title and message are required for send_peer_message.");
    }

    const kind: PeerMessageKind = opts.kind ?? "message";
    const priority: "normal" | "high" =
      opts.priority ?? (kind === "blocker" || kind === "task" ? "high" : "normal");

    const fromCanonical =
      (await this.normalizeOptionalPeerId(opts.fromSession)) ??
      (this.env.ANTIGRAVITY_CONVERSATION_ID?.trim()
        ? `agy:${this.env.ANTIGRAVITY_CONVERSATION_ID.trim()}`
        : "orchestrator");

    const resolvedTarget = await this.resolvePeerAddress(opts.to, { allowUnseenExplicit: true });
    const workflowId =
      opts.workflowId?.trim() ||
      (resolvedTarget.kind === "workflow" ? resolvedTarget.workflowId : undefined);

    const envelopeText = this.buildPeerEnvelopePrompt({
      from: fromCanonical,
      fromLabel: opts.fromLabel,
      kind,
      priority,
      title,
      message: body,
      workflowId,
      taskId: opts.taskId,
      files: opts.files,
      artifacts: opts.artifacts,
      replyToId: opts.replyToId,
      requiresReply: opts.requiresReply,
    });

    const addWorkflowParticipant = (peerId?: string) => {
      if (!workflowId || !peerId) return;
      if (!peerId.startsWith("agy:") && !peerId.startsWith("codex:") && !peerId.startsWith("claude:")) return;
      const existingWf = this.manager.store.getWorkflow(workflowId);
      if (!existingWf) return;
      if (!existingWf.participants.includes(peerId)) {
        this.manager.store.mutateWorkflow(workflowId, (wf) => {
          if (!wf.participants.includes(peerId)) {
            wf.participants.push(peerId);
          }
        });
      }
    };
    addWorkflowParticipant(fromCanonical);

    // 1. Target is Codex (existing peer, role slot, or new:codex)
    if (
      resolvedTarget.kind === "new_codex" ||
      resolvedTarget.kind === "codex_role" ||
      (resolvedTarget.kind === "peer" && resolvedTarget.platform === "codex")
    ) {
      return this.deliverDirectCodexPeerMessage({
        fromCanonical,
        fromLabel: opts.fromLabel,
        targetKind: resolvedTarget.kind,
        targetCanonical: resolvedTarget.canonical,
        targetSessionId: resolvedTarget.kind === "peer" ? resolvedTarget.sessionId : undefined,
        targetRole:
          resolvedTarget.kind === "codex_role"
            ? resolvedTarget.role
            : resolvedTarget.kind === "peer"
              ? resolvedTarget.role
              : undefined,
        targetLabel: resolvedTarget.label,
        kind,
        priority,
        title,
        body,
        envelopeText,
        workflowId,
        taskId: opts.taskId,
        files: opts.files,
        artifacts: opts.artifacts,
        replyToId: opts.replyToId,
        requiresReply: opts.requiresReply,
        deliverLive: opts.deliverLive,
        cwd: opts.cwd,
        model: opts.model,
        effort: opts.effort,
        sandbox: opts.sandbox,
        waitSeconds: opts.waitSeconds,
        addWorkflowParticipant,
      });
    }

    // 2. Target is new:agy (spawn a new Antigravity conversation)
    if (resolvedTarget.kind === "new_agy") {
      const agyConversation = await triggerAgyConversation(
        {
          title: `[Hoshi Flow] ${title}`,
          promptText: envelopeText,
          tags: ["hoshi-flow", kind, ...(workflowId ? [workflowId] : [])],
          model: opts.model,
          cwd: opts.cwd,
        },
        this.env,
        this.manager.store,
      );

      const canonicalTo =
        agyConversation.created && agyConversation.conversationId
          ? `agy:${agyConversation.conversationId}`
          : "new:agy";

      if (agyConversation.created && agyConversation.conversationId) {
        this.manager.store.upsertPeer({
          peerId: canonicalTo,
          platform: "agy",
          sessionId: agyConversation.conversationId,
          shortId: agyConversation.conversationId.slice(0, 8),
          title,
          cwd: opts.cwd,
          workflowIds: workflowId ? [workflowId] : undefined,
        });
        addWorkflowParticipant(canonicalTo);
      }

      const peerMsg = this.manager.store.appendPeerMessage({
        from: fromCanonical,
        fromLabel: opts.fromLabel,
        to: canonicalTo,
        toLabel: agyConversation.created ? `AGY: ${title}` : "New AGY (pending spawn)",
        kind,
        priority,
        title,
        message: body,
        workflowId,
        taskId: opts.taskId,
        files: opts.files,
        artifacts: opts.artifacts,
        replyToId: opts.replyToId,
        requiresReply: opts.requiresReply,
        deliveryStatus: agyConversation.created ? "delivered_live" : "queued",
        deliveredTo: agyConversation.created ? [canonicalTo] : undefined,
      });
      this.peerEvents.emit("message", peerMsg);

      return {
        ok: true,
        message: peerMsg,
        delivery: agyConversation.created ? "delivered_live" : "queued_for_agy",
        targetPeer: canonicalTo,
        agyConversation,
        deliveryHint: agyConversation.created
          ? `Spawned new AGY conversation ${canonicalTo} via ${agyConversation.method ?? "conversation_service"}.`
          : `${agyConversation.error || buildAgyLsMissingHint()} You can also use agyConversation.launchPayload via ConversationService/CreateConversation from shell, or address an existing agy:<id> conversation.`,
      };
    }

    // 3. Target is an existing AGY conversation (same-origin AGY <-> AGY, Codex -> AGY, or Claude -> AGY)
    if (resolvedTarget.kind === "peer" && resolvedTarget.platform === "agy") {
      this.manager.store.upsertPeer({
        peerId: resolvedTarget.canonical,
        platform: "agy",
        sessionId: resolvedTarget.sessionId,
        shortId: resolvedTarget.sessionId.slice(0, 8),
        workflowIds: workflowId ? [workflowId] : undefined,
      });
      addWorkflowParticipant(resolvedTarget.canonical);

      const delivered = await this.deliverDirectAgyPeerMessage({
        fromCanonical,
        fromLabel: opts.fromLabel,
        targetCanonical: resolvedTarget.canonical,
        targetSessionId: resolvedTarget.sessionId,
        targetLabel: resolvedTarget.label,
        kind,
        priority,
        title,
        message: body,
        workflowId,
        taskId: opts.taskId,
        files: opts.files,
        artifacts: opts.artifacts,
        replyToId: opts.replyToId,
        requiresReply: opts.requiresReply,
        deliverLive: opts.deliverLive,
      });

      return {
        ok: true,
        message: delivered.message,
        delivery: delivered.delivery,
        targetPeer: resolvedTarget.canonical,
        agyWake: delivered.agyWake,
        deliveryHint: delivered.deliveryHint,
      };
    }

    // 3b. Target is a Claude Desktop / Claude Code peer (or new:claude)
    if (
      resolvedTarget.kind === "new_claude" ||
      (resolvedTarget.kind === "peer" && resolvedTarget.platform === "claude")
    ) {
      if (resolvedTarget.kind === "peer") {
        this.manager.store.upsertPeer({
          peerId: resolvedTarget.canonical,
          platform: "claude",
          sessionId: resolvedTarget.sessionId,
          shortId: resolvedTarget.sessionId.slice(0, 8),
          workflowIds: workflowId ? [workflowId] : undefined,
        });
        addWorkflowParticipant(resolvedTarget.canonical);
      }

      const delivered = await this.deliverDirectClaudePeerMessage({
        fromCanonical,
        fromLabel: opts.fromLabel,
        targetCanonical: resolvedTarget.canonical,
        targetSessionId: resolvedTarget.kind === "peer" ? resolvedTarget.sessionId : undefined,
        targetLabel: resolvedTarget.label,
        forceNewSession: resolvedTarget.kind === "new_claude",
        kind,
        priority,
        title,
        message: body,
        workflowId,
        taskId: opts.taskId,
        files: opts.files,
        artifacts: opts.artifacts,
        replyToId: opts.replyToId,
        requiresReply: opts.requiresReply,
        deliverLive: opts.deliverLive,
        cwd: opts.cwd,
        model: opts.model,
        effort: opts.effort,
        sandbox: opts.sandbox,
        waitSeconds: opts.waitSeconds,
      });

      return {
        ok: true,
        message: delivered.message,
        delivery: delivered.delivery,
        targetPeer: delivered.targetPeer,
        claudeWake: delivered.claudeWake,
        deliveryHint: delivered.deliveryHint,
      };
    }

    // 4. Target is workflow:<wfId> or broadcast
    const peerMsg = this.manager.store.appendPeerMessage({
      from: fromCanonical,
      fromLabel: opts.fromLabel,
      to: resolvedTarget.canonical,
      toLabel: resolvedTarget.label,
      kind,
      priority,
      title,
      message: body,
      workflowId,
      taskId: opts.taskId,
      files: opts.files,
      artifacts: opts.artifacts,
      replyToId: opts.replyToId,
      requiresReply: opts.requiresReply,
      deliveryStatus: "queued",
    });
    this.peerEvents.emit("message", peerMsg);
    return {
      ok: true,
      message: peerMsg,
      delivery: "broadcast_queued",
      targetPeer: resolvedTarget.canonical,
    };
  }

  public async getPeerMessages(opts: GetPeerMessagesOptions = {}): Promise<{
    targetPeer: string;
    messages: PeerMessage[];
    lastSeq: number;
    ackedCount: number;
    unreadCount: number;
    timedOutWait?: boolean;
  }> {
    let targetPeer = "all";
    if (opts.sessionRef && opts.sessionRef.trim() && opts.sessionRef.trim().toLowerCase() !== "all") {
      const resolved = await this.resolvePeerAddress(opts.sessionRef, {
        allowUnseenExplicit: true,
        allowAll: true,
      });
      targetPeer = resolved.canonical;
      if (resolved.kind === "peer") {
        this.manager.store.upsertPeer({
          peerId: resolved.canonical,
          platform: resolved.platform,
          sessionId: resolved.sessionId,
          shortId: resolved.sessionId.slice(0, 8),
          role: resolved.role,
        });
      }
    }

    let ackedCount = 0;
    if (typeof opts.ackUpToSeq === "number") {
      ackedCount = this.manager.store.markPeerMessagesRead(
        opts.ackUpToSeq,
        targetPeer === "all" ? undefined : targetPeer,
      );
    }

    const query = () =>
      this.manager.store.listPeerMessages({
        targetPeer,
        workflowId: opts.workflowId,
        unreadOnly: opts.unreadOnly,
        sinceSeq: opts.sinceSeq,
        limit: opts.limit ?? 30,
      });

    let current = query();
    let timedOutWait = false;

    const waitSec = Math.max(0, Math.min(opts.waitSeconds ?? 0, 120));
    if (current.messages.length === 0 && waitSec > 0) {
      if (targetPeer !== "all") {
        this.activePeerWaiters.set(targetPeer, (this.activePeerWaiters.get(targetPeer) ?? 0) + 1);
      }
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (timedOut: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          clearInterval(poll);
          this.peerEvents.off("message", onMessage);
          if (targetPeer !== "all") {
            const remaining = (this.activePeerWaiters.get(targetPeer) ?? 1) - 1;
            if (remaining <= 0) this.activePeerWaiters.delete(targetPeer);
            else this.activePeerWaiters.set(targetPeer, remaining);
          }
          timedOutWait = timedOut;
          resolve();
        };

        const check = () => {
          const next = query();
          if (next.messages.length > 0) {
            current = next;
            finish(false);
          }
        };

        const onMessage = () => check();
        this.peerEvents.on("message", onMessage);

        // Cross-process poll (for messages written by AGY hooks or Codex stdio fallback).
        const poll = setInterval(check, 350);
        poll.unref();

        const timeout = setTimeout(() => {
          current = query();
          finish(current.messages.length === 0);
        }, waitSec * 1000);
        timeout.unref();
      });
    }

    const unreadCount = this.manager.store.listPeerMessages({
      targetPeer,
      workflowId: opts.workflowId,
      unreadOnly: true,
      limit: 200,
    }).messages.length;

    return {
      targetPeer,
      messages: current.messages,
      lastSeq: current.lastSeq,
      ackedCount,
      unreadCount,
      timedOutWait,
    };
  }

  public async createWorkflow(opts: CreateWorkflowOptions): Promise<
    {
      ok: boolean;
      workflow: WorkflowRun;
    } & WorkflowComputedSummary
  > {
    const title = opts.title?.trim();
    const goal = opts.goal?.trim();
    if (!title || !goal) {
      throw new Error("Both title and goal are required to create a workflow.");
    }

    const now = new Date().toISOString();
    const workflowId = `wf_${crypto.randomBytes(4).toString("hex")}`;
    const owner = await this.normalizeOptionalPeerId(
      opts.owner ?? (this.env.ANTIGRAVITY_CONVERSATION_ID ? `agy:${this.env.ANTIGRAVITY_CONVERSATION_ID}` : undefined),
    );

    const template: WorkflowTemplate = opts.template ?? "custom";
    const taskInputs =
      opts.tasks && opts.tasks.length > 0 ? opts.tasks : buildTemplateTasks(template, owner);

    const participantSet = new Set<string>();
    const isPeerAddress = (id?: string) =>
      Boolean(id && (id.startsWith("agy:") || id.startsWith("codex:") || id.startsWith("claude:")));
    if (isPeerAddress(owner)) {
      participantSet.add(owner!);
    }
    for (const p of opts.participants ?? []) {
      const normalized = await this.normalizeOptionalPeerId(p);
      if (isPeerAddress(normalized)) {
        participantSet.add(normalized!);
      }
    }

    const tasks: WorkflowTask[] = [];
    for (let i = 0; i < taskInputs.length; i += 1) {
      const item = taskInputs[i];
      const taskId = item.taskId?.trim() || `t${i + 1}`;
      const normalizedAssignee = item.assignee
        ? await this.normalizeOptionalPeerId(item.assignee)
        : undefined;
      if (isPeerAddress(normalizedAssignee)) {
        participantSet.add(normalizedAssignee!);
      }
      const inferredPlatform: SessionPlatform | undefined =
        item.assigneePlatform ??
        (normalizedAssignee?.startsWith("agy:")
          ? "agy"
          : normalizedAssignee?.startsWith("claude:")
            ? "claude"
            : normalizedAssignee?.startsWith("codex:") || item.role
              ? "codex"
              : undefined);

      tasks.push({
        taskId,
        title: item.title?.trim() || taskId,
        description: item.description?.trim() || undefined,
        stage: item.stage?.trim() || undefined,
        assignee: normalizedAssignee,
        assigneePlatform: inferredPlatform,
        role: item.role,
        model: item.model ? normalizeModelAlias(item.model) ?? item.model : undefined,
        effort: item.effort,
        dependsOn: item.dependsOn?.length ? Array.from(new Set(item.dependsOn)) : undefined,
        status: "pending",
        progressPct: 0,
        updatedAt: now,
        updatedBy: owner,
      });
    }

    const workflow: WorkflowRun = {
      workflowId,
      title,
      goal,
      cwd: opts.cwd?.trim() || undefined,
      owner,
      participants: Array.from(participantSet),
      status: "active",
      tasks,
      createdAt: now,
      updatedAt: now,
    };

    this.manager.store.saveWorkflow(workflow);

    // Record workflow association on all registered participants.
    for (const p of workflow.participants) {
      const colonIdx = p.indexOf(":");
      if (colonIdx > 0) {
        const platform = p.slice(0, colonIdx) as SessionPlatform;
        const sessionId = p.slice(colonIdx + 1);
        if (platform === "agy" || platform === "codex" || platform === "claude") {
          this.manager.store.upsertPeer({
            peerId: p,
            platform,
            sessionId,
            shortId: sessionId.slice(0, 8),
            workflowIds: [workflowId],
          });
        }
      }
    }

    const initMsg = this.manager.store.appendPeerMessage({
      from: owner ?? "orchestrator",
      to: `workflow:${workflowId}`,
      toLabel: `Workflow: ${title}`,
      kind: "sync",
      priority: "normal",
      title: `Workflow created: ${title}`,
      message: `Goal: ${goal}\nTasks (${tasks.length}): ${tasks.map((t) => `${t.taskId}(${t.title})`).join(", ")}`,
      workflowId,
      deliveryStatus: "queued",
    });
    this.peerEvents.emit("message", initMsg);

    return {
      ok: true,
      workflow,
      ...computeWorkflowSummary(workflow),
    };
  }

  public getWorkflow(opts: { workflowId?: string; includeArchived?: boolean } = {}): Record<string, unknown> {
    if (!opts.workflowId?.trim()) {
      const workflows = this.manager.store.listWorkflows(opts.includeArchived ?? false);
      return {
        workflows: workflows.map((wf) => ({
          ...wf,
          summary: computeWorkflowSummary(wf),
        })),
      };
    }

    const ref = opts.workflowId.trim().replace(/^workflow:/i, "");
    let wf = this.manager.store.getWorkflow(ref);
    if (!wf) {
      const matches = this.manager.store
        .listWorkflows(true)
        .filter((w) => w.workflowId.toLowerCase().startsWith(ref.toLowerCase()));
      if (matches.length === 1) wf = matches[0];
    }
    if (!wf) {
      throw new Error(`Workflow "${opts.workflowId}" not found.`);
    }

    const { messages } = this.manager.store.listPeerMessages({
      workflowId: wf.workflowId,
      limit: 30,
    });
    return {
      workflow: wf,
      ...computeWorkflowSummary(wf),
      recentMessages: messages,
    };
  }

  public async updateWorkflowTask(opts: UpdateWorkflowTaskOptions): Promise<
    {
      ok: boolean;
      workflow: WorkflowRun;
      task?: WorkflowTask;
      newlyUnblockedTaskIds: string[];
      notifications: PeerMessage[];
    } & WorkflowComputedSummary
  > {
    const wfId = opts.workflowId?.trim().replace(/^workflow:/i, "");
    if (!wfId) throw new Error("workflow_id is required.");

    const existingBefore = this.manager.store.getWorkflow(wfId);
    if (!existingBefore) throw new Error(`Workflow "${wfId}" not found.`);

    const readyBefore = new Set(computeWorkflowSummary(existingBefore).readyTaskIds);
    const updatedBy =
      (await this.normalizeOptionalPeerId(opts.updatedBy)) ??
      (this.env.ANTIGRAVITY_CONVERSATION_ID
        ? `agy:${this.env.ANTIGRAVITY_CONVERSATION_ID}`
        : "orchestrator");
    const normalizedAssignee = opts.assignee
      ? await this.normalizeOptionalPeerId(opts.assignee)
      : undefined;

    let updatedTask: WorkflowTask | undefined;
    const now = new Date().toISOString();

    const workflow = this.manager.store.mutateWorkflow(wfId, (wf) => {
      if (opts.workflowStatus) {
        wf.status = opts.workflowStatus;
      }

      if (opts.addTask) {
        const newId = opts.addTask.taskId?.trim() || opts.taskId?.trim() || `t${wf.tasks.length + 1}`;
        const created: WorkflowTask = {
          taskId: newId,
          title: opts.addTask.title?.trim() || newId,
          description: opts.addTask.description?.trim() || undefined,
          stage: opts.addTask.stage?.trim() || undefined,
          assignee: normalizedAssignee ?? opts.addTask.assignee,
          assigneePlatform: opts.addTask.assigneePlatform,
          role: opts.addTask.role ?? opts.role,
          model: opts.addTask.model ? normalizeModelAlias(opts.addTask.model) ?? opts.addTask.model : undefined,
          effort: opts.addTask.effort ?? opts.effort,
          dependsOn: opts.addTask.dependsOn,
          status: opts.status ?? "pending",
          progressPct: opts.progressPct ?? 0,
          progressNote: opts.progressNote,
          files: opts.files,
          artifacts: opts.artifacts,
          resultSummary: opts.resultSummary,
          updatedAt: now,
          updatedBy,
        };
        wf.tasks.push(created);
        updatedTask = { ...created };
      } else if (opts.taskId?.trim()) {
        const task = wf.tasks.find((t) => t.taskId === opts.taskId.trim());
        if (!task) {
          throw new Error(`Task "${opts.taskId}" not found in workflow "${wfId}".`);
        }
        if (opts.status) task.status = opts.status;
        if (typeof opts.progressPct === "number") {
          task.progressPct = Math.max(0, Math.min(100, Math.round(opts.progressPct)));
        } else if (opts.status === "done") {
          task.progressPct = 100;
        } else if (opts.status === "in_review" && (task.progressPct ?? 0) < 80) {
          task.progressPct = 80;
        }
        if (opts.progressNote !== undefined) task.progressNote = opts.progressNote;
        if (opts.resultSummary !== undefined) task.resultSummary = opts.resultSummary;
        if (opts.files?.length) task.files = mergeUniqueStrings(task.files, opts.files);
        if (opts.artifacts?.length) task.artifacts = mergeUniqueStrings(task.artifacts, opts.artifacts);
        if (normalizedAssignee) {
          task.assignee = normalizedAssignee;
          if (normalizedAssignee.startsWith("agy:")) task.assigneePlatform = "agy";
          else if (normalizedAssignee.startsWith("codex:")) task.assigneePlatform = "codex";
          else if (normalizedAssignee.startsWith("claude:")) task.assigneePlatform = "claude";
          if (
            (normalizedAssignee.startsWith("agy:") ||
              normalizedAssignee.startsWith("codex:") ||
              normalizedAssignee.startsWith("claude:")) &&
            !wf.participants.includes(normalizedAssignee)
          ) {
            wf.participants.push(normalizedAssignee);
          }
        }
        if (opts.role) task.role = opts.role;
        if (opts.model) task.model = normalizeModelAlias(opts.model) ?? opts.model;
        if (opts.effort) task.effort = opts.effort;
        task.updatedAt = now;
        task.updatedBy = updatedBy;
        updatedTask = { ...task };
      }

      if (
        (updatedBy.startsWith("agy:") ||
          updatedBy.startsWith("codex:") ||
          updatedBy.startsWith("claude:")) &&
        !wf.participants.includes(updatedBy)
      ) {
        wf.participants.push(updatedBy);
      }

      // Auto-sync workflow status unless explicitly overridden.
      if (!opts.workflowStatus && wf.tasks.length > 0) {
        const allDone = wf.tasks.every((t) => t.status === "done");
        if (allDone && wf.status === "active") {
          wf.status = "completed";
        } else if (!allDone && wf.status === "completed") {
          wf.status = "active";
        }
      }

      return { ...wf, tasks: wf.tasks.map((t) => ({ ...t })) };
    });

    if (workflow.status === "archived") {
      this.manager.store.cleanupArchivedWorkflow(workflow.workflowId);
    }

    const summaryAfter = computeWorkflowSummary(workflow);
    const newlyUnblockedTaskIds = summaryAfter.readyTaskIds.filter((id) => !readyBefore.has(id));
    const notifications: PeerMessage[] = [];

    if (updatedTask) {
      const isUrgent =
        updatedTask.status === "blocked" ||
        updatedTask.status === "failed" ||
        updatedTask.status === "done" ||
        updatedTask.status === "in_review";
      const msgKind: PeerMessageKind =
        updatedTask.status === "blocked" || updatedTask.status === "failed" ? "blocker" : "progress";

      const detailLines = [
        `Task: ${updatedTask.taskId} (${updatedTask.title}) -> ${updatedTask.status} (${updatedTask.progressPct ?? 0}%)`,
        updatedTask.progressNote ? `Note: ${updatedTask.progressNote}` : "",
        updatedTask.resultSummary ? `Summary: ${updatedTask.resultSummary}` : "",
        updatedTask.files?.length ? `Files: ${updatedTask.files.join(", ")}` : "",
        newlyUnblockedTaskIds.length > 0
          ? `Newly unblocked tasks: ${newlyUnblockedTaskIds.join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n");

      // 1. Broadcast sync to workflow channel
      const wfMsg = this.manager.store.appendPeerMessage({
        from: updatedBy,
        to: `workflow:${workflow.workflowId}`,
        toLabel: `Workflow: ${workflow.title}`,
        kind: msgKind,
        priority: isUrgent ? "high" : "normal",
        title: `[${workflow.workflowId}/${updatedTask.taskId}] ${updatedTask.status}: ${updatedTask.title}`,
        message: detailLines,
        workflowId: workflow.workflowId,
        taskId: updatedTask.taskId,
        files: updatedTask.files,
        artifacts: updatedTask.artifacts,
        deliveryStatus: "queued",
      });
      this.peerEvents.emit("message", wfMsg);
      notifications.push(wfMsg);

      const deliverWorkflowAlert = async (alert: {
        targetPeer: string;
        kind: PeerMessageKind;
        title: string;
        message: string;
        taskId: string;
        files?: string[];
        artifacts?: string[];
      }): Promise<PeerMessage> => {
        if (alert.targetPeer.startsWith("agy:")) {
          const delivered = await this.deliverDirectAgyPeerMessage({
            fromCanonical: updatedBy,
            targetCanonical: alert.targetPeer,
            targetSessionId: alert.targetPeer.slice("agy:".length),
            kind: alert.kind,
            priority: "high",
            title: alert.title,
            message: alert.message,
            workflowId: workflow.workflowId,
            taskId: alert.taskId,
            files: alert.files,
            artifacts: alert.artifacts,
          });
          return delivered.message;
        }
        if (alert.targetPeer.startsWith("claude:")) {
          const delivered = await this.deliverDirectClaudePeerMessage({
            fromCanonical: updatedBy,
            targetCanonical: alert.targetPeer,
            targetSessionId: alert.targetPeer.slice("claude:".length),
            kind: alert.kind,
            priority: "high",
            title: alert.title,
            message: alert.message,
            workflowId: workflow.workflowId,
            taskId: alert.taskId,
            files: alert.files,
            artifacts: alert.artifacts,
            cwd: workflow.cwd,
          });
          return delivered.message;
        }
        const strippedRole = alert.targetPeer.startsWith("role:")
          ? alert.targetPeer.slice("role:".length)
          : alert.targetPeer;
        if (alert.targetPeer.startsWith("codex:") || isSessionRole(strippedRole)) {
          const explicitRole = isSessionRole(strippedRole) ? strippedRole : undefined;
          const sessionId = explicitRole
            ? this.manager.store.getRoleBinding(explicitRole)
            : alert.targetPeer.slice("codex:".length);
          const role = explicitRole ?? (sessionId ? this.manager.store.getSessionRole(sessionId) : undefined);
          const envelopeText = this.buildPeerEnvelopePrompt({
            from: updatedBy,
            kind: alert.kind,
            priority: "high",
            title: alert.title,
            message: alert.message,
            workflowId: workflow.workflowId,
            taskId: alert.taskId,
            files: alert.files,
            artifacts: alert.artifacts,
          });
          const delivered = await this.deliverDirectCodexPeerMessage({
            fromCanonical: updatedBy,
            targetKind: sessionId ? "peer" : "codex_role",
            targetCanonical: sessionId ? `codex:${sessionId}` : `role:${strippedRole}`,
            targetSessionId: sessionId,
            targetRole: role,
            kind: alert.kind,
            priority: "high",
            title: alert.title,
            body: alert.message,
            envelopeText,
            workflowId: workflow.workflowId,
            taskId: alert.taskId,
            files: alert.files,
            artifacts: alert.artifacts,
            cwd: workflow.cwd,
            addWorkflowParticipant: (peerId) => {
              if (!peerId) return;
              const cur = this.manager.store.getWorkflow(workflow.workflowId);
              if (cur && !cur.participants.includes(peerId)) {
                this.manager.store.mutateWorkflow(workflow.workflowId, (w) => {
                  if (!w.participants.includes(peerId)) w.participants.push(peerId);
                });
              }
            },
          });
          return delivered.message;
        }
        const fallbackMsg = this.manager.store.appendPeerMessage({
          from: updatedBy,
          to: alert.targetPeer,
          kind: alert.kind,
          priority: "high",
          title: alert.title,
          message: alert.message,
          workflowId: workflow.workflowId,
          taskId: alert.taskId,
          files: alert.files,
          artifacts: alert.artifacts,
          deliveryStatus: "queued",
        });
        this.peerEvents.emit("message", fallbackMsg);
        return fallbackMsg;
      };

      // 2. Direct alert to workflow owner when important state changes happen (live-wakes AGY, Codex, and Claude!)
      if (isUrgent && workflow.owner && workflow.owner !== updatedBy) {
        const ownerMsg = await deliverWorkflowAlert({
          targetPeer: workflow.owner,
          kind: msgKind,
          title: `[Workflow ${workflow.workflowId}] ${updatedTask.taskId} ${updatedTask.status}`,
          message: detailLines,
          taskId: updatedTask.taskId,
          files: updatedTask.files,
          artifacts: updatedTask.artifacts,
        });
        notifications.push(ownerMsg);
      }

      // 3. Direct unblock notification to assignees of newly unblocked downstream tasks (live-wakes AGY, Codex, and Claude!)
      for (const unblockedId of newlyUnblockedTaskIds) {
        const nextTask = workflow.tasks.find((t) => t.taskId === unblockedId);
        if (!nextTask?.assignee || nextTask.assignee === updatedBy) continue;
        if (nextTask.assignee === workflow.owner && isUrgent) continue; // Avoid duplicate mail to owner
        const unblockBody = [
          `Upstream task "${updatedTask.taskId}" completed.`,
          `Your task "${nextTask.taskId}" (${nextTask.title}) is now unblocked and ready to start.`,
          updatedTask.resultSummary ? `Upstream summary: ${updatedTask.resultSummary}` : "",
          updatedTask.files?.length ? `Upstream files: ${updatedTask.files.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        const unblockMsg = await deliverWorkflowAlert({
          targetPeer: nextTask.assignee,
          kind: "sync",
          title: `[Workflow ${workflow.workflowId}] Task "${nextTask.taskId}" is now ready`,
          message: unblockBody,
          taskId: nextTask.taskId,
          files: updatedTask.files,
        });
        notifications.push(unblockMsg);
      }
    }

    return {
      ok: true,
      workflow,
      task: updatedTask,
      newlyUnblockedTaskIds,
      notifications,
      ...summaryAfter,
    };
  }

  public async dispatchWorkflowTask(opts: DispatchWorkflowTaskOptions): Promise<{
    ok: boolean;
    workflow: WorkflowRun;
    task: WorkflowTask;
    dispatchResult: SendPeerMessageResult;
  }> {
    const wfId = opts.workflowId?.trim().replace(/^workflow:/i, "");
    const wf = this.manager.store.getWorkflow(wfId);
    if (!wf) throw new Error(`Workflow "${opts.workflowId}" not found.`);

    const task = wf.tasks.find((t) => t.taskId === opts.taskId?.trim());
    if (!task) throw new Error(`Task "${opts.taskId}" not found in workflow "${wfId}".`);

    const taskMap = new Map(wf.tasks.map((t) => [t.taskId, t]));
    const incompleteDeps = (task.dependsOn ?? []).filter((depId) => {
      const dep = taskMap.get(depId);
      return !dep || dep.status !== "done";
    });
    if (incompleteDeps.length > 0 && !opts.force) {
      throw new Error(
        `Task "${task.taskId}" is waiting on incomplete dependencies: ${incompleteDeps.join(", ")}. Pass force: true to dispatch anyway.`,
      );
    }

    const target =
      opts.target?.trim() ||
      task.assignee?.trim() ||
      task.role ||
      (task.assigneePlatform === "agy"
        ? "new:agy"
        : task.assigneePlatform === "claude"
          ? "claude"
          : "dev");

    const upstreamSummaries: string[] = [];
    const upstreamFiles = new Set<string>();
    for (const depId of task.dependsOn ?? []) {
      const dep = taskMap.get(depId);
      if (!dep) continue;
      for (const f of dep.files ?? []) upstreamFiles.add(f);
      upstreamSummaries.push(
        `- [${dep.taskId}] ${dep.title} (${dep.status}): ${dep.resultSummary || dep.progressNote || "Completed."}`,
      );
    }

    const briefLines = [
      `Workflow: ${wf.title} (${wf.workflowId})`,
      `Goal: ${wf.goal}`,
      wf.cwd ? `Workspace: ${wf.cwd}` : "",
      "",
      `Assigned Task: [${task.taskId}] ${task.title}`,
      task.stage ? `Stage: ${task.stage}` : "",
      task.description ? `Description: ${task.description}` : "",
      upstreamSummaries.length > 0 ? `\nUpstream Completed Tasks:\n${upstreamSummaries.join("\n")}` : "",
      opts.instructions?.trim() ? `\nAdditional Instructions:\n${opts.instructions.trim()}` : "",
    ];

    const dispatchedBy =
      opts.dispatchedBy ??
      wf.owner ??
      (this.env.ANTIGRAVITY_CONVERSATION_ID
        ? `agy:${this.env.ANTIGRAVITY_CONVERSATION_ID}`
        : "orchestrator");

    const dispatchResult = await this.sendPeerMessage({
      fromSession: dispatchedBy,
      to: target,
      title: `[${wf.workflowId}/${task.taskId}] ${task.title}`,
      message: briefLines.filter(Boolean).join("\n"),
      kind: "task",
      priority: "high",
      workflowId: wf.workflowId,
      taskId: task.taskId,
      files: upstreamFiles.size > 0 ? Array.from(upstreamFiles) : task.files,
      cwd: wf.cwd,
      model: opts.model ?? task.model,
      effort: opts.effort ?? task.effort,
      sandbox: opts.sandbox,
      deliverLive: true,
      waitSeconds: opts.waitSeconds ?? 0,
    });

    const now = new Date().toISOString();
    let updatedTask!: WorkflowTask;
    const updatedWorkflow = this.manager.store.mutateWorkflow(wf.workflowId, (draft) => {
      const t = draft.tasks.find((item) => item.taskId === task.taskId)!;
      if (t.status === "pending" || t.status === "blocked") {
        t.status = "in_progress";
        if ((t.progressPct ?? 0) < 10) t.progressPct = 10;
      }
      t.dispatchedSessionId = dispatchResult.targetPeer;
      if (
        dispatchResult.targetPeer.startsWith("agy:") ||
        dispatchResult.targetPeer.startsWith("codex:") ||
        dispatchResult.targetPeer.startsWith("claude:")
      ) {
        t.assignee = dispatchResult.targetPeer;
        t.assigneePlatform = dispatchResult.targetPeer.startsWith("agy:")
          ? "agy"
          : dispatchResult.targetPeer.startsWith("claude:")
            ? "claude"
            : "codex";
        if (!draft.participants.includes(dispatchResult.targetPeer)) {
          draft.participants.push(dispatchResult.targetPeer);
        }
      }
      t.updatedAt = now;
      t.updatedBy = dispatchedBy;
      updatedTask = { ...t };
      return { ...draft, tasks: draft.tasks.map((item) => ({ ...item })) };
    });

    return {
      ok: true,
      workflow: updatedWorkflow,
      task: updatedTask,
      dispatchResult,
    };
  }

  private readClaudePeerBusFallbackContext(canonical: string, turnLimit: number): SessionContextPacket {
    const peer = this.manager.store.readState().peers[canonical];
    const peerIdShort = canonical.replace(/^claude:/, "").slice(0, 8);
    const { messages } = this.manager.store.listPeerMessages({ targetPeer: canonical, limit: turnLimit * 2 });
    const { messages: sent } = this.manager.store.listPeerMessages({ fromPeer: canonical, limit: turnLimit * 2 });
    const combined = [...messages, ...sent]
      .filter((m, idx, arr) => arr.findIndex((x) => x.id === m.id) === idx)
      .sort((a, b) => a.seq - b.seq)
      .slice(-turnLimit);
    const recentTurns: SessionContextTurn[] = combined.map((m) => ({
      turnId: `pmsg_${m.seq}`,
      user: m.to === canonical ? `[${m.from} → ${m.kind}] ${m.title}\n${m.message}` : "",
      assistant: m.from === canonical ? `[→ ${m.to} / ${m.kind}] ${m.title}\n${m.message}` : "",
      files: m.files,
    }));
    const modifiedFiles = Array.from(new Set(combined.flatMap((m) => m.files ?? [])));
    const title = peer?.title || canonical;
    const summaryLines = [
      `來源平台：Claude Desktop (${canonical})`,
      `標題：${title}`,
      peer?.cwd ? `工作目錄：${peer.cwd}` : "",
      modifiedFiles.length > 0 ? `相關檔案：${modifiedFiles.join(", ")}` : "",
      "",
      `最近 ${recentTurns.length} 則同儕互動：`,
      ...combined.map((m) => `- #${m.seq} [${m.kind}] ${m.from} → ${m.to} | ${m.title}: ${truncateText(m.message, 400)}`),
    ].filter((l, idx) => l !== "" || idx >= 4);
    return {
      platform: "claude",
      sessionId: canonical.replace(/^claude:/, ""),
      shortId: peerIdShort,
      title,
      cwd: peer?.cwd ?? null,
      status: peer ? "registered" : "standby",
      recentTurns,
      modifiedFiles,
      recentInboxMessages: [],
      handoffSummaryText: summaryLines.join("\n"),
    };
  }

  public async getSessionContext(sessionRef: string, turnLimit = 6): Promise<SessionContextPacket> {
    if (/^claude(:|$)/i.test(sessionRef.trim())) {
      const resolvedPeer = await this.resolvePeerAddress(sessionRef, { allowUnseenExplicit: true });
      const canonical = resolvedPeer.canonical;
      const rawId = canonical.replace(/^claude:/, "");
      const boundId = this.manager.store.getClaudeAliasBinding(canonical)?.sessionId;
      const diskTranscript =
        readClaudeSessionTranscript(rawId, turnLimit, this.env, this.manager.store) ??
        (boundId ? readClaudeSessionTranscript(boundId, turnLimit, this.env, this.manager.store) : null);
      if (diskTranscript) {
        return diskTranscript;
      }
      return this.readClaudePeerBusFallbackContext(canonical, turnLimit);
    }

    const resolved = await this.resolveAnySessionRef(sessionRef);
    if (resolved.platform === "agy") {
      return readAgyConversationTranscript(resolved.id, turnLimit, this.env, this.manager.store);
    }
    if (resolved.platform === "claude") {
      const diskTranscript = readClaudeSessionTranscript(
        resolved.id,
        turnLimit,
        this.env,
        this.manager.store,
      );
      if (diskTranscript) return diskTranscript;
      return this.readClaudePeerBusFallbackContext(`claude:${resolved.id}`, turnLimit);
    }

    const transcript = await this.manager.getSessionTranscript(resolved.id, turnLimit);
    const role = this.manager.store.getSessionRole(resolved.id);
    const { messages } = this.manager.store.listMessages({ sessionId: resolved.id, limit: 15 });

    const modifiedFilesSet = new Set<string>();
    const recentTurns: SessionContextTurn[] = [...transcript.turns]
      .reverse()
      .map((t) => {
        const files = t.fileChanges.flatMap((f) => f.paths);
        for (const f of files) modifiedFilesSet.add(f);
        return {
          turnId: t.turnId,
          user: truncateText(t.userMessages.join("\n"), 1800),
          assistant: truncateText(t.agentMessages.join("\n\n"), 2400),
          files: files.length > 0 ? files : undefined,
          commands:
            t.commands.length > 0 ? t.commands.map((c) => c.command).slice(0, 8) : undefined,
        };
      });

    const title = transcript.thread?.name || transcript.thread?.preview?.slice(0, 60) || resolved.id.slice(0, 8);
    const cwd = transcript.thread?.cwd ?? null;
    const model = transcript.thread?.model ?? null;
    const modifiedFiles = Array.from(modifiedFilesSet);

    const summaryLines = [
      `來源平台：Codex${role ? ` (${getRoleLabel(role)} / ${role})` : ""}`,
      `來源會話 ID：${resolved.id}`,
      `標題：${title}`,
      cwd ? `工作目錄：${cwd}` : "",
      model ? `模型：${model}` : "",
      modifiedFiles.length > 0 ? `近期變更檔案：${modifiedFiles.join(", ")}` : "",
      "",
      `最近 ${recentTurns.length} 回合摘錄：`,
    ].filter((line) => line !== undefined);

    for (let i = 0; i < recentTurns.length; i += 1) {
      const t = recentTurns[i];
      summaryLines.push(`--- 回合 ${i + 1} ---`);
      if (t.user) summaryLines.push(`指令：${truncateText(t.user, 800)}`);
      if (t.assistant) summaryLines.push(`回覆：${truncateText(t.assistant, 1400)}`);
      if (t.files?.length) summaryLines.push(`變更檔案：${t.files.join(", ")}`);
    }

    return {
      platform: "codex",
      sessionId: resolved.id,
      shortId: resolved.id.slice(0, 8),
      title,
      role,
      cwd,
      model,
      archived: resolved.archived ?? false,
      status: transcript.thread?.status?.type ?? "notLoaded",
      recentTurns,
      modifiedFiles,
      recentInboxMessages: messages,
      handoffSummaryText: summaryLines.filter((l, idx) => l !== "" || idx >= 5).join("\n"),
    };
  }

  public async handoffSession(opts: HandoffSessionOptions): Promise<{
    ok: boolean;
    action: HandoffAction;
    sourcePlatform: SessionPlatform;
    sourceSessionId: string;
    targetPlatform: SessionPlatform;
    targetSessionId?: string;
    targetRole?: SessionRole;
    model?: string;
    effort?: ReasoningEffort;
    sendResult?: SendMessageResult;
    agyConversation?: TriggerAgyConversationResult;
    agyWake?: AgyWakeResult;
    claudeWake?: ClaudeWakeResult;
    delivery?: SendPeerMessageResult["delivery"];
    messageId?: string;
    handoffBrief: string;
  }> {
    const context = await this.getSessionContext(opts.sourceSession, 6);
    const targetPlatform: SessionPlatform = opts.targetPlatform ?? "codex";

    const actionLabel =
      opts.action === "review" ? "獨立審查" : opts.action === "resume" ? "續接工作" : "跨會話交接";

    const handoffBrief = [
      `【${actionLabel}｜來源 ${context.platform.toUpperCase()} 會話 ${context.sessionId}】`,
      context.handoffSummaryText,
      "",
      opts.instructions?.trim()
        ? `本次明確指示：\n${opts.instructions.trim()}`
        : opts.action === "review"
          ? "請針對上述來源會話的實作與變更進行嚴格獨立審查（正確性、邊界條件、安全與回歸風險），完成後透過 notify_orchestrator 或 send_peer_message 回報發現。"
          : "請承接上述來源會話的上下文與未完成進度繼續處理，必要時透過 ask_orchestrator 或 send_peer_message 與主控確認。",
    ].join("\n");

    const inboxMsg = this.manager.store.appendMessage({
      direction: targetPlatform === "agy" ? "codex_to_agy" : "agy_to_codex",
      source: "orchestrator",
      fromSessionId: context.sessionId,
      role: opts.targetRole ?? context.role,
      kind: "handoff",
      title: `${actionLabel}：${context.platform}:${context.shortId} → ${targetPlatform}`,
      message: truncateText(handoffBrief, 2000),
      files: context.modifiedFiles.length > 0 ? context.modifiedFiles : undefined,
      suggestedNextAction: opts.instructions,
    });

    if (targetPlatform === "claude") {
      const claudeTarget = opts.targetSession?.trim()
        ? opts.targetSession.trim().startsWith("claude:")
          ? opts.targetSession.trim()
          : `claude:${opts.targetSession.trim()}`
        : opts.createNew === true
          ? "new:claude"
          : "claude";
      const peerResult = await this.sendPeerMessage({
        fromSession: `${context.platform}:${context.sessionId}`,
        to: claudeTarget,
        title: `[${actionLabel}] ${context.title}`,
        message: handoffBrief,
        kind: "handoff",
        priority: "high",
        files: context.modifiedFiles.length > 0 ? context.modifiedFiles : undefined,
        cwd: opts.cwd ?? context.cwd ?? undefined,
        model: opts.model,
        effort: opts.effort,
        sandbox: opts.sandbox ?? (opts.action === "review" ? "read-only" : undefined),
        waitSeconds: opts.waitSeconds,
      });
      return {
        ok: true,
        action: opts.action,
        sourcePlatform: context.platform,
        sourceSessionId: context.sessionId,
        targetPlatform: "claude",
        targetSessionId: peerResult.targetPeer.replace(/^claude:/, ""),
        model: peerResult.claudeWake?.model,
        effort: peerResult.claudeWake?.effort,
        claudeWake: peerResult.claudeWake,
        delivery: peerResult.delivery,
        messageId: peerResult.message.id,
        handoffBrief,
      };
    }

    if (targetPlatform === "agy") {
      // If a specific target AGY conversation is provided, route through the Peer Bus (with live wake).
      if (opts.targetSession?.trim()) {
        const peerResult = await this.sendPeerMessage({
          fromSession: `${context.platform}:${context.sessionId}`,
          to: opts.targetSession.trim().startsWith("agy:")
            ? opts.targetSession.trim()
            : `agy:${opts.targetSession.trim()}`,
          title: `[${actionLabel}] ${context.title}`,
          message: handoffBrief,
          kind: "handoff",
          priority: "high",
          files: context.modifiedFiles.length > 0 ? context.modifiedFiles : undefined,
        });
        return {
          ok: true,
          action: opts.action,
          sourcePlatform: context.platform,
          sourceSessionId: context.sessionId,
          targetPlatform: "agy",
          targetSessionId: peerResult.targetPeer.replace(/^agy:/, ""),
          agyWake: peerResult.agyWake,
          delivery: peerResult.delivery,
          messageId: peerResult.message.id,
          handoffBrief,
        };
      }

      const peerResult = await this.sendPeerMessage({
        fromSession: `${context.platform}:${context.sessionId}`,
        to: "new:agy",
        title: `[${actionLabel}] ${context.title}`,
        message: handoffBrief,
        kind: "handoff",
        priority: "high",
        files: context.modifiedFiles.length > 0 ? context.modifiedFiles : undefined,
        model: opts.model,
        cwd: opts.cwd ?? context.cwd ?? undefined,
      });
      return {
        ok: true,
        action: opts.action,
        sourcePlatform: context.platform,
        sourceSessionId: context.sessionId,
        targetPlatform: "agy",
        targetSessionId: peerResult.agyConversation?.conversationId,
        agyConversation: peerResult.agyConversation,
        delivery: peerResult.delivery,
        messageId: peerResult.message.id,
        handoffBrief,
      };
    }

    // Target is Codex
    if (opts.action === "resume" && context.platform === "codex" && !opts.targetSession) {
      const sendResult = await this.manager.sendMessage({
        sessionId: context.sessionId,
        role: opts.targetRole ?? context.role,
        mode: "resume",
        message: opts.instructions?.trim() || "請續接此會話先前進度，先簡述現況再繼續執行。",
        cwd: opts.cwd ?? context.cwd ?? undefined,
        model: opts.model,
        effort: opts.effort,
        sandbox: opts.sandbox,
        waitSeconds: opts.waitSeconds ?? 0,
      });
      return {
        ok: true,
        action: "resume",
        sourcePlatform: context.platform,
        sourceSessionId: context.sessionId,
        targetPlatform: "codex",
        targetSessionId: sendResult.sessionId,
        targetRole: sendResult.role,
        model: sendResult.model,
        effort: sendResult.effort,
        sendResult,
        messageId: inboxMsg.id,
        handoffBrief,
      };
    }

    const resolvedRole: SessionRole =
      opts.targetRole ?? (opts.action === "review" ? "review" : "dev");
    const shouldCreateNew = opts.targetSession ? false : (opts.createNew ?? true);

    const sendResult = await this.manager.sendMessage({
      sessionId: opts.targetSession,
      role: resolvedRole,
      mode: opts.targetSession ? "auto" : shouldCreateNew ? "start" : "auto",
      message: handoffBrief,
      cwd: opts.cwd ?? context.cwd ?? undefined,
      model: opts.model,
      effort: opts.effort,
      sandbox: opts.sandbox,
      name: `${actionLabel} ← ${context.platform}:${context.shortId}`,
      handoffFrom: `${context.platform}:${context.sessionId}`,
      waitSeconds: opts.waitSeconds ?? 0,
    });

    return {
      ok: true,
      action: opts.action,
      sourcePlatform: context.platform,
      sourceSessionId: context.sessionId,
      targetPlatform: "codex",
      targetSessionId: sendResult.sessionId,
      targetRole: sendResult.role,
      model: sendResult.model,
      effort: sendResult.effort,
      sendResult,
      messageId: inboxMsg.id,
      handoffBrief,
    };
  }

  public async sendMessage(opts: SendMessageOptions): Promise<SendMessageResult> {
    return this.manager.sendMessage(opts);
  }

  public async getReply(opts: GetReplyOptions): Promise<SessionReplyResult> {
    return this.manager.getReply(opts);
  }

  public async interruptSession(opts: {
    sessionId?: string;
    role?: SessionRole;
    turnId?: string;
  }) {
    return this.manager.interruptSession(opts);
  }

  public async archiveSession(opts: { sessionId?: string; role?: SessionRole }) {
    return this.manager.archiveSession(opts);
  }

  public async unarchiveSession(opts: { sessionId: string; bindRole?: SessionRole }) {
    return this.manager.unarchiveSession(opts);
  }

  public respondCodexRequest(input: RespondRequestInput) {
    return this.manager.respondCodexRequest(input);
  }

  public bindRoleSession(role: SessionRole, sessionId: string | null) {
    return this.manager.bindRoleSession(role, sessionId);
  }

  public async configureModelDefaults(input: ConfigureModelDefaultsInput = {}): Promise<{
    modelDefaultEfforts: Record<string, ReasoningEffort>;
    roleDefaults: Partial<Record<SessionRole, RoleDefaultOverride>>;
    builtInPresets: Record<SessionRole, { model: string; defaultEffort: ReasoningEffort; sandbox: SandboxMode }>;
    models: CodexModelSummary[];
  }> {
    if (input.model && input.defaultEffort !== undefined) {
      const normalized = normalizeModelAlias(input.model) ?? input.model;
      this.manager.store.setModelDefaultEffort(normalized, input.defaultEffort);
    }
    if (
      input.role &&
      (input.roleModel !== undefined ||
        input.roleEffort !== undefined ||
        input.roleSandbox !== undefined)
    ) {
      this.manager.store.setRoleDefault(input.role, {
        model: input.roleModel,
        effort: input.roleEffort,
        sandbox: input.roleSandbox,
      });
    }

    if (this.cachedModels.length === 0) {
      this.cachedModels = await this.manager.client.modelList(30).catch(() => []);
    }

    const state = this.manager.store.readState();
    return {
      modelDefaultEfforts: state.modelDefaultEfforts,
      roleDefaults: state.roleDefaults,
      builtInPresets: {
        dev: {
          model: ROLE_PRESETS.dev.model,
          defaultEffort: ROLE_PRESETS.dev.defaultEffort,
          sandbox: ROLE_PRESETS.dev.sandbox,
        },
        review: {
          model: ROLE_PRESETS.review.model,
          defaultEffort: ROLE_PRESETS.review.defaultEffort,
          sandbox: ROLE_PRESETS.review.sandbox,
        },
        test: {
          model: ROLE_PRESETS.test.model,
          defaultEffort: ROLE_PRESETS.test.defaultEffort,
          sandbox: ROLE_PRESETS.test.sandbox,
        },
      },
      models: this.cachedModels,
    };
  }

  public getBridgeInbox(opts: {
    sinceSeq?: number;
    unreadOnly?: boolean;
    sessionId?: string;
    role?: SessionRole;
    limit?: number;
    ackUpToSeq?: number;
  } = {}): {
    messages: BridgeMessage[];
    lastSeq: number;
    ackedCount: number;
    pendingRequests: PendingRequest[];
    runtime: {
      connected: boolean;
      codexBinary: string | null;
      codexVersion: string | null;
      appServerPid: number | null;
      reverseHttpUrl: string | null;
      dataDir: string;
      agyLsConnected: boolean;
      agyLsSource: "env" | AgyLsRuntimeInfo["source"] | null;
      agyLsAddress: string | null;
      claudeWakeAvailable: boolean;
      claudeBinary: string | null;
      claudeVersion: string | null;
      claudeBinarySource: string | null;
    };
  } {
    let ackedCount = 0;
    if (typeof opts.ackUpToSeq === "number") {
      ackedCount = this.manager.store.markMessagesRead(opts.ackUpToSeq);
    }
    const { messages, lastSeq } = this.manager.store.listMessages({
      sinceSeq: opts.sinceSeq,
      unreadOnly: opts.unreadOnly,
      sessionId: opts.sessionId,
      role: opts.role,
      limit: opts.limit ?? 50,
    });
    const lsConn = resolveAgyLsConnection(this.env, this.manager.store);
    const claudeStatus = this.claudeManager.getStatus();
    return {
      messages,
      lastSeq,
      ackedCount,
      pendingRequests: this.manager.listPendingRequests(opts.sessionId),
      runtime: {
        connected: this.manager.client.isConnected,
        codexBinary: this.manager.client.codexBinary,
        codexVersion: this.manager.client.codexVersion,
        appServerPid: this.manager.client.pid,
        reverseHttpUrl: this.options.getReverseHttpUrl?.() ?? null,
        dataDir: this.manager.store.dataDir,
        agyLsConnected: lsConn !== null,
        agyLsSource: lsConn?.source ?? null,
        agyLsAddress: lsConn?.lsAddress ?? null,
        claudeWakeAvailable: claudeStatus.available,
        claudeBinary: claudeStatus.binary,
        claudeVersion: claudeStatus.version,
        claudeBinarySource: claudeStatus.source,
      },
    };
  }

  public async getDashboardState(opts: {
    includeArchived?: boolean;
    role?: SessionRole | "all";
  } = {}): Promise<DashboardSnapshot> {
    let sessions: BridgeSessionMeta[] = [];
    let lastError = this.manager.client.lastError;
    try {
      sessions = await this.manager.listSessions({
        includeArchived: opts.includeArchived ?? false,
        role: opts.role ?? "all",
        limit: 40,
      });
      if (this.cachedModels.length === 0) {
        this.cachedModels = await this.manager.client.modelList(30).catch(() => []);
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    this.manager.store.expireStalePendingQuestions();
    this.manager.store.cleanupAllArchivedWorkflows();
    const agyConversations = await this.listAgyConversations({ limit: 15 }).catch(() => []);
    const claudeSessions = this.listClaudeSessions({ limit: 15 });
    const state = this.manager.store.readState();
    const lsConn = resolveAgyLsConnection(this.env, this.manager.store);
    const claudeStatus = this.claudeManager.getStatus();
    return {
      generatedAt: new Date().toISOString(),
      bridgeStatus: {
        connected: this.manager.client.isConnected,
        codexBinary: this.manager.client.codexBinary,
        codexVersion: this.manager.client.codexVersion,
        appServerPid: this.manager.client.pid,
        reverseHttpUrl: this.options.getReverseHttpUrl?.() ?? null,
        dataDir: this.manager.store.dataDir,
        agyLsConnected: lsConn !== null,
        agyLsSource: lsConn?.source === "env" ? "mcp_env" : (lsConn?.source ?? null),
        agyLsAddress: lsConn?.lsAddress ?? null,
        claudeWakeAvailable: claudeStatus.available,
        claudeBinary: claudeStatus.binary,
        claudeVersion: claudeStatus.version,
        claudeBinarySource: claudeStatus.source,
        lastError,
      },
      roleBindings: state.roleBindings,
      sessions,
      agyConversations,
      claudeSessions,
      pendingRequests: this.manager.listPendingRequests(),
      inbox: state.inbox.slice(-60).reverse(),
      peers: this.manager.store.listPeers(),
      peerMessages: state.peerMessages.slice(-80).reverse(),
      workflows: this.manager.store.listWorkflows(false),
      models: this.cachedModels,
      modelDefaultEfforts: state.modelDefaultEfforts,
      roleDefaults: state.roleDefaults,
      uiLocale: state.uiLocale,
    };
  }

  public setUiLocale(locale: UiLocale | null): UiLocale | undefined {
    return this.manager.store.setUiLocale(locale);
  }

  public async getSessionTranscript(
    sessionId: string,
    turnLimit = 6,
  ): Promise<{
    sessionId: string;
    role?: SessionRole;
    name: string | null;
    cwd: string | null;
    model: string | null;
    status: string;
    turns: SessionTranscriptTurn[];
    pendingRequests: PendingRequest[];
    inboxMessages: BridgeMessage[];
  }> {
    const { thread, turns } = await this.manager.getSessionTranscript(sessionId, turnLimit);
    const { messages } = this.manager.store.listMessages({ sessionId, limit: 30 });
    return {
      sessionId,
      role: this.manager.store.getSessionRole(sessionId),
      name: thread?.name ?? null,
      cwd: thread?.cwd ?? null,
      model: thread?.model ?? null,
      status: thread?.status?.type ?? "unknown",
      turns,
      pendingRequests: this.manager.listPendingRequests(sessionId),
      inboxMessages: messages,
    };
  }

  // --- Reverse Codex -> AGY handlers ---

  public async codexNotifyOrchestrator(input: CodexNotifyInput) {
    return this.manager.handleCodexNotify({
      ...input,
      source: input.source ?? "reverse_mcp",
    });
  }

  public async codexAskOrchestrator(input: CodexAskInput) {
    return this.manager.handleCodexAsk({
      ...input,
      source: input.source ?? "reverse_mcp",
    });
  }

  public codexPullOrchestratorReply(requestId?: string, sessionId?: string) {
    return this.manager.handleCodexPullReply(requestId, sessionId);
  }

  public async codexListBridgeSessions() {
    const sessions = await this.manager.listSessions({ limit: 25 }).catch(() => []);
    const state = this.manager.store.readState();
    return {
      roleBindings: state.roleBindings,
      sessions: sessions.map((s) => ({
        sessionId: s.sessionId,
        shortId: s.shortId,
        role: s.role,
        name: s.name,
        status: s.status,
        turnStatus: s.turnStatus,
        cwd: s.cwd,
        model: s.model,
        effort: s.effort,
        archived: s.archived,
        pendingRequestCount: s.pendingRequestCount,
      })),
    };
  }
}
