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
  listAgyConversations,
  readAgyConversationTranscript,
  resolveAgyConversationId,
  triggerAgyConversation,
} from "../shared/agyConversations.js";
import { getRoleLabel, normalizeModelAlias, ROLE_PRESETS } from "../shared/roles.js";
import type {
  AgyConversationMeta,
  BridgeMessage,
  BridgeSessionMeta,
  CodexModelSummary,
  DashboardSnapshot,
  HandoffAction,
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
} from "../shared/types.js";

export interface BridgeCoreOptions {
  getReverseHttpUrl?: () => string | null;
  env?: NodeJS.ProcessEnv;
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

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

export class BridgeCore {
  public readonly manager: CodexSessionManager;
  private readonly options: BridgeCoreOptions;
  private cachedModels: CodexModelSummary[] = [];

  constructor(manager: CodexSessionManager, options: BridgeCoreOptions = {}) {
    this.manager = manager;
    this.options = options;

    // Bind dynamicTools delegate so Codex threads use the exact same cross-session logic.
    this.manager.setDynamicBridgeDelegate({
      getSessionContext: (sessionRef, turnLimit) => this.getSessionContext(sessionRef, turnLimit),
      listAgyConversations: (opts) => this.listAgyConversations(opts),
      handoffSession: (opts) => this.handoffSession(opts),
    });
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

    if (/^codex:/i.test(raw) || raw === "dev" || raw === "review" || raw === "test") {
      const codex = await this.manager.resolveCodexThreadRef(raw);
      return { platform: "codex", id: codex.threadId, archived: codex.archived };
    }

    // Bare UUID or prefix: check both platforms and disambiguate cleanly.
    const agyId = resolveAgyConversationId(raw, this.env);
    let codexMatch: { threadId: string; archived: boolean } | null = null;
    try {
      codexMatch = await this.manager.resolveCodexThreadRef(raw);
    } catch (err) {
      if (err instanceof Error && /ambiguous/i.test(err.message)) {
        throw err;
      }
    }

    if (agyId && codexMatch) {
      throw new Error(
        `Session reference "${raw}" matches both AGY (${agyId}) and Codex (${codexMatch.threadId}). Prefix with "agy:" or "codex:".`,
      );
    }
    if (codexMatch) {
      return { platform: "codex", id: codexMatch.threadId, archived: codexMatch.archived };
    }
    if (agyId) {
      return { platform: "agy", id: agyId };
    }

    throw new Error(`Session "${raw}" was not found in Codex threads or AGY conversations.`);
  }

  public async getSessionContext(sessionRef: string, turnLimit = 6): Promise<SessionContextPacket> {
    const resolved = await this.resolveAnySessionRef(sessionRef);
    if (resolved.platform === "agy") {
      return readAgyConversationTranscript(resolved.id, turnLimit, this.env);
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
    agyConversation?: { created: boolean; conversationId?: string; error?: string };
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
          ? "請針對上述來源會話的實作與變更進行嚴格獨立審查（正確性、邊界條件、安全與回歸風險），完成後透過 notify_orchestrator 回報發現。"
          : "請承接上述來源會話的上下文與未完成進度繼續處理，必要時透過 ask_orchestrator 與主控確認。",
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

    if (targetPlatform === "agy") {
      const agyConversation = await triggerAgyConversation(
        {
          title: `[${actionLabel}] ${context.title}`,
          promptText: handoffBrief,
          tags: ["codex-bridge", opts.action],
        },
        this.env,
      );
      return {
        ok: true,
        action: opts.action,
        sourcePlatform: context.platform,
        sourceSessionId: context.sessionId,
        targetPlatform: "agy",
        targetSessionId: agyConversation.conversationId,
        agyConversation,
        messageId: inboxMsg.id,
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

    const agyConversations = await this.listAgyConversations({ limit: 15 }).catch(() => []);
    const state = this.manager.store.readState();
    return {
      generatedAt: new Date().toISOString(),
      bridgeStatus: {
        connected: this.manager.client.isConnected,
        codexBinary: this.manager.client.codexBinary,
        codexVersion: this.manager.client.codexVersion,
        appServerPid: this.manager.client.pid,
        reverseHttpUrl: this.options.getReverseHttpUrl?.() ?? null,
        dataDir: this.manager.store.dataDir,
        lastError,
      },
      roleBindings: state.roleBindings,
      sessions,
      agyConversations,
      pendingRequests: this.manager.listPendingRequests(),
      inbox: state.inbox.slice(-60).reverse(),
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
