// Shared domain types for the bidirectional AGY (Gemini) <-> Codex MCP App Bridge.

export type SessionRole = "dev" | "review" | "test";

export type UiLocale = "zh-TW" | "zh-CN" | "en" | "ja";

export type SessionPlatform = "codex" | "agy" | "claude";

export type HandoffAction = "handoff" | "resume" | "review";

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type ApprovalPolicy = "on-request" | "untrusted" | "never";

export type ApprovalsReviewer = "auto_review" | "user" | "guardian_subagent";

export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra";

export type SendMode = "auto" | "start" | "resume" | "steer" | "review";

export type TurnStatus = "idle" | "inProgress" | "completed" | "interrupted" | "failed";

export interface RolePreset {
  role: SessionRole;
  label: string;
  shortLabel: string;
  description: string;
  model: string;
  defaultEffort: ReasoningEffort;
  sandbox: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  approvalsReviewer: ApprovalsReviewer;
  developerInstructions: string;
}

export interface RoleResolvedConfig {
  role?: SessionRole;
  model: string;
  effort: ReasoningEffort;
  sandbox: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  approvalsReviewer: ApprovalsReviewer;
  developerInstructions: string;
}

export interface RoleDefaultOverride {
  model?: string;
  effort?: ReasoningEffort;
  sandbox?: SandboxMode;
}

export type BridgeMessageDirection = "codex_to_agy" | "agy_to_codex";

export type BridgeMessageSource = "dynamic_tool" | "reverse_mcp" | "orchestrator";

export type BridgeMessageKind =
  | "progress"
  | "finding"
  | "blocker"
  | "handoff"
  | "completed"
  | "question"
  | "reply";

export interface BridgeMessage {
  id: string;
  seq: number;
  createdAt: string;
  direction: BridgeMessageDirection;
  source: BridgeMessageSource;
  fromSessionId?: string;
  role?: SessionRole;
  kind: BridgeMessageKind;
  title: string;
  message: string;
  files?: string[];
  suggestedNextAction?: string;
  requestId?: string;
  read: boolean;
}

export type PendingRequestKind =
  | "command_approval"
  | "file_change_approval"
  | "user_input"
  | "orchestrator_question";

export type PendingRequestSource = "app_server" | "dynamic_tool" | "reverse_mcp";

export interface PendingRequest {
  requestId: string;
  sessionId?: string;
  turnId?: string;
  role?: SessionRole;
  kind: PendingRequestKind;
  source: PendingRequestSource;
  summary: string;
  payload: Record<string, unknown>;
  createdAt: string;
  status: "pending" | "resolved" | "timed_out";
  resolution?: Record<string, unknown>;
  resolvedAt?: string;
}

export interface BridgeSessionMeta {
  sessionId: string;
  shortId: string;
  role?: SessionRole;
  roleLabel?: string;
  isRoleBound: boolean;
  handoffFrom?: string;
  name: string | null;
  preview: string;
  cwd: string;
  model: string | null;
  effort?: ReasoningEffort | null;
  sandbox?: SandboxMode | null;
  status: string;
  turnStatus: TurnStatus;
  activeTurnId: string | null;
  lastTurnId: string | null;
  lastReplyPreview: string;
  updatedAt: number;
  createdAt?: number;
  source: string;
  archived: boolean;
  loaded: boolean;
  externalWriter?: boolean;
  pendingRequestCount: number;
  unreadInboxCount: number;
}

export interface AgyConversationMeta {
  conversationId: string;
  shortId: string;
  title: string;
  preview: string;
  updatedAt: number;
  runState?: string;
  messageCount: number;
}

export interface ClaudeSessionMeta {
  sessionId: string;
  shortId: string;
  title: string;
  preview: string;
  cwd?: string;
  model?: string;
  updatedAt: number;
  messageCount: number;
  source: "claude_code_jsonl" | "peer_registry";
}

export interface SessionContextTurn {
  turnId?: string;
  user: string;
  assistant: string;
  files?: string[];
  commands?: string[];
}

export interface SessionContextPacket {
  platform: SessionPlatform;
  sessionId: string;
  shortId: string;
  title: string;
  role?: SessionRole;
  cwd?: string | null;
  model?: string | null;
  archived?: boolean;
  status?: string;
  recentTurns: SessionContextTurn[];
  modifiedFiles: string[];
  recentInboxMessages: BridgeMessage[];
  handoffSummaryText: string;
}

export interface CommandSummary {
  id: string;
  command: string;
  cwd: string;
  status: string;
  exitCode: number | null;
  durationMs: number | null;
  outputPreview?: string;
}

export interface FileChangeSummary {
  id: string;
  status: string;
  paths: string[];
}

export interface PlanStepSummary {
  step: string;
  status: string;
}

export interface SessionReplyResult {
  sessionId: string;
  role?: SessionRole;
  turnId: string | null;
  turnStatus: TurnStatus;
  replyText: string;
  streamingText?: string;
  changedFiles: FileChangeSummary[];
  commandsSummary: CommandSummary[];
  plan: PlanStepSummary[];
  diffPreview?: string;
  error?: string | null;
  pendingRequests: PendingRequest[];
  inboxMessages: BridgeMessage[];
  lastSeq: number;
  externalWriter?: boolean;
  timedOutWait?: boolean;
  events?: Array<{ seq: number; timestamp: string; type: string; summary: string }>;
}

export interface SessionTranscriptTurn {
  turnId: string;
  status: string;
  startedAt: number | null;
  completedAt: number | null;
  durationMs: number | null;
  userMessages: string[];
  agentMessages: string[];
  commands: CommandSummary[];
  fileChanges: FileChangeSummary[];
  error: string | null;
}

export interface RuntimeEndpointInfo {
  pluginVersion?: string;
  restartId?: string;
  url: string;
  port: number;
  token: string;
  pid: number;
  startedAt: string;
  codexBinary: string;
  codexVersion: string;
  dataDir: string;
}

export interface AgyLsRuntimeInfo {
  lsAddress: string;
  csrfToken: string;
  agentapiExe?: string;
  appDataDir?: string;
  defaultProjectId?: string;
  workspaceProjectIds?: Record<string, string>;
  sidecarUrl?: string;
  sidecarToken?: string;
  source: "hook" | "sidecar" | "mcp_env" | "shell_sync";
  pid?: number;
  updatedAt: string;
}

export interface AgyWakeResult {
  woken: boolean;
  conversationId: string;
  method?: "sidecar" | "agentapi";
  reason?: "missing_ls_runtime" | "stale_ls_runtime" | "agentapi_missing" | "rpc_error";
  error?: string;
}

export interface ClaudeWakeResult {
  woken: boolean;
  peerId: string;
  sessionId?: string;
  method?: "live_waiter" | "claude_cli" | "claude_channel";
  resumed?: boolean;
  queuedBehindActiveTurn?: boolean;
  pid?: number;
  cwd?: string;
  model?: string;
  effort?: ReasoningEffort;
  status?: "inProgress" | "completed" | "failed" | "queued";
  replyText?: string;
  reason?: "claude_binary_missing" | "spawn_error" | "cli_error";
  error?: string;
}

export interface CodexWakeResult {
  woken: boolean;
  sessionId?: string;
  method?: "app_server" | "offline_app_server" | "live_waiter";
  action?: "started" | "resumed" | "steered" | "review_started";
  reason?: "codex_binary_missing" | "active_writer_locked" | "rpc_error";
  error?: string;
}

export interface ClaudeAliasBinding {
  sessionId: string;
  cwd?: string;
  updatedAt: string;
}

export type PeerMessageKind =
  | "message"
  | "task"
  | "progress"
  | "sync"
  | "handoff"
  | "blocker"
  | "reply";

export type PeerDeliveryStatus = "queued" | "delivered_live" | "delivered_hook" | "read";

export interface RegisteredPeer {
  peerId: string;
  platform: SessionPlatform;
  sessionId: string;
  shortId: string;
  title?: string;
  role?: SessionRole;
  cwd?: string;
  workspacePaths?: string[];
  workflowIds?: string[];
  lastSeenAt: string;
}

export interface PeerMessage {
  id: string;
  seq: number;
  createdAt: string;
  from: string;
  fromLabel?: string;
  to: string;
  toLabel?: string;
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
  noAutoWake?: boolean;
  deliveryStatus: PeerDeliveryStatus;
  deliveredAt?: string;
  readAt?: string;
  deliveredTo?: string[];
  readBy?: string[];
}

export type WorkflowStatus = "active" | "paused" | "completed" | "archived";

export type WorkflowTaskStatus =
  | "pending"
  | "in_progress"
  | "blocked"
  | "in_review"
  | "done"
  | "failed";

export type WorkflowTemplate = "custom" | "feature_dev" | "bugfix" | "parallel_review";

export interface WorkflowTask {
  taskId: string;
  title: string;
  description?: string;
  stage?: string;
  assignee?: string;
  assigneePlatform?: SessionPlatform;
  role?: SessionRole;
  model?: string;
  effort?: ReasoningEffort;
  dependsOn?: string[];
  status: WorkflowTaskStatus;
  progressPct?: number;
  progressNote?: string;
  files?: string[];
  artifacts?: string[];
  resultSummary?: string;
  dispatchedSessionId?: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface WorkflowRun {
  workflowId: string;
  title: string;
  goal: string;
  cwd?: string;
  owner?: string;
  participants: string[];
  status: WorkflowStatus;
  tasks: WorkflowTask[];
  createdAt: string;
  updatedAt: string;
}

export interface BridgeStateFile {
  version: 1;
  nextSeq: number;
  nextPeerSeq: number;
  roleBindings: Partial<Record<SessionRole, string>>;
  sessionRoles: Record<
    string,
    {
      role?: SessionRole;
      customName?: string;
      sandbox?: SandboxMode;
      handoffFrom?: string;
      updatedAt: number;
    }
  >;
  inbox: BridgeMessage[];
  pendingQuestions: Record<string, PendingRequest>;
  modelDefaultEfforts: Record<string, ReasoningEffort>;
  roleDefaults: Partial<Record<SessionRole, RoleDefaultOverride>>;
  peers: Record<string, RegisteredPeer>;
  peerMessages: PeerMessage[];
  workflows: Record<string, WorkflowRun>;
  claudeAliasBindings?: Record<string, ClaudeAliasBinding>;
  uiLocale?: UiLocale;
}

export interface CodexModelSummary {
  id: string;
  model: string;
  displayName: string;
  isDefault: boolean;
  supportedReasoningEfforts: string[];
  defaultReasoningEffort: string | null;
}

export interface DashboardSnapshot {
  generatedAt: string;
  bridgeStatus: {
    connected: boolean;
    codexBinary: string | null;
    codexVersion: string | null;
    appServerPid: number | null;
    reverseHttpUrl: string | null;
    dataDir: string;
    agyLsConnected?: boolean;
    agyLsSource?: AgyLsRuntimeInfo["source"] | null;
    agyLsAddress?: string | null;
    claudeWakeAvailable?: boolean;
    claudeBinary?: string | null;
    claudeVersion?: string | null;
    claudeBinarySource?: "env" | "path" | "claude_desktop_bundled" | "local_fallback" | null;
    lastError?: string | null;
  };
  roleBindings: Partial<Record<SessionRole, string>>;
  sessions: BridgeSessionMeta[];
  agyConversations: AgyConversationMeta[];
  claudeSessions?: ClaudeSessionMeta[];
  pendingRequests: PendingRequest[];
  inbox: BridgeMessage[];
  peers: RegisteredPeer[];
  peerMessages: PeerMessage[];
  workflows: WorkflowRun[];
  models: CodexModelSummary[];
  modelDefaultEfforts: Record<string, ReasoningEffort>;
  roleDefaults: Partial<Record<SessionRole, RoleDefaultOverride>>;
  uiLocale?: UiLocale;
}

export type ReviewTargetInput =
  | { type: "uncommittedChanges" }
  | { type: "baseBranch"; branch: string }
  | { type: "commit"; sha: string; title?: string | null }
  | { type: "custom"; instructions: string };
