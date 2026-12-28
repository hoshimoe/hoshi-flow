import { version as flowVersion } from "../../package.json";
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import type {
  AgyConversationMeta,
  BridgeMessage,
  BridgeSessionMeta,
  CodexModelSummary,
  DashboardSnapshot,
  PeerMessage,
  PendingRequest,
  ReasoningEffort,
  SandboxMode,
  SessionRole,
  SessionTranscriptTurn,
  UiLocale,
  WorkflowRun,
  WorkflowStatus,
  WorkflowTask,
  WorkflowTaskStatus,
} from "../shared/types.js";
import {
  detectInitialLocale,
  getLocaleLabel,
  SUPPORTED_LOCALES,
  t,
  type I18nKey,
} from "./i18n.js";
import { icon, type IconName } from "./icons.js";

type ActiveTab = "all" | SessionRole | "workflows" | "agy" | "inbox" | "settings";

interface TranscriptState {
  sessionId: string;
  role?: SessionRole;
  name: string | null;
  cwd: string | null;
  model: string | null;
  effort?: ReasoningEffort | null;
  status: string;
  turns: SessionTranscriptTurn[];
  pendingRequests: PendingRequest[];
  inboxMessages: BridgeMessage[];
}

const BUILTIN_ROLE_DEFAULTS: Record<
  SessionRole,
  { model: string; effort: ReasoningEffort; sandbox: SandboxMode }
> = {
  dev: { model: "gpt-6.2-sol", effort: "high", sandbox: "workspace-write" },
  review: { model: "gpt-6.2-astra", effort: "xhigh", sandbox: "read-only" },
  test: { model: "gpt-6.2-sol", effort: "high", sandbox: "workspace-write" },
};

const ROLE_ICONS: Record<SessionRole, IconName> = {
  dev: "code",
  review: "shieldCheck",
  test: "flask",
};

const TAB_ICONS: Record<ActiveTab, IconName> = {
  all: "layers",
  dev: "code",
  review: "shieldCheck",
  test: "flask",
  workflows: "gitBranch",
  agy: "sparkles",
  inbox: "inbox",
  settings: "sliders",
};

const FALLBACK_EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh"];

const app = new App({ name: "hoshi-flow-ui", version: flowVersion }, {});

let currentLocale: UiLocale = detectInitialLocale();
let localeUserOverride = false;
let hostLocaleHint: string | undefined;

let dashboard: DashboardSnapshot | null = null;
let activeTab: ActiveTab = "all";
let selectedSessionId: string | null = null;
let selectedWorkflowId: string | null = null;
let openAgyPeerComposeId: string | null = null;
let transcript: TranscriptState | null = null;
let includeArchived = false;
let autoPoll = true;
let sessionSearchQuery = "";
let agySearchQuery = "";
let inFlightCalls = 0;
let isRefreshing = false;
let pollTimer: number | null = null;
let canMessageHost = false;
let canUpdateModelContext = false;

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing DOM element #${id}`);
  return el;
}

function tr(key: I18nKey, vars?: Record<string, string | number>): string {
  return t(currentLocale, key, vars);
}

function roleLabel(role: SessionRole): string {
  if (role === "dev") return tr("roleDev");
  if (role === "review") return tr("roleReview");
  return tr("roleTest");
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatTime(unixSeconds?: number | null): string {
  if (!unixSeconds) return "-";
  const date = new Date(unixSeconds * 1000);
  return date.toLocaleTimeString(currentLocale, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function showToast(text: string, isError = false): void {
  const toast = $("toast");
  toast.innerHTML = `${icon(isError ? "alertTriangle" : "check", 14)}<span>${escapeHtml(text)}</span>`;
  toast.classList.toggle("error", isError);
  toast.classList.remove("hidden");
  window.setTimeout(() => {
    if (toast.textContent === text) {
      toast.classList.add("hidden");
    }
  }, 4200);
}

async function copyText(
  value: string,
  label: string,
  triggerBtn?: HTMLButtonElement | null,
): Promise<void> {
  let ok = false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(value);
      ok = true;
    }
  } catch {
    // Fallback for sandboxed iframe without clipboard-write permission.
  }

  if (!ok) {
    try {
      const ta = document.createElement("textarea");
      ta.value = value;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand("copy");
      document.body.removeChild(ta);
    } catch {
      ok = false;
    }
  }

  if (ok) {
    showToast(tr("toastCopied", { label, value }));
    if (triggerBtn) {
      const origHtml = triggerBtn.innerHTML;
      triggerBtn.classList.add("btn-copied");
      triggerBtn.innerHTML = `${icon("check", 13)}<span>${escapeHtml(tr("btnCopied"))}</span>`;
      window.setTimeout(() => {
        triggerBtn.classList.remove("btn-copied");
        triggerBtn.innerHTML = origHtml;
      }, 1500);
    }
  } else {
    showToast(tr("toastCopyFallback", { value }), true);
  }
}

async function setLocale(next: UiLocale, persist = true): Promise<void> {
  if (next === currentLocale && !persist) return;
  currentLocale = next;
  localeUserOverride = true;
  document.documentElement.lang =
    next === "zh-TW" ? "zh-Hant" : next === "zh-CN" ? "zh-Hans" : next;
  renderStaticChrome();
  renderAll(false);

  if (persist) {
    showToast(tr("toastLocaleSaved", { label: getLocaleLabel(next) }));
    // Best-effort server persistence; fail silently if running against an older server before refresh.
    try {
      await app.callServerTool({
        name: "app_set_ui_preferences",
        arguments: { locale: next },
      });
    } catch {
      // Ignored intentionally.
    }
  }
}

function getEffectiveRoleSummary(role: SessionRole): {
  model: string;
  effort: string;
  sandbox: SandboxMode;
} {
  const builtin = BUILTIN_ROLE_DEFAULTS[role];
  const roleOverride = dashboard?.roleDefaults?.[role];
  const model = roleOverride?.model ?? builtin.model;
  const effort =
    dashboard?.modelDefaultEfforts?.[model] ?? roleOverride?.effort ?? builtin.effort;
  const sandbox = roleOverride?.sandbox ?? builtin.sandbox;
  return { model, effort, sandbox };
}

function getModelInfo(modelName: string): CodexModelSummary | undefined {
  return dashboard?.models.find((m) => m.model === modelName || m.id === modelName);
}

function getSupportedEffortsForModel(modelName: string): string[] {
  const info = getModelInfo(modelName);
  if (info && info.supportedReasoningEfforts.length > 0) {
    return info.supportedReasoningEfforts;
  }
  return [...FALLBACK_EFFORTS];
}

function renderStaticChrome(): void {
  $("brand-logo").innerHTML = icon("brand", 30);
  $("brand-title").textContent = tr("appTitle");
  $("locale-icon").innerHTML = icon("globe", 13);

  const localeSelect = $("select-locale") as HTMLSelectElement;
  localeSelect.setAttribute("aria-label", tr("languageLabel"));
  localeSelect.innerHTML = SUPPORTED_LOCALES.map(
    (loc) =>
      `<option value="${loc.code}" ${loc.code === currentLocale ? "selected" : ""}>${escapeHtml(loc.shortLabel)}</option>`,
  ).join("");

  $("label-archived").textContent = tr("toggleArchived");
  $("label-autopoll").textContent = tr("toggleAutoPoll");
  $("label-refresh").textContent = tr("btnRefresh");
  $("ico-refresh").innerHTML = icon("refresh", 13, isRefreshing ? "ico-spin" : undefined);

  const tabLabelMap: Record<ActiveTab, I18nKey> = {
    all: "tabAll",
    dev: "tabDev",
    review: "tabReview",
    test: "tabTest",
    workflows: "tabWorkflows",
    agy: "tabAgy",
    inbox: "tabInbox",
    settings: "tabSettings",
  };
  for (const tabKey of Object.keys(tabLabelMap) as ActiveTab[]) {
    const icoEl = document.querySelector<HTMLElement>(`[data-tab-icon="${tabKey}"]`);
    if (icoEl) icoEl.innerHTML = icon(TAB_ICONS[tabKey], 14);
    const lblEl = document.querySelector<HTMLElement>(`[data-tab-label="${tabKey}"]`);
    if (lblEl) lblEl.textContent = tr(tabLabelMap[tabKey]);
  }

  $("ico-session-search").innerHTML = icon("search", 13);
  ($("session-search") as HTMLInputElement).placeholder = tr("sessionsSearchPlaceholder");
  $("btn-clear-session-search").innerHTML = icon("x", 12);
  $("btn-clear-session-search").setAttribute("aria-label", tr("btnClear"));

  $("ico-target-id").innerHTML = icon("link", 13);
  ($("compose-target-id") as HTMLInputElement).placeholder = tr("composeTargetPlaceholder");
  $("btn-clear-target-id").innerHTML = icon("x", 12);
  $("btn-clear-target-id").setAttribute("aria-label", tr("btnClear"));

  $("ico-compose-model").innerHTML = icon("cpu", 13);
  $("ico-compose-effort").innerHTML = icon("zap", 13);
  ($("compose-input") as HTMLTextAreaElement).placeholder = tr("composeInputPlaceholder");

  $("ico-send").innerHTML = icon("send", 13);
  $("label-send").textContent = tr("btnSend");
  $("ico-stop").innerHTML = icon("stop", 13);
  $("label-stop").textContent = tr("btnStop");

  const modeEl = $("compose-mode") as HTMLSelectElement;
  modeEl.setAttribute("aria-label", tr("composeModeAria"));
  const modeLabels: Array<[string, I18nKey]> = [
    ["auto", "modeAuto"],
    ["start", "modeStart"],
    ["resume", "modeResume"],
    ["handoff", "modeHandoff"],
    ["review", "modeReview"],
    ["steer", "modeSteer"],
  ];
  for (const [val, key] of modeLabels) {
    const opt = modeEl.querySelector<HTMLOptionElement>(`option[value="${val}"]`);
    if (opt) opt.textContent = tr(key);
  }
  ($("compose-role") as HTMLSelectElement).setAttribute("aria-label", tr("composeRoleAria"));
  ($("compose-model") as HTMLSelectElement).setAttribute("aria-label", tr("composeModelAria"));
  ($("compose-effort") as HTMLSelectElement).setAttribute("aria-label", tr("composeEffortAria"));

  $("ico-agy-title").innerHTML = icon("agentAgy", 16);
  $("agy-heading").textContent = tr("agyTitle");
  $("ico-agy-search").innerHTML = icon("search", 13);
  ($("agy-search") as HTMLInputElement).placeholder = tr("agySearchPlaceholder");
  $("btn-clear-agy-search").innerHTML = icon("x", 12);
  $("agy-hint").textContent = tr("agyHint");

  $("ico-wf-create").innerHTML = icon("plus", 15);
  $("wf-create-heading").textContent = tr("wfCreateTitle");
  ($("wf-create-title") as HTMLInputElement).placeholder = tr("wfTitlePlaceholder");
  ($("wf-create-cwd") as HTMLInputElement).placeholder = tr("wfCwdPlaceholder");
  ($("wf-create-goal") as HTMLTextAreaElement).placeholder = tr("wfGoalPlaceholder");
  $("ico-wf-plus").innerHTML = icon("plus", 13);
  $("label-wf-create").textContent = tr("wfCreateBtn");
  const wfTplEl = $("wf-create-template") as HTMLSelectElement;
  const tplLabels: Array<[string, I18nKey]> = [
    ["feature_dev", "wfTplFeature"],
    ["bugfix", "wfTplBugfix"],
    ["parallel_review", "wfTplReview"],
    ["custom", "wfTplCustom"],
  ];
  for (const [val, key] of tplLabels) {
    const opt = wfTplEl.querySelector<HTMLOptionElement>(`option[value="${val}"]`);
    if (opt) opt.textContent = tr(key);
  }
  $("ico-wf-list").innerHTML = icon("gitBranch", 15);
  $("wf-list-heading").textContent = tr("wfListTitle");

  $("ico-peer-bus").innerHTML = icon("radio", 15);
  $("peer-bus-heading").textContent = tr("peerBusTitle");
  $("peer-bus-hint").textContent = tr("peerBusHint");
  ($("peer-compose-to") as HTMLInputElement).placeholder = tr("peerToPlaceholder");
  ($("peer-compose-title") as HTMLInputElement).placeholder = tr("peerTitlePlaceholder");
  ($("peer-compose-msg") as HTMLInputElement).placeholder = tr("peerMsgPlaceholder");
  $("ico-peer-send").innerHTML = icon("send", 13);
  $("label-peer-send").textContent = tr("peerSendBtn");

  $("ico-pending-title").innerHTML = icon("alertTriangle", 15);
  $("pending-heading").textContent = tr("inboxPendingTitle");
  $("ico-messages-title").innerHTML = icon("handoff", 15);
  $("messages-heading").textContent = tr("inboxMessagesTitle");
  $("btn-inbox-mark-all").textContent = tr("inboxMarkAllRead");

  $("ico-hub-title").innerHTML = icon("workflow", 15);
  $("settings-hub-heading").textContent = tr("settingsHubTitle");
  $("settings-hub-hint").textContent = tr("settingsHubHint");
  $("ico-models-title").innerHTML = icon("cpu", 15);
  $("settings-models-heading").textContent = tr("settingsModelsTitle");
  $("settings-models-hint").textContent = tr("settingsModelsHint");
  $("ico-roles-title").innerHTML = icon("sliders", 15);
  $("settings-roles-heading").textContent = tr("settingsRolesTitle");
  $("settings-roles-badge").textContent = tr("settingsPersistedBadge");
  $("settings-roles-hint").textContent = tr("settingsRolesHint");

  const initialEmpty = document.getElementById("sessions-initial-empty");
  if (initialEmpty) initialEmpty.textContent = tr("sessionsLoading");
}

function syncComposerSelectors(): void {
  const roleEl = $("compose-role") as HTMLSelectElement;
  const modelEl = $("compose-model") as HTMLSelectElement;
  const modeEl = $("compose-mode") as HTMLSelectElement;
  const targetInput = $("compose-target-id") as HTMLInputElement;

  const currentRole = (roleEl.value as SessionRole) || "dev";
  for (const role of ["dev", "review", "test"] as SessionRole[]) {
    const opt = roleEl.querySelector<HTMLOptionElement>(`option[value="${role}"]`);
    if (opt) {
      const eff = getEffectiveRoleSummary(role);
      opt.textContent = `${roleLabel(role)} (${eff.model} · ${eff.effort})`;
    }
  }

  const prevModel = modelEl.value;
  const models = dashboard?.models ?? [];
  const roleEff = getEffectiveRoleSummary(currentRole);
  const modelOptions = [
    `<option value="">${escapeHtml(tr("composeModelDefault", { model: roleEff.model }))}</option>`,
    ...models.map((m) => {
      const customDefault = dashboard?.modelDefaultEfforts?.[m.model];
      const tag = customDefault
        ? ` [${tr("composeDefaultTag", { effort: customDefault })}]`
        : m.defaultReasoningEffort
          ? ` [${m.defaultReasoningEffort}]`
          : "";
      return `<option value="${escapeHtml(m.model)}">${escapeHtml(m.displayName || m.model)}${escapeHtml(tag)}</option>`;
    }),
  ];
  modelEl.innerHTML = modelOptions.join("");
  if (prevModel && models.some((m) => m.model === prevModel)) {
    modelEl.value = prevModel;
  }

  const highlightTarget =
    modeEl.value === "handoff" ||
    modeEl.value === "resume" ||
    targetInput.value.trim().length > 0;
  $("compose-target-wrap").classList.toggle("highlight", highlightTarget);
  $("btn-clear-target-id").classList.toggle("hidden", targetInput.value.length === 0);

  syncComposerEffortOptions();
}

function syncComposerEffortOptions(): void {
  const roleEl = $("compose-role") as HTMLSelectElement;
  const modelEl = $("compose-model") as HTMLSelectElement;
  const effortEl = $("compose-effort") as HTMLSelectElement;

  const prevEffort = effortEl.value;
  const currentRole = (roleEl.value as SessionRole) || "dev";
  const roleSummary = getEffectiveRoleSummary(currentRole);
  const effectiveModel = modelEl.value || roleSummary.model;
  const effectiveDefault =
    dashboard?.modelDefaultEfforts?.[effectiveModel] ??
    (modelEl.value ? getModelInfo(effectiveModel)?.defaultReasoningEffort : null) ??
    roleSummary.effort;

  const supported = getSupportedEffortsForModel(effectiveModel);
  const options = [
    `<option value="">${escapeHtml(tr("composeEffortDefault", { effort: effectiveDefault || "high" }))}</option>`,
    ...supported.map(
      (lv) =>
        `<option value="${escapeHtml(lv)}">${escapeHtml(tr("composeEffortOption", { effort: lv }))}</option>`,
    ),
  ];
  effortEl.innerHTML = options.join("");
  if (prevEffort && supported.includes(prevEffort)) {
    effortEl.value = prevEffort;
  }
}

async function callTool<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown>,
): Promise<T | null> {
  if (inFlightCalls >= 4) {
    return null;
  }
  inFlightCalls += 1;
  try {
    const result = await app.callServerTool({ name, arguments: args });
    if (result.isError) {
      const msg = result.content
        ?.map((c) => ("text" in c && typeof c.text === "string" ? c.text : ""))
        .join(" ");
      showToast(msg || tr("toastToolFailed", { name }), true);
      return null;
    }
    return (result.structuredContent as T | undefined) ?? null;
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
    return null;
  } finally {
    inFlightCalls = Math.max(0, inFlightCalls - 1);
  }
}

function applyDashboardLocaleIfNeeded(snap: DashboardSnapshot): void {
  if (localeUserOverride) return;
  const detected = detectInitialLocale(snap.uiLocale, hostLocaleHint);
  if (detected !== currentLocale) {
    currentLocale = detected;
    document.documentElement.lang =
      detected === "zh-TW" ? "zh-Hant" : detected === "zh-CN" ? "zh-Hans" : detected;
    renderStaticChrome();
  }
}

async function refreshDashboard(silent = false): Promise<void> {
  if (!silent) {
    isRefreshing = true;
    $("ico-refresh").innerHTML = icon("refresh", 13, "ico-spin");
  }
  try {
    const next = await callTool<DashboardSnapshot>("app_get_dashboard_state", {
      includeArchived,
      role:
        activeTab === "dev" || activeTab === "review" || activeTab === "test" ? activeTab : "all",
    });
    if (!next) return;
    dashboard = next;
    applyDashboardLocaleIfNeeded(next);

    if (!selectedSessionId && dashboard.sessions.length > 0) {
      selectedSessionId = dashboard.sessions[0].sessionId;
      void loadTranscript(selectedSessionId);
    } else if (selectedSessionId) {
      const exists = dashboard.sessions.some((s) => s.sessionId === selectedSessionId);
      if (!exists) {
        selectedSessionId = dashboard.sessions[0]?.sessionId ?? null;
        transcript = null;
        if (selectedSessionId) {
          void loadTranscript(selectedSessionId);
        }
      } else if (!silent) {
        void loadTranscript(selectedSessionId);
      }
    }
    renderAll(silent);
  } finally {
    if (!silent) {
      isRefreshing = false;
      $("ico-refresh").innerHTML = icon("refresh", 13);
    }
  }
}

async function loadTranscript(sessionId: string): Promise<void> {
  selectedSessionId = sessionId;
  renderSessionList();
  const data = await callTool<TranscriptState>("app_get_session_transcript", {
    session_id: sessionId,
    limit: 6,
  });
  if (data && selectedSessionId === sessionId) {
    transcript = data;
    renderDetail();
  }
}

function renderTopbar(): void {
  const dot = $("status-dot");
  const pill = $("status-pill");
  const label = $("status-label");
  const meta = $("bridge-meta");

  if (!dashboard) {
    dot.className = "status-dot";
    pill.className = "status-pill";
    label.textContent = tr("statusWaiting");
    meta.textContent = tr("appSubtitle");
    return;
  }

  const st = dashboard.bridgeStatus;
  const anyRunning = dashboard.sessions.some((s) => s.turnStatus === "inProgress");
  dot.className = `status-dot ${st.connected ? "ok" : st.lastError ? "err" : ""}${anyRunning ? " pulse" : ""}`;
  pill.className = `status-pill ${st.connected ? "ok" : st.lastError ? "err" : ""}`;
  label.textContent = st.connected
    ? tr("statusConnected", { version: st.codexVersion || "app-server" })
    : tr("statusStandby");

  const metaParts: string[] = [tr("appSubtitle")];
  if (st.reverseHttpUrl) {
    metaParts.push(`${tr("statusReverseMcp")}: ${st.reverseHttpUrl}`);
  }
  if (st.lastError) {
    metaParts.push(tr("statusError", { error: st.lastError }));
  }
  meta.textContent = metaParts.join(" · ");
  meta.title = meta.textContent;

  const unreadPeerCount = (dashboard.peerMessages ?? []).filter(
    (m) => m.deliveryStatus !== "read",
  ).length;
  const unreadCount =
    dashboard.pendingRequests.length +
    dashboard.inbox.filter((m) => !m.read && m.direction === "codex_to_agy").length +
    unreadPeerCount;
  const badge = $("inbox-badge");
  badge.textContent = String(unreadCount);
  badge.classList.toggle("hidden", unreadCount === 0);

  const activeWfCount = (dashboard.workflows ?? []).filter((w) => w.status === "active").length;
  const wfBadge = $("workflows-badge");
  wfBadge.textContent = String(activeWfCount);
  wfBadge.classList.toggle("hidden", activeWfCount === 0);

  const agyCount = dashboard.agyConversations?.length ?? 0;
  const agyBadge = $("agy-badge");
  agyBadge.textContent = String(agyCount);
  agyBadge.classList.toggle("hidden", agyCount === 0);
}

function renderRoleStrip(): void {
  const strip = $("role-strip");
  if (!dashboard) {
    strip.innerHTML = "";
    return;
  }
  const roles: SessionRole[] = ["dev", "review", "test"];
  strip.innerHTML = roles
    .map((r) => {
      const boundId = dashboard?.roleBindings[r];
      const boundSession = boundId
        ? dashboard?.sessions.find((s) => s.sessionId === boundId)
        : undefined;
      const eff = getEffectiveRoleSummary(r);
      const isRunning = boundSession?.turnStatus === "inProgress";
      const statusText = boundSession
        ? isRunning
          ? tr("statusRunning")
          : boundSession.name || boundSession.shortId
        : boundId
          ? boundId.slice(0, 8)
          : `${eff.model} · ${eff.effort}`;
      const tabShort: Record<SessionRole, I18nKey> = {
        dev: "tabDev",
        review: "tabReview",
        test: "tabTest",
      };
      return `
        <button type="button" class="role-chip" data-role-select="${r}" title="${escapeHtml(roleLabel(r))}">
          <div class="role-chip-head">
            <span class="role-chip-label">${icon(ROLE_ICONS[r], 12)}<span>${escapeHtml(tr(tabShort[r]))}</span></span>
            <span class="mini-dot ${isRunning ? "running" : boundId ? "bound" : ""}"></span>
          </div>
          <div class="role-chip-sub">${escapeHtml(statusText)}</div>
        </button>
      `;
    })
    .join("");

  strip.querySelectorAll<HTMLButtonElement>("[data-role-select]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const role = btn.dataset.roleSelect as SessionRole;
      const roleSelect = $("compose-role") as HTMLSelectElement;
      roleSelect.value = role;
      syncComposerSelectors();
      const boundId = dashboard?.roleBindings[role];
      if (boundId) {
        void loadTranscript(boundId);
      } else {
        showToast(tr("toastRoleSwitched", { role: roleLabel(role) }));
      }
    });
  });
}

function getFilteredSessions(): BridgeSessionMeta[] {
  if (!dashboard) return [];
  let list = dashboard.sessions;
  if (activeTab === "dev" || activeTab === "review" || activeTab === "test") {
    list = list.filter((s) => s.role === activeTab);
  }
  const q = sessionSearchQuery.trim().toLowerCase();
  if (q) {
    list = list.filter(
      (s) =>
        s.sessionId.toLowerCase().includes(q) ||
        s.shortId.toLowerCase().includes(q) ||
        (s.name ?? "").toLowerCase().includes(q) ||
        (s.model ?? "").toLowerCase().includes(q) ||
        s.preview.toLowerCase().includes(q) ||
        s.lastReplyPreview.toLowerCase().includes(q),
    );
  }
  return list;
}

function renderSessionList(): void {
  const listEl = $("session-list");
  const countEl = $("sessions-count");
  const sessions = getFilteredSessions();
  countEl.textContent = String(sessions.length);

  if (sessions.length === 0) {
    listEl.innerHTML = `<div class="empty-state">${escapeHtml(tr("sessionsEmpty"))}</div>`;
    return;
  }

  listEl.innerHTML = sessions
    .map((s) => {
      const selected = s.sessionId === selectedSessionId;
      const title = s.name || s.preview.slice(0, 44) || s.shortId;
      const statusClass =
        s.turnStatus === "inProgress"
          ? "running"
          : s.turnStatus === "completed"
            ? "done"
            : s.turnStatus === "failed"
              ? "danger"
              : "";
      const statusLabel = s.archived
        ? tr("statusArchived")
        : s.externalWriter && s.turnStatus === "inProgress"
          ? tr("statusExternalRunning")
          : s.turnStatus === "inProgress"
            ? tr("statusRunning")
            : s.turnStatus === "completed"
              ? tr("statusCompleted")
              : s.turnStatus === "failed"
                ? tr("statusFailed")
                : s.loaded
                  ? s.status
                  : tr("statusStandbyShort");

      const roleClass = s.role ? `role-${s.role}` : "role";
      return `
        <button type="button" class="session-card ${selected ? "selected" : ""}" data-session-id="${escapeHtml(s.sessionId)}">
          <div class="session-card-head">
            <span class="session-title">${escapeHtml(title)}</span>
            <span class="pill ${statusClass}">${escapeHtml(statusLabel)}</span>
          </div>
          <div class="session-meta">
            <span class="code-chip">${escapeHtml(s.shortId)}</span>
            ${s.role ? `<span class="pill ${roleClass}">${icon(ROLE_ICONS[s.role], 10)}${escapeHtml(roleLabel(s.role))}${s.isRoleBound ? " ★" : ""}</span>` : ""}
            ${s.model ? `<span>${escapeHtml(s.model)}</span>` : ""}
            ${s.effort ? `<span class="pill effort">${icon("zap", 10)}${escapeHtml(s.effort)}</span>` : ""}
            ${s.handoffFrom ? `<span class="pill">${icon("handoff", 10)}${escapeHtml(tr("badgeHandoff"))}</span>` : ""}
            ${s.pendingRequestCount > 0 ? `<span class="pill danger">${escapeHtml(tr("badgePending", { count: s.pendingRequestCount }))}</span>` : ""}
            <span>${formatTime(s.updatedAt)}</span>
          </div>
          ${s.lastReplyPreview ? `<div class="session-preview">${escapeHtml(s.lastReplyPreview)}</div>` : ""}
        </button>
      `;
    })
    .join("");

  listEl.querySelectorAll<HTMLButtonElement>("[data-session-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.sessionId;
      if (id) void loadTranscript(id);
    });
  });
}

function renderDetail(): void {
  const detail = $("detail-view");
  const interruptBtn = $("btn-interrupt");
  const session = dashboard?.sessions.find((s) => s.sessionId === selectedSessionId) ?? null;

  interruptBtn.classList.toggle("hidden", session?.turnStatus !== "inProgress");

  if (!session && !transcript) {
    detail.innerHTML = `
      <div class="empty-hero">
        <div class="empty-hero-ico">${icon("workflow", 20)}</div>
        <div class="empty-hero-title">${escapeHtml(tr("detailEmptyTitle"))}</div>
        <div class="empty-hero-desc">${escapeHtml(tr("detailEmptyDesc"))}</div>
      </div>
    `;
    return;
  }

  const sid = session?.sessionId ?? transcript?.sessionId ?? "";
  const shortId = session?.shortId ?? sid.slice(0, 8);
  const title = session?.name ?? transcript?.name ?? sid;
  const role = session?.role ?? transcript?.role;
  const model = session?.model ?? transcript?.model ?? "-";
  const effort = session?.effort ?? transcript?.effort ?? null;
  const cwd = session?.cwd ?? transcript?.cwd ?? "-";
  const isArchived = Boolean(session?.archived);
  const latestReply =
    transcript?.turns[0]?.agentMessages.join("\n\n") || session?.lastReplyPreview || "";

  const isBoundDev = dashboard?.roleBindings.dev === sid;
  const isBoundReview = dashboard?.roleBindings.review === sid;
  const isBoundTest = dashboard?.roleBindings.test === sid;

  const headerHtml = `
    <div class="detail-header-card">
      <div class="detail-top-row">
        <div class="detail-title-wrap">
          <div class="detail-avatar">${icon(role ? ROLE_ICONS[role] : "agentCodex", 16)}</div>
          <div style="min-width:0;flex:1">
            <div class="detail-title">${escapeHtml(title)}</div>
            <div class="detail-meta-row">
              <span class="code-chip" title="${escapeHtml(sid)}">${escapeHtml(sid)}</span>
              ${role ? `<span class="pill role-${role}">${icon(ROLE_ICONS[role], 10)}${escapeHtml(roleLabel(role))}</span>` : ""}
              <span class="pill">${icon("cpu", 10)}${escapeHtml(model)}</span>
              ${effort ? `<span class="pill effort">${icon("zap", 10)}${escapeHtml(tr("badgeEffort", { effort }))}</span>` : ""}
              ${isArchived ? `<span class="pill danger">${escapeHtml(tr("statusArchived"))}</span>` : ""}
              ${session?.handoffFrom ? `<span class="pill">${icon("handoff", 10)}${escapeHtml(tr("badgeHandoffFrom", { source: session.handoffFrom.slice(0, 18) }))}</span>` : ""}
            </div>
            <div class="detail-cwd">${icon("folder", 12)}<span>${escapeHtml(cwd)}</span></div>
          </div>
        </div>
      </div>

      <div class="detail-toolbar">
        <div class="btn-group">
          <button type="button" class="btn" id="btn-copy-id">${icon("copy", 13)}<span>${escapeHtml(tr("btnCopyId"))}</span></button>
          ${
            isArchived
              ? `<button type="button" class="btn btn-success" id="btn-unarchive">${icon("archiveRestore", 13)}<span>${escapeHtml(tr("btnUnarchive"))}</span></button>`
              : `<button type="button" class="btn btn-warning" id="btn-archive">${icon("archive", 13)}<span>${escapeHtml(tr("btnArchive"))}</span></button>`
          }
          <button type="button" class="btn" id="btn-handoff-new">${icon("handoff", 13)}<span>${escapeHtml(tr("btnHandoffNew"))}</span></button>
          <button type="button" class="btn" id="btn-handoff-review">${icon("eye", 13)}<span>${escapeHtml(tr("btnSendReview"))}</span></button>
        </div>

        <div class="btn-group">
          <button type="button" class="btn btn-subtle ${isBoundDev ? "active-role" : ""}" id="btn-bind-dev">${icon("pin", 12)}<span>${escapeHtml(tr("btnBindDev"))}</span></button>
          <button type="button" class="btn btn-subtle ${isBoundReview ? "active-role" : ""}" id="btn-bind-review">${icon("pin", 12)}<span>${escapeHtml(tr("btnBindReview"))}</span></button>
          <button type="button" class="btn btn-subtle ${isBoundTest ? "active-role" : ""}" id="btn-bind-test">${icon("pin", 12)}<span>${escapeHtml(tr("btnBindTest"))}</span></button>
          ${
            canUpdateModelContext && latestReply
              ? `<button type="button" class="btn" id="btn-attach-ctx">${icon("paperclip", 13)}<span>${escapeHtml(tr("btnAttachCtx"))}</span></button>`
              : ""
          }
          ${
            canMessageHost && latestReply
              ? `<button type="button" class="btn btn-primary" id="btn-send-host">${icon("messagePlus", 13)}<span>${escapeHtml(tr("btnSendHost"))}</span></button>`
              : ""
          }
        </div>
      </div>
    </div>
  `;

  const turns = transcript?.turns ?? [];
  const turnsHtml =
    turns.length > 0
      ? turns
          .map((turn) => {
            const promptText = turn.userMessages.join("\n");
            const replyText = turn.agentMessages.join("\n\n");
            const files = turn.fileChanges.flatMap((f) => f.paths);
            return `
              <div class="turn-card">
                <div class="turn-meta">
                  <span class="turn-meta-left">
                    ${icon("agentCodex", 13)}
                    <span class="code-chip">${escapeHtml(turn.turnId.slice(0, 12))}</span>
                  </span>
                  <span class="turn-meta-left">
                    ${icon("clock", 11)}
                    <span>${escapeHtml(turn.status)} · ${formatTime(turn.completedAt ?? turn.startedAt)}</span>
                  </span>
                </div>
                ${
                  promptText
                    ? `<div class="turn-prompt">
                        <div class="turn-block-label">${icon("user", 11)}<span>${escapeHtml(tr("detailUserLabel"))}</span></div>
                        <div class="turn-prompt-text">${escapeHtml(promptText)}</div>
                      </div>`
                    : ""
                }
                <div>
                  <div class="turn-block-label">${icon("bot", 11)}<span>${escapeHtml(tr("detailAssistantLabel"))}</span></div>
                  <div class="turn-reply">${escapeHtml(replyText || (turn.status === "inProgress" ? tr("detailRunningPlaceholder") : tr("detailNoTextOutput")))}</div>
                </div>
                ${
                  files.length > 0 || turn.commands.length > 0
                    ? `<div class="turn-artifacts">
                        ${files.length > 0 ? `<div class="artifact-line">${icon("fileDiff", 12)}<span><strong>${escapeHtml(tr("detailChangedFiles"))}：</strong>${escapeHtml(files.join(", "))}</span></div>` : ""}
                        ${turn.commands.length > 0 ? `<div class="artifact-line">${icon("terminal", 12)}<span><strong>${escapeHtml(tr("detailCommands"))}：</strong>${escapeHtml(turn.commands.map((c) => c.command).join(" ; "))}</span></div>` : ""}
                      </div>`
                    : ""
                }
                ${turn.error ? `<div class="pill danger">${icon("alertTriangle", 11)}${escapeHtml(turn.error)}</div>` : ""}
              </div>
            `;
          })
          .join("")
      : `<div class="empty-state">${
          session?.turnStatus === "inProgress"
            ? escapeHtml(session.lastReplyPreview || tr("detailRunningPlaceholder"))
            : escapeHtml(tr("detailNoTurns"))
        }</div>`;

  detail.innerHTML = headerHtml + turnsHtml;

  const copyBtn = document.getElementById("btn-copy-id") as HTMLButtonElement | null;
  copyBtn?.addEventListener("click", () => {
    void copyText(sid, tr("copyLabelSession"), copyBtn);
  });

  document.getElementById("btn-archive")?.addEventListener("click", async () => {
    const res = await callTool<{ sessionId?: string }>("archive_session", { session_id: sid });
    if (res) {
      showToast(tr("toastArchived", { id: shortId }));
      if (!includeArchived) {
        selectedSessionId = null;
        transcript = null;
      }
      await refreshDashboard();
    }
  });

  document.getElementById("btn-unarchive")?.addEventListener("click", async () => {
    const res = await callTool<{ sessionId?: string }>("unarchive_session", { session_id: sid });
    if (res) {
      showToast(tr("toastUnarchived", { id: shortId }));
      await refreshDashboard();
    }
  });

  document.getElementById("btn-handoff-new")?.addEventListener("click", async () => {
    const roleEl = $("compose-role") as HTMLSelectElement;
    const modelEl = $("compose-model") as HTMLSelectElement;
    const effortEl = $("compose-effort") as HTMLSelectElement;
    const inputEl = $("compose-input") as HTMLTextAreaElement;
    const targetRole = (roleEl.value as SessionRole) || "dev";
    const res = await callTool<{ targetSessionId?: string; model?: string; effort?: string }>(
      "handoff_session",
      {
        source_session: sid,
        action: "handoff",
        target_role: targetRole,
        create_new: true,
        instructions: inputEl.value.trim() || undefined,
        model: modelEl.value || undefined,
        effort: effortEl.value || undefined,
        wait_seconds: 0,
      },
    );
    if (res?.targetSessionId) {
      inputEl.value = "";
      selectedSessionId = res.targetSessionId;
      showToast(
        tr("toastHandoffOk", {
          role: roleLabel(targetRole),
          id: res.targetSessionId.slice(0, 8),
          model: res.model ?? "-",
          effort: res.effort ?? "-",
        }),
      );
      await refreshDashboard();
    }
  });

  document.getElementById("btn-handoff-review")?.addEventListener("click", async () => {
    const modelEl = $("compose-model") as HTMLSelectElement;
    const effortEl = $("compose-effort") as HTMLSelectElement;
    const inputEl = $("compose-input") as HTMLTextAreaElement;
    const res = await callTool<{ targetSessionId?: string; model?: string; effort?: string }>(
      "handoff_session",
      {
        source_session: sid,
        action: "review",
        target_role: "review",
        create_new: true,
        instructions: inputEl.value.trim() || undefined,
        model: modelEl.value || undefined,
        effort: effortEl.value || undefined,
        wait_seconds: 0,
      },
    );
    if (res?.targetSessionId) {
      inputEl.value = "";
      selectedSessionId = res.targetSessionId;
      showToast(
        tr("toastReviewOk", {
          id: res.targetSessionId.slice(0, 8),
          model: res.model ?? "-",
          effort: res.effort ?? "-",
        }),
      );
      await refreshDashboard();
    }
  });

  const bindHandlers: Array<[string, SessionRole]> = [
    ["btn-bind-dev", "dev"],
    ["btn-bind-review", "review"],
    ["btn-bind-test", "test"],
  ];
  for (const [btnId, targetRole] of bindHandlers) {
    document.getElementById(btnId)?.addEventListener("click", async () => {
      await callTool("bind_role_session", { role: targetRole, session_id: sid });
      showToast(tr("toastBoundRole", { role: roleLabel(targetRole) }));
      await refreshDashboard();
    });
  }

  document.getElementById("btn-attach-ctx")?.addEventListener("click", async () => {
    try {
      await app.updateModelContext({
        content: [
          {
            type: "text",
            text: `[Hoshi Flow | session=${sid}${role ? ` | role=${role}` : ""}]\n${latestReply.slice(0, 8000)}`,
          },
        ],
      });
      showToast(tr("toastAttachedCtx"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  });

  document.getElementById("btn-send-host")?.addEventListener("click", async () => {
    try {
      await app.sendMessage({
        role: "user",
        content: [
          {
            type: "text",
            text: tr("hostReviewPrompt", {
              target: role ? roleLabel(role) : sid,
              reply: latestReply.slice(0, 4000),
            }),
          },
        ],
      });
      showToast(tr("toastSentToHost"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  });
}

function wfTaskStatusLabel(status: WorkflowTaskStatus): string {
  switch (status) {
    case "in_progress":
      return tr("wfStatusInProgress");
    case "blocked":
      return tr("wfStatusBlocked");
    case "in_review":
      return tr("wfStatusInReview");
    case "done":
      return tr("wfStatusDone");
    case "failed":
      return tr("wfStatusFailed");
    default:
      return tr("wfStatusPending");
  }
}

function wfRunStatusLabel(status: WorkflowStatus): string {
  switch (status) {
    case "completed":
      return tr("wfRunCompleted");
    case "paused":
      return tr("wfRunPaused");
    case "archived":
      return tr("wfRunArchived");
    default:
      return tr("wfRunActive");
  }
}

function computeUiWorkflowStats(wf: WorkflowRun): {
  progressPct: number;
  doneCount: number;
  readyIds: Set<string>;
} {
  const byId = new Map<string, WorkflowTask>(wf.tasks.map((task) => [task.taskId, task]));
  const readyIds = new Set<string>();
  let doneCount = 0;
  let total = 0;
  for (const task of wf.tasks) {
    if (task.status === "done") {
      doneCount += 1;
      total += 100;
    } else if (task.status === "in_progress" || task.status === "in_review") {
      total += Math.max(task.status === "in_review" ? 80 : 15, task.progressPct ?? 25);
    } else if (task.status === "pending") {
      const depsOk = (task.dependsOn ?? []).every((depId) => byId.get(depId)?.status === "done");
      if (depsOk) readyIds.add(task.taskId);
    }
  }
  const progressPct = wf.tasks.length > 0 ? Math.round(total / wf.tasks.length) : 0;
  return { progressPct, doneCount, readyIds };
}

function renderWorkflows(isSilentPoll = false): void {
  const listEl = $("workflows-list");
  const detailEl = $("workflow-detail");
  const countEl = $("workflows-count");
  const workflows = dashboard?.workflows ?? [];
  countEl.textContent = String(workflows.length);

  if (workflows.length === 0) {
    selectedWorkflowId = null;
    listEl.innerHTML = `<div class="empty-state">${escapeHtml(tr("wfEmpty"))}</div>`;
    detailEl.innerHTML = `<div class="empty-state">${escapeHtml(tr("wfSelectHint"))}</div>`;
    return;
  }

  if (!selectedWorkflowId || !workflows.some((w) => w.workflowId === selectedWorkflowId)) {
    selectedWorkflowId = workflows[0].workflowId;
  }

  listEl.innerHTML = workflows
    .map((wf) => {
      const stats = computeUiWorkflowStats(wf);
      const selected = wf.workflowId === selectedWorkflowId;
      const pillClass = wf.status === "completed" ? "done" : wf.status === "active" ? "running" : "";
      return `
        <button type="button" class="item-card wf-list-item ${selected ? "selected" : ""}" data-wf-id="${escapeHtml(wf.workflowId)}">
          <div class="session-card-head">
            <span class="session-title">${escapeHtml(wf.title)}</span>
            <span class="pill ${pillClass}">${escapeHtml(wfRunStatusLabel(wf.status))}</span>
          </div>
          <div class="session-meta">
            <span class="code-chip">${escapeHtml(wf.workflowId)}</span>
            <span>${stats.doneCount}/${wf.tasks.length}</span>
            <span>${escapeHtml(tr("wfProgressLabel", { pct: stats.progressPct }))}</span>
          </div>
          <div class="wf-progress-track">
            <div class="wf-progress-fill" style="width:${stats.progressPct}%"></div>
          </div>
        </button>
      `;
    })
    .join("");

  listEl.querySelectorAll<HTMLButtonElement>("[data-wf-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedWorkflowId = btn.dataset.wfId ?? null;
      renderWorkflows(false);
    });
  });

  if (isSilentPoll && document.activeElement && detailEl.contains(document.activeElement)) {
    return;
  }

  const wf = workflows.find((w) => w.workflowId === selectedWorkflowId);
  if (!wf) {
    detailEl.innerHTML = `<div class="empty-state">${escapeHtml(tr("wfSelectHint"))}</div>`;
    return;
  }

  const stats = computeUiWorkflowStats(wf);
  const wfMessages = (dashboard?.peerMessages ?? [])
    .filter((m) => m.workflowId === wf.workflowId || m.to === `workflow:${wf.workflowId}`)
    .slice(0, 8);

  detailEl.innerHTML = `
    <div class="card-head">
      <div style="min-width:0;flex:1">
        <div class="card-title-group">
          <span class="card-title-ico ico-accent">${icon("gitBranch", 15)}</span>
          <span class="card-title">${escapeHtml(wf.title)}</span>
          <span class="code-chip">${escapeHtml(wf.workflowId)}</span>
          <span class="pill ${wf.status === "completed" ? "done" : "running"}">${escapeHtml(wfRunStatusLabel(wf.status))}</span>
        </div>
        <div class="muted" style="margin-top:4px">${escapeHtml(wf.goal)}</div>
        ${wf.cwd ? `<div class="detail-cwd">${icon("folder", 11)}<span>${escapeHtml(wf.cwd)}</span></div>` : ""}
      </div>
      <div class="btn-group">
        <button type="button" class="btn" id="btn-wf-copy">${icon("copy", 12)}<span>${escapeHtml(tr("btnCopyId"))}</span></button>
        <button type="button" class="btn btn-warning" id="btn-wf-archive">${icon("archive", 12)}<span>${escapeHtml(tr("wfArchiveBtn"))}</span></button>
      </div>
    </div>

    <div class="card-stack">
      <div class="session-card-head">
        <span class="muted">${escapeHtml(tr("wfProgressLabel", { pct: stats.progressPct }))} (${stats.doneCount}/${wf.tasks.length})</span>
        ${wf.participants.length > 0 ? `<span class="muted">${escapeHtml(wf.participants.map((p) => p.slice(0, 14)).join(", "))}</span>` : ""}
      </div>
      <div class="wf-progress-track">
        <div class="wf-progress-fill" style="width:${stats.progressPct}%"></div>
      </div>

      ${wf.tasks
        .map((task) => {
          const isReady = stats.readyIds.has(task.taskId);
          const cardCls =
            task.status === "done"
              ? "is-done"
              : task.status === "blocked" || task.status === "failed"
                ? "is-blocked"
                : isReady
                  ? "is-ready"
                  : "";
          const pillCls =
            task.status === "done"
              ? "done"
              : task.status === "in_progress" || task.status === "in_review"
                ? "running"
                : task.status === "blocked" || task.status === "failed"
                  ? "danger"
                  : "";
          return `
            <div class="wf-task-card ${cardCls}" data-task-id="${escapeHtml(task.taskId)}">
              <div class="session-card-head">
                <span class="session-title" style="display:inline-flex;align-items:center;gap:6px">
                  <span class="code-chip">${escapeHtml(task.taskId)}</span>
                  <span>${escapeHtml(task.title)}</span>
                </span>
                <div class="btn-group">
                  ${isReady ? `<span class="pill role">${escapeHtml(tr("wfReadyTag"))}</span>` : ""}
                  <span class="pill ${pillCls}">${escapeHtml(wfTaskStatusLabel(task.status))}</span>
                </div>
              </div>
              <div class="session-meta">
                ${task.stage ? `<span class="pill">${escapeHtml(task.stage)}</span>` : ""}
                ${task.role ? `<span class="pill role-${task.role}">${icon(ROLE_ICONS[task.role], 10)}${escapeHtml(roleLabel(task.role))}</span>` : ""}
                ${task.assignee ? `<span class="code-chip">${escapeHtml(task.assignee.slice(0, 22))}</span>` : ""}
                ${task.dependsOn?.length ? `<span class="muted">${escapeHtml(tr("wfDepsTag", { deps: task.dependsOn.join(", ") }))}</span>` : ""}
              </div>
              ${task.description ? `<div class="muted">${escapeHtml(task.description)}</div>` : ""}
              ${task.resultSummary ? `<div class="turn-reply">${escapeHtml(task.resultSummary)}</div>` : ""}
              ${task.files?.length ? `<div class="artifact-line">${icon("fileDiff", 11)}<span>${escapeHtml(task.files.join(", "))}</span></div>` : ""}
              <div class="wf-task-dispatch-row">
                ${
                  task.status !== "done"
                    ? `
                      <input type="text" class="input" style="flex:1;min-width:140px" list="peer-targets-list" data-task-target placeholder="${escapeHtml(tr("wfDispatchTargetPlaceholder"))}" value="${escapeHtml(task.assignee || task.role || "")}" />
                      <button type="button" class="btn btn-primary" data-task-dispatch>${icon("play", 11)}<span>${escapeHtml(tr("wfDispatchBtn"))}</span></button>
                    `
                    : ""
                }
                <button type="button" class="btn btn-subtle" data-task-status="in_progress">${escapeHtml(tr("wfStatusInProgress"))}</button>
                <button type="button" class="btn btn-subtle" data-task-status="in_review">${escapeHtml(tr("wfStatusInReview"))}</button>
                <button type="button" class="btn btn-success" data-task-status="done">${icon("checkCircle", 11)}<span>${escapeHtml(tr("wfStatusDone"))}</span></button>
                <button type="button" class="btn btn-danger" data-task-status="blocked">${escapeHtml(tr("wfStatusBlocked"))}</button>
              </div>
            </div>
          `;
        })
        .join("")}

      ${
        wfMessages.length > 0
          ? `<div class="card-stack" style="padding:4px 0 0">
              ${wfMessages
                .map(
                  (m) => `
                    <div class="item-card">
                      <div class="session-card-head">
                        <span class="pill role">#${m.seq} · ${escapeHtml(m.kind)}</span>
                        <span class="muted">${escapeHtml(m.from)} → ${escapeHtml(m.to)}</span>
                      </div>
                      <div class="session-title">${escapeHtml(m.title)}</div>
                      <div class="muted">${escapeHtml(m.message.slice(0, 260))}</div>
                    </div>
                  `,
                )
                .join("")}
            </div>`
          : ""
      }
    </div>

    <div class="wf-sync-bar">
      <input type="text" id="wf-sync-input" class="input" style="flex:1" placeholder="${escapeHtml(tr("wfSyncPlaceholder"))}" />
      <button type="button" class="btn btn-primary" id="btn-wf-sync">${icon("radio", 12)}<span>${escapeHtml(tr("wfSyncBtn"))}</span></button>
    </div>
  `;

  const copyWfBtn = document.getElementById("btn-wf-copy") as HTMLButtonElement | null;
  copyWfBtn?.addEventListener("click", () => {
    void copyText(`workflow:${wf.workflowId}`, "Workflow ID", copyWfBtn);
  });

  document.getElementById("btn-wf-archive")?.addEventListener("click", async () => {
    const res = await callTool("update_workflow_task", {
      workflow_id: wf.workflowId,
      task_id: "_workflow",
      workflow_status: "archived",
    });
    if (res) {
      showToast(tr("wfArchivedToast", { id: wf.workflowId }));
      selectedWorkflowId = null;
      await refreshDashboard(false);
    }
  });

  detailEl.querySelectorAll<HTMLElement>("[data-task-id]").forEach((card) => {
    const taskId = card.dataset.taskId!;
    card.querySelector<HTMLButtonElement>("[data-task-dispatch]")?.addEventListener("click", async () => {
      const targetInput = card.querySelector<HTMLInputElement>("[data-task-target]");
      const modelEl = $("compose-model") as HTMLSelectElement;
      const effortEl = $("compose-effort") as HTMLSelectElement;
      const target = targetInput?.value.trim() || undefined;
      const res = await callTool<{ dispatchResult?: { targetPeer?: string } }>(
        "dispatch_workflow_task",
        {
          workflow_id: wf.workflowId,
          task_id: taskId,
          target,
          model: modelEl.value || undefined,
          effort: effortEl.value || undefined,
          force: true,
        },
      );
      if (res) {
        showToast(
          tr("wfTaskDispatchedToast", {
            taskId,
            target: res.dispatchResult?.targetPeer ?? target ?? "-",
          }),
        );
        await refreshDashboard(false);
      }
    });

    card.querySelectorAll<HTMLButtonElement>("[data-task-status]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const nextStatus = btn.dataset.taskStatus as WorkflowTaskStatus;
        const res = await callTool("update_workflow_task", {
          workflow_id: wf.workflowId,
          task_id: taskId,
          status: nextStatus,
        });
        if (res) {
          showToast(tr("wfTaskUpdatedToast", { taskId, status: wfTaskStatusLabel(nextStatus) }));
          await refreshDashboard(false);
        }
      });
    });
  });

  document.getElementById("btn-wf-sync")?.addEventListener("click", async () => {
    const syncInput = document.getElementById("wf-sync-input") as HTMLInputElement | null;
    const text = syncInput?.value.trim();
    if (!text) return;
    const res = await callTool("send_peer_message", {
      from_session: "ui",
      to: `workflow:${wf.workflowId}`,
      kind: "sync",
      title: `Sync: ${wf.title}`,
      message: text,
      workflow_id: wf.workflowId,
    });
    if (res && syncInput) {
      syncInput.value = "";
      showToast(tr("wfSyncSentToast", { id: wf.workflowId }));
      await refreshDashboard(false);
    }
  });
}

function renderAgyConversations(isSilentPoll = false): void {
  const listEl = $("agy-list");
  if (isSilentPoll && openAgyPeerComposeId && document.activeElement && listEl.contains(document.activeElement)) {
    return;
  }
  const countEl = $("agy-count");
  const all: AgyConversationMeta[] = dashboard?.agyConversations ?? [];
  const peerMsgs = dashboard?.peerMessages ?? [];
  const query = agySearchQuery.trim().toLowerCase();
  const filtered = query
    ? all.filter(
        (c) =>
          c.conversationId.toLowerCase().includes(query) ||
          c.shortId.toLowerCase().includes(query) ||
          c.title.toLowerCase().includes(query) ||
          c.preview.toLowerCase().includes(query),
      )
    : all;

  countEl.textContent = String(filtered.length);
  $("btn-clear-agy-search").classList.toggle("hidden", agySearchQuery.length === 0);

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="empty-state">${escapeHtml(tr("agyEmpty"))}</div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((c) => {
      const targetKey = `agy:${c.conversationId}`;
      const unreadForConv = peerMsgs.filter(
        (m) => m.to === targetKey && m.deliveryStatus !== "read",
      ).length;
      const isPeerOpen = openAgyPeerComposeId === c.conversationId;
      return `
        <div class="item-card" data-agy-id="${escapeHtml(c.conversationId)}">
          <div class="session-card-head">
            <span class="session-title" style="display:inline-flex;align-items:center;gap:6px">
              ${icon("agentAgy", 14)}
              <span>${escapeHtml(c.title)}</span>
            </span>
            <div class="btn-group">
              ${unreadForConv > 0 ? `<span class="pill pill-peer-queued">${escapeHtml(tr("agyPeerUnread", { count: unreadForConv }))}</span>` : ""}
              <span class="pill">${escapeHtml(tr("agyMsgCount", { count: c.messageCount }))}</span>
            </div>
          </div>
          <div class="session-meta">
            <span class="code-chip">agy:${escapeHtml(c.shortId)}</span>
            <span class="muted">${escapeHtml(c.conversationId)}</span>
            <span>${icon("clock", 11)} ${formatTime(c.updatedAt)}</span>
          </div>
          ${c.preview ? `<div class="session-preview">${escapeHtml(c.preview)}</div>` : ""}
          <div class="item-actions">
            <button type="button" class="btn" data-agy-copy>${icon("copy", 12)}<span>${escapeHtml(tr("btnCopyId"))}</span></button>
            <button type="button" class="btn btn-primary" data-agy-peer-toggle>${icon("radio", 12)}<span>${escapeHtml(tr("agySendPeerBtn"))}</span></button>
            <button type="button" class="btn" data-agy-fill>${icon("link", 12)}<span>${escapeHtml(tr("agyFillComposer"))}</span></button>
            <button type="button" class="btn" data-agy-handoff="dev">${icon("code", 12)}<span>${escapeHtml(tr("agyHandoffDev"))}</span></button>
            <button type="button" class="btn" data-agy-handoff="review">${icon("shieldCheck", 12)}<span>${escapeHtml(tr("agyHandoffReview"))}</span></button>
            <button type="button" class="btn" data-agy-handoff="test">${icon("flask", 12)}<span>${escapeHtml(tr("agyHandoffTest"))}</span></button>
          </div>
          ${
            isPeerOpen
              ? `<div class="inline-peer-box">
                  <div class="peer-composer-row">
                    <input type="text" class="input" style="flex:1" data-agy-peer-title placeholder="${escapeHtml(tr("agyPeerTitlePlaceholder"))}" />
                    <select class="select" data-agy-peer-kind style="width:105px">
                      <option value="message">message</option>
                      <option value="task">task</option>
                      <option value="sync">sync</option>
                      <option value="progress">progress</option>
                    </select>
                  </div>
                  <div class="peer-composer-row">
                    <input type="text" class="input" style="flex:1" data-agy-peer-msg placeholder="${escapeHtml(tr("agyPeerMsgPlaceholder"))}" />
                    <button type="button" class="btn btn-primary" data-agy-peer-send>${icon("send", 12)}<span>${escapeHtml(tr("btnSend"))}</span></button>
                  </div>
                </div>`
              : ""
          }
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll<HTMLElement>("[data-agy-id]").forEach((card) => {
    const convId = card.dataset.agyId!;
    const ref = `agy:${convId}`;
    const copyBtn = card.querySelector<HTMLButtonElement>("[data-agy-copy]");
    copyBtn?.addEventListener("click", () => {
      void copyText(ref, tr("copyLabelAgy"), copyBtn);
    });
    card.querySelector("[data-agy-peer-toggle]")?.addEventListener("click", () => {
      openAgyPeerComposeId = openAgyPeerComposeId === convId ? null : convId;
      renderAgyConversations(false);
    });
    card.querySelector("[data-agy-peer-send]")?.addEventListener("click", async () => {
      const titleInput = card.querySelector<HTMLInputElement>("[data-agy-peer-title]");
      const msgInput = card.querySelector<HTMLInputElement>("[data-agy-peer-msg]");
      const kindSel = card.querySelector<HTMLSelectElement>("[data-agy-peer-kind]");
      const msgText = msgInput?.value.trim();
      if (!msgText) return;
      const titleText = titleInput?.value.trim() || msgText.slice(0, 48);
      const res = await callTool<{ message?: PeerMessage; targetPeer?: string }>(
        "send_peer_message",
        {
          from_session: "ui",
          to: ref,
          kind: kindSel?.value || "message",
          title: titleText,
          message: msgText,
        },
      );
      if (res) {
        openAgyPeerComposeId = null;
        showToast(
          tr("agyPeerSent", {
            target: `agy:${convId.slice(0, 8)}`,
            seq: res.message?.seq ?? "-",
          }),
        );
        await refreshDashboard(false);
      }
    });
    card.querySelector("[data-agy-fill]")?.addEventListener("click", () => {
      ($("compose-target-id") as HTMLInputElement).value = ref;
      ($("compose-mode") as HTMLSelectElement).value = "handoff";
      switchTab("all");
      ($("compose-input") as HTMLTextAreaElement).focus();
      showToast(tr("toastFilledSource", { ref: ref.slice(0, 16) }));
    });
    card.querySelectorAll<HTMLButtonElement>("[data-agy-handoff]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const targetRole = btn.dataset.agyHandoff as SessionRole;
        const modelEl = $("compose-model") as HTMLSelectElement;
        const effortEl = $("compose-effort") as HTMLSelectElement;
        const res = await callTool<{ targetSessionId?: string; model?: string; effort?: string }>(
          "handoff_session",
          {
            source_session: ref,
            action: targetRole === "review" ? "review" : "handoff",
            target_role: targetRole,
            create_new: true,
            model: modelEl.value || undefined,
            effort: effortEl.value || undefined,
            wait_seconds: 0,
          },
        );
        if (res?.targetSessionId) {
          selectedSessionId = res.targetSessionId;
          switchTab("all");
          showToast(
            tr("toastAgyHandoffOk", {
              role: roleLabel(targetRole),
              id: res.targetSessionId.slice(0, 8),
              model: res.model ?? "-",
              effort: res.effort ?? "-",
            }),
          );
          await refreshDashboard();
        }
      });
    });
  });
}

function syncPeerTargetsDatalist(): void {
  const datalist = document.getElementById("peer-targets-list");
  if (!datalist || !dashboard) return;
  const opts: string[] = [
    "dev",
    "review",
    "test",
    "claude:desktop",
    "new:claude",
    "broadcast",
    "new:codex",
    "new:agy",
    ...(dashboard.claudeSessions ?? []).slice(0, 15).map((s) => `claude:${s.sessionId}`),
    ...(dashboard.peers ?? []).filter((p) => p.platform === "claude").map((p) => p.peerId),
    ...(dashboard.workflows ?? []).map((w) => `workflow:${w.workflowId}`),
    ...(dashboard.agyConversations ?? []).map((c) => `agy:${c.conversationId}`),
    ...(dashboard.sessions ?? []).slice(0, 20).map((s) => `codex:${s.sessionId}`),
  ];
  const unique = Array.from(new Set(opts));
  datalist.innerHTML = unique.map((val) => `<option value="${escapeHtml(val)}"></option>`).join("");
}

function renderInbox(isSilentPoll = false): void {
  syncPeerTargetsDatalist();

  const peerListEl = $("peer-messages-list");
  const peerCountEl = $("peer-bus-count");
  const pendingEl = $("pending-list");
  const messagesEl = $("messages-list");
  const pendingCount = $("pending-count");
  const messagesCount = $("messages-count");

  const peerMessages = dashboard?.peerMessages ?? [];
  const pending = dashboard?.pendingRequests ?? [];
  const messages = dashboard?.inbox ?? [];

  peerCountEl.textContent = String(peerMessages.length);
  pendingCount.textContent = String(pending.length);
  messagesCount.textContent = String(messages.length);

  if (peerMessages.length === 0) {
    peerListEl.innerHTML = `<div class="empty-state">${escapeHtml(tr("peerBusEmpty"))}</div>`;
  } else {
    peerListEl.innerHTML = peerMessages
      .slice(0, 40)
      .map((m) => {
        const statusCls =
          m.deliveryStatus === "read"
            ? "pill-peer-read"
            : m.deliveryStatus === "queued"
              ? "pill-peer-queued"
              : "pill-peer-delivered";
        return `
          <div class="item-card" data-peer-msg-seq="${m.seq}">
            <div class="session-card-head">
              <div class="btn-group">
                <span class="pill role">#${m.seq} · ${escapeHtml(m.kind)}${m.priority === "high" ? " !" : ""}</span>
                <span class="pill ${statusCls}">${escapeHtml(m.deliveryStatus)}</span>
                ${m.workflowId ? `<span class="code-chip">${escapeHtml(m.workflowId)}${m.taskId ? `/${escapeHtml(m.taskId)}` : ""}</span>` : ""}
              </div>
              <span class="muted">${escapeHtml(m.from.slice(0, 18))} → ${escapeHtml(m.to.slice(0, 18))}</span>
            </div>
            <div class="session-title">${escapeHtml(m.title)}</div>
            <div class="turn-reply">${escapeHtml(m.message)}</div>
            ${m.files?.length ? `<div class="artifact-line">${icon("fileDiff", 11)}<span>${escapeHtml(m.files.join(", "))}</span></div>` : ""}
            <div class="item-actions">
              ${
                canMessageHost
                  ? `<button type="button" class="btn btn-primary" data-peer-deliver>${icon("messagePlus", 12)}<span>${escapeHtml(tr("peerDeliverChatBtn"))}</span></button>`
                  : ""
              }
              ${
                canUpdateModelContext
                  ? `<button type="button" class="btn" data-peer-attach>${icon("paperclip", 12)}<span>${escapeHtml(tr("btnAttachCtx"))}</span></button>`
                  : ""
              }
              <button type="button" class="btn" data-peer-reply>${icon("send", 12)}<span>${escapeHtml(tr("peerReplyBtn"))}</span></button>
              ${
                m.deliveryStatus !== "read"
                  ? `<button type="button" class="btn btn-subtle" data-peer-ack>${icon("check", 12)}<span>${escapeHtml(tr("peerMarkReadBtn"))}</span></button>`
                  : ""
              }
            </div>
          </div>
        `;
      })
      .join("");

    peerListEl.querySelectorAll<HTMLElement>("[data-peer-msg-seq]").forEach((card) => {
      const seq = Number(card.dataset.peerMsgSeq);
      const msg = peerMessages.find((item) => item.seq === seq);
      if (!msg) return;

      card.querySelector("[data-peer-deliver]")?.addEventListener("click", async () => {
        try {
          await app.sendMessage({
            role: "user",
            content: [
              {
                type: "text",
                text: tr("hostPeerPrompt", {
                  from: msg.from,
                  seq: msg.seq,
                  kind: msg.kind,
                  title: msg.title,
                  message: msg.message.slice(0, 4000),
                }),
              },
            ],
          });
          showToast(tr("peerDeliveredToChat", { seq: msg.seq }));
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), true);
        }
      });

      card.querySelector("[data-peer-attach]")?.addEventListener("click", async () => {
        try {
          await app.updateModelContext({
            content: [
              {
                type: "text",
                text: `[Hoshi Flow Peer #${msg.seq} | ${msg.from} -> ${msg.to} | ${msg.kind}]\n${msg.title}\n\n${msg.message.slice(0, 6000)}`,
              },
            ],
          });
          showToast(tr("toastAttachedCtx"));
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), true);
        }
      });

      card.querySelector("[data-peer-reply]")?.addEventListener("click", () => {
        ($("peer-compose-to") as HTMLInputElement).value = msg.from;
        ($("peer-compose-kind") as HTMLSelectElement).value = "reply";
        ($("peer-compose-title") as HTMLInputElement).value = msg.title.startsWith("Re:")
          ? msg.title
          : `Re: ${msg.title}`;
        ($("peer-compose-msg") as HTMLInputElement).focus();
      });

      card.querySelector("[data-peer-ack]")?.addEventListener("click", async () => {
        await callTool("get_peer_messages", {
          session_ref: msg.to,
          ack_up_to_seq: msg.seq,
          limit: 1,
        });
        showToast(tr("peerMarkedRead"));
        await refreshDashboard(false);
      });
    });
  }

  if (isSilentPoll && document.activeElement && pendingEl.contains(document.activeElement)) {
    return;
  }

  if (pending.length === 0) {
    pendingEl.innerHTML = `<div class="empty-state">${escapeHtml(tr("inboxPendingEmpty"))}</div>`;
  } else {
    pendingEl.innerHTML = pending
      .map((req) => {
        const isApproval =
          req.kind === "command_approval" || req.kind === "file_change_approval";
        const kindIcon: IconName =
          req.kind === "command_approval"
            ? "terminal"
            : req.kind === "file_change_approval"
              ? "fileDiff"
              : "alertTriangle";
        const options = Array.isArray(req.payload?.options)
          ? (req.payload.options as string[])
          : [];
        return `
          <div class="item-card" data-req-id="${escapeHtml(req.requestId)}">
            <div class="session-card-head">
              <span class="pill danger">${icon(kindIcon, 11)}${escapeHtml(req.kind)}</span>
              <span class="muted">${escapeHtml(req.role ? roleLabel(req.role) : req.source)}</span>
            </div>
            <div>${escapeHtml(req.summary)}</div>
            ${
              isApproval
                ? `<div class="item-actions">
                    <button type="button" class="btn btn-success" data-decide="accept">${icon("check", 12)}<span>${escapeHtml(tr("inboxApproveOnce"))}</span></button>
                    <button type="button" class="btn" data-decide="acceptForSession">${escapeHtml(tr("inboxApproveSession"))}</button>
                    <button type="button" class="btn btn-danger" data-decide="decline">${icon("x", 12)}<span>${escapeHtml(tr("inboxDecline"))}</span></button>
                  </div>`
                : `<div class="item-actions">
                    ${options
                      .map(
                        (opt) =>
                          `<button type="button" class="btn" data-quick-reply="${escapeHtml(opt)}">${escapeHtml(opt)}</button>`,
                      )
                      .join("")}
                    <input type="text" class="input" style="flex:1;min-width:140px" placeholder="${escapeHtml(tr("inboxReplyPlaceholder"))}" data-reply-input />
                    <button type="button" class="btn btn-primary" data-send-reply>${icon("send", 12)}<span>${escapeHtml(tr("inboxSendReply"))}</span></button>
                    <button type="button" class="btn btn-subtle" data-dismiss-req>${icon("x", 12)}<span>${escapeHtml(tr("inboxDismiss"))}</span></button>
                  </div>`
            }
          </div>
        `;
      })
      .join("");

    pendingEl.querySelectorAll<HTMLElement>("[data-req-id]").forEach((card) => {
      const reqId = card.dataset.reqId!;
      card.querySelectorAll<HTMLButtonElement>("[data-decide]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await callTool("respond_codex_request", {
            request_id: reqId,
            decision: btn.dataset.decide,
          });
          showToast(tr("toastDecisionSent", { decision: btn.dataset.decide ?? "" }));
          await refreshDashboard();
        });
      });
      card.querySelectorAll<HTMLButtonElement>("[data-quick-reply]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await callTool("respond_codex_request", {
            request_id: reqId,
            reply: btn.dataset.quickReply,
          });
          showToast(tr("toastReplySent"));
          await refreshDashboard();
        });
      });
      card.querySelector<HTMLButtonElement>("[data-send-reply]")?.addEventListener("click", async () => {
        const input = card.querySelector<HTMLInputElement>("[data-reply-input]");
        const reply = input?.value.trim();
        if (!reply) return;
        await callTool("respond_codex_request", { request_id: reqId, reply });
        showToast(tr("toastReplySent"));
        await refreshDashboard();
      });
      card.querySelector<HTMLButtonElement>("[data-dismiss-req]")?.addEventListener("click", async () => {
        await callTool("respond_codex_request", { request_id: reqId, decision: "cancel" });
        showToast(tr("inboxDismissed"));
        await refreshDashboard();
      });
    });
  }

  const unreadInbox = messages.filter((m) => !m.read && m.direction === "codex_to_agy");
  const markAllBtn = $("btn-inbox-mark-all");
  markAllBtn.classList.toggle("hidden", unreadInbox.length === 0);

  if (messages.length === 0) {
    messagesEl.innerHTML = `<div class="empty-state">${escapeHtml(tr("inboxMessagesEmpty"))}</div>`;
  } else {
    messagesEl.innerHTML = messages
      .slice(0, 40)
      .map(
        (m) => `
          <div class="item-card">
            <div class="session-card-head">
              <span class="pill ${m.direction === "codex_to_agy" ? "role" : "done"}">
                ${icon("arrowRight", 10)}
                ${escapeHtml(m.direction === "codex_to_agy" ? tr("dirCodexToAgy") : tr("dirAgyToCodex"))} · ${escapeHtml(m.kind)}
              </span>
              <span class="muted">#${m.seq} · ${escapeHtml(m.source)}</span>
            </div>
            <div class="session-title">${escapeHtml(m.title)}</div>
            <div class="turn-reply">${escapeHtml(m.message)}</div>
            ${m.suggestedNextAction ? `<div class="muted">${escapeHtml(tr("inboxSuggestedNext", { action: m.suggestedNextAction }))}</div>` : ""}
          </div>
        `,
      )
      .join("");
  }
}

function renderSettings(): void {
  const hubEl = $("settings-hub-body");
  const modelsEl = $("model-defaults-list");
  const rolesEl = $("role-defaults-list");
  const modelsCount = $("models-count");

  const codexConnected = Boolean(dashboard?.bridgeStatus.connected);
  const agyLsConnected = Boolean(dashboard?.bridgeStatus.agyLsConnected);
  const claudeWakeReady = Boolean(dashboard?.bridgeStatus.claudeWakeAvailable);
  const claudeVersion = dashboard?.bridgeStatus.claudeVersion;
  const claudePeers = (dashboard?.peers ?? []).filter((p) => p.platform === "claude");
  const claudeConnected = claudeWakeReady || claudePeers.length > 0;
  hubEl.innerHTML = `
    <div class="hub-block">
      <div class="hub-block-label">${icon("globe", 13)}<span>${escapeHtml(tr("languageLabel"))}</span></div>
      <div class="locale-grid">
        ${SUPPORTED_LOCALES.map(
          (loc) => `
            <button type="button" class="locale-btn ${loc.code === currentLocale ? "active" : ""}" data-set-locale="${loc.code}">
              <span>${escapeHtml(loc.label)}</span>
              ${loc.code === currentLocale ? icon("check", 12) : ""}
            </button>
          `,
        ).join("")}
      </div>
    </div>

    <div class="hub-block">
      <div class="hub-block-label">${icon("workflow", 13)}<span>${escapeHtml(tr("settingsAgentsLabel"))}</span></div>
      <div class="agent-roster">
        <div class="agent-row">
          <span class="agent-id">
            <span class="agent-badge-ico agy">${icon("agentAgy", 13)}</span>
            <span>Antigravity (AGY / Gemini)</span>
          </span>
          <span class="pill done">${escapeHtml(agyLsConnected ? tr("agentStatusAutoWake") : tr("agentStatusConnected"))}</span>
        </div>
        <div class="agent-row">
          <span class="agent-id">
            <span class="agent-badge-ico codex">${icon("agentCodex", 13)}</span>
            <span>OpenAI Codex</span>
          </span>
          <span class="pill ${codexConnected ? "done" : ""}">${escapeHtml(codexConnected ? tr("agentStatusConnected") : tr("agentStatusStandby"))}</span>
        </div>
        <div class="agent-row">
          <span class="agent-id">
            <span class="agent-badge-ico claude">${icon("agentClaude", 13)}</span>
            <span>Claude Desktop / Code${claudeVersion ? ` (${escapeHtml(claudeVersion)})` : ""}</span>
          </span>
          <span class="pill ${claudeConnected ? "done" : "role"}">${escapeHtml(claudeWakeReady ? tr("agentStatusAutoWake") : claudeConnected ? tr("agentStatusConnected") : tr("agentStatusStandby"))}</span>
        </div>
      </div>
    </div>
  `;

  hubEl.querySelectorAll<HTMLButtonElement>("[data-set-locale]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.setLocale as UiLocale;
      void setLocale(next, true);
    });
  });

  const models = dashboard?.models ?? [];
  const modelDefaults = dashboard?.modelDefaultEfforts ?? {};
  const roleDefaults = dashboard?.roleDefaults ?? {};

  modelsCount.textContent = tr("settingsModelsCount", { count: models.length });

  if (models.length === 0) {
    modelsEl.innerHTML = `<div class="empty-state">${escapeHtml(tr("settingsModelsEmpty"))}</div>`;
  } else {
    modelsEl.innerHTML = models
      .map((m) => {
        const current: string = modelDefaults[m.model] ?? "";
        const supported =
          m.supportedReasoningEfforts.length > 0
            ? m.supportedReasoningEfforts
            : [...FALLBACK_EFFORTS];
        const choices = current && !supported.includes(current) ? [...supported, current] : supported;
        return `
          <div class="item-card">
            <div class="setting-row-inline">
              <div>
                <div class="session-title">${escapeHtml(m.displayName || m.model)}</div>
                <div class="muted" style="margin-top:2px">
                  <span class="code-chip">${escapeHtml(m.model)}</span>
                  · ${escapeHtml(tr("settingsCatalogDefault", { effort: m.defaultReasoningEffort ?? "-" }))}
                </div>
              </div>
              <select class="select" style="min-width:130px" data-model-effort="${escapeHtml(m.model)}">
                <option value="" ${current === "" ? "selected" : ""}>${escapeHtml(tr("settingsFollowDefault"))}</option>
                ${choices
                  .map(
                    (lv) =>
                      `<option value="${escapeHtml(lv)}" ${current === lv ? "selected" : ""}>${escapeHtml(lv)}</option>`,
                  )
                  .join("")}
              </select>
            </div>
          </div>
        `;
      })
      .join("");

    modelsEl.querySelectorAll<HTMLSelectElement>("[data-model-effort]").forEach((sel) => {
      sel.addEventListener("change", async () => {
        const modelName = sel.dataset.modelEffort!;
        const nextEffort = sel.value || null;
        const res = await callTool("configure_model_defaults", {
          model: modelName,
          default_effort: nextEffort,
        });
        if (res) {
          showToast(
            nextEffort
              ? tr("toastModelEffortSaved", { model: modelName, effort: nextEffort })
              : tr("toastModelEffortCleared", { model: modelName }),
          );
          await refreshDashboard(false);
        }
      });
    });
  }

  const roles: SessionRole[] = ["dev", "review", "test"];
  rolesEl.innerHTML = roles
    .map((role) => {
      const builtin = BUILTIN_ROLE_DEFAULTS[role];
      const ov = roleDefaults[role] ?? {};
      const selectedModel: string = ov.model ?? "";
      const effectiveModel = selectedModel || builtin.model;
      const supportedEfforts = getSupportedEffortsForModel(effectiveModel);
      const selectedEffort: string = ov.effort ?? "";
      const selectedSandbox: string = ov.sandbox ?? "";
      const effortChoices =
        selectedEffort && !supportedEfforts.includes(selectedEffort)
          ? [...supportedEfforts, selectedEffort]
          : supportedEfforts;

      return `
        <div class="item-card" data-role-setting="${role}">
          <div class="session-card-head">
            <span class="session-title" style="display:inline-flex;align-items:center;gap:6px">
              ${icon(ROLE_ICONS[role], 13)}
              <span>${escapeHtml(roleLabel(role))} (${role})</span>
            </span>
            <span class="muted">${escapeHtml(tr("settingsBuiltInSummary", { model: builtin.model, effort: builtin.effort, sandbox: builtin.sandbox }))}</span>
          </div>
          <div class="setting-controls">
            <label class="setting-field">
              <span class="setting-label">${escapeHtml(tr("settingsDefaultModel"))}</span>
              <select class="select" data-role-model="${role}">
                <option value="" ${selectedModel === "" ? "selected" : ""}>${escapeHtml(tr("settingsBuiltInOption", { value: builtin.model }))}</option>
                ${models
                  .map(
                    (m) =>
                      `<option value="${escapeHtml(m.model)}" ${selectedModel === m.model ? "selected" : ""}>${escapeHtml(m.model)}</option>`,
                  )
                  .join("")}
              </select>
            </label>
            <label class="setting-field">
              <span class="setting-label">${escapeHtml(tr("settingsDefaultEffort"))}</span>
              <select class="select" data-role-effort="${role}">
                <option value="" ${selectedEffort === "" ? "selected" : ""}>${escapeHtml(tr("settingsBuiltInOption", { value: builtin.effort }))}</option>
                ${effortChoices
                  .map(
                    (lv) =>
                      `<option value="${escapeHtml(lv)}" ${selectedEffort === lv ? "selected" : ""}>${escapeHtml(lv)}</option>`,
                  )
                  .join("")}
              </select>
            </label>
            <label class="setting-field">
              <span class="setting-label">${escapeHtml(tr("settingsDefaultSandbox"))}</span>
              <select class="select" data-role-sandbox="${role}">
                <option value="" ${selectedSandbox === "" ? "selected" : ""}>${escapeHtml(tr("settingsBuiltInOption", { value: builtin.sandbox }))}</option>
                <option value="read-only" ${selectedSandbox === "read-only" ? "selected" : ""}>read-only</option>
                <option value="workspace-write" ${selectedSandbox === "workspace-write" ? "selected" : ""}>workspace-write</option>
                <option value="danger-full-access" ${selectedSandbox === "danger-full-access" ? "selected" : ""}>danger-full-access</option>
              </select>
            </label>
          </div>
        </div>
      `;
    })
    .join("");

  rolesEl.querySelectorAll<HTMLElement>("[data-role-setting]").forEach((row) => {
    const role = row.dataset.roleSetting as SessionRole;
    const modelSel = row.querySelector<HTMLSelectElement>(`[data-role-model="${role}"]`)!;
    const effortSel = row.querySelector<HTMLSelectElement>(`[data-role-effort="${role}"]`)!;
    const sandboxSel = row.querySelector<HTMLSelectElement>(`[data-role-sandbox="${role}"]`)!;

    const saveRole = async () => {
      const res = await callTool("configure_model_defaults", {
        role,
        role_model: modelSel.value || null,
        role_effort: effortSel.value || null,
        role_sandbox: sandboxSel.value || null,
      });
      if (res) {
        showToast(tr("toastRoleDefaultsSaved", { role: roleLabel(role) }));
        await refreshDashboard(false);
      }
    };

    modelSel.addEventListener("change", () => void saveRole());
    effortSel.addEventListener("change", () => void saveRole());
    sandboxSel.addEventListener("change", () => void saveRole());
  });
}

function switchTab(nextTab: ActiveTab): void {
  activeTab = nextTab;
  document.querySelectorAll<HTMLButtonElement>(".tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === nextTab);
  });
  if (nextTab === "dev" || nextTab === "review" || nextTab === "test") {
    ($("compose-role") as HTMLSelectElement).value = nextTab;
    syncComposerSelectors();
  }
  renderAll(false);
}

function renderAll(isSilentPoll = false): void {
  renderTopbar();
  syncComposerSelectors();

  const isSessionsView =
    activeTab === "all" || activeTab === "dev" || activeTab === "review" || activeTab === "test";
  $("main-workspace").classList.toggle("hidden", !isSessionsView);
  $("workflows-view").classList.toggle("hidden", activeTab !== "workflows");
  $("agy-view").classList.toggle("hidden", activeTab !== "agy");
  $("inbox-view").classList.toggle("hidden", activeTab !== "inbox");
  $("settings-view").classList.toggle("hidden", activeTab !== "settings");

  if (activeTab === "workflows") {
    syncPeerTargetsDatalist();
    renderWorkflows(isSilentPoll);
  } else if (activeTab === "inbox") {
    renderInbox(isSilentPoll);
  } else if (activeTab === "agy") {
    renderAgyConversations(isSilentPoll);
  } else if (activeTab === "settings") {
    // Avoid closing an open dropdown in Settings during background silent polling.
    if (!isSilentPoll) {
      renderSettings();
    }
  } else {
    renderRoleStrip();
    renderSessionList();
    renderDetail();
  }
}

async function handleSend(): Promise<void> {
  const inputEl = $("compose-input") as HTMLTextAreaElement;
  const roleEl = $("compose-role") as HTMLSelectElement;
  const modeEl = $("compose-mode") as HTMLSelectElement;
  const targetIdEl = $("compose-target-id") as HTMLInputElement;
  const modelEl = $("compose-model") as HTMLSelectElement;
  const effortEl = $("compose-effort") as HTMLSelectElement;

  const message = inputEl.value.trim();
  const targetRef = targetIdEl.value.trim();
  const mode = modeEl.value;
  const role = roleEl.value as SessionRole;
  const chosenModel = modelEl.value || undefined;
  const chosenEffort = effortEl.value || undefined;

  if (!message && mode !== "handoff" && mode !== "review") return;

  const sendBtn = $("btn-send") as HTMLButtonElement;
  sendBtn.disabled = true;
  try {
    const useHandoff =
      mode === "handoff" ||
      (mode === "review" && Boolean(targetRef)) ||
      targetRef.toLowerCase().startsWith("agy:");

    if (useHandoff) {
      const sourceSession = targetRef || selectedSessionId;
      if (!sourceSession) {
        showToast(tr("toastNeedSourceId"), true);
        return;
      }
      const action = mode === "review" ? "review" : mode === "resume" ? "resume" : "handoff";
      const res = await callTool<{
        targetSessionId?: string;
        model?: string;
        effort?: string;
        action?: string;
      }>("handoff_session", {
        source_session: sourceSession,
        action,
        target_role: action === "review" ? "review" : role,
        create_new: action !== "resume",
        instructions: message || undefined,
        model: chosenModel,
        effort: chosenEffort,
        wait_seconds: 0,
      });
      if (res?.targetSessionId) {
        inputEl.value = "";
        targetIdEl.value = "";
        selectedSessionId = res.targetSessionId;
        showToast(
          tr("toastHandoffDispatched", {
            action: res.action ?? action,
            id: res.targetSessionId.slice(0, 8),
            model: res.model ?? "-",
            effort: res.effort ?? "-",
          }),
        );
        await refreshDashboard();
      }
      return;
    }

    const payload: Record<string, unknown> = {
      message,
      role,
      mode,
      wait_seconds: 0,
    };
    if (chosenModel) payload.model = chosenModel;
    if (chosenEffort) payload.effort = chosenEffort;

    if (targetRef) {
      payload.session_id = targetRef;
    } else if (mode !== "start" && selectedSessionId) {
      const selected = dashboard?.sessions.find((s) => s.sessionId === selectedSessionId);
      if (selected && (mode === "resume" || !selected.role || selected.role === role)) {
        payload.session_id = selectedSessionId;
      }
    }

    const res = await callTool<{
      sessionId?: string;
      action?: string;
      model?: string;
      effort?: string;
    }>("send_message", payload);
    if (res?.sessionId) {
      inputEl.value = "";
      selectedSessionId = res.sessionId;
      showToast(
        tr("toastSentDispatched", {
          action: res.action ?? "ok",
          model: res.model ?? "-",
          effort: res.effort ?? "-",
          id: res.sessionId.slice(0, 8),
        }),
      );
      await refreshDashboard();
    }
  } finally {
    sendBtn.disabled = false;
  }
}

function setupUiEvents(): void {
  document.querySelectorAll<HTMLButtonElement>(".tab").forEach((tabBtn) => {
    tabBtn.addEventListener("click", () => {
      switchTab((tabBtn.dataset.tab as ActiveTab) ?? "all");
    });
  });

  $("select-locale").addEventListener("change", (ev) => {
    const next = (ev.target as HTMLSelectElement).value as UiLocale;
    void setLocale(next, true);
  });

  $("btn-refresh").addEventListener("click", () => {
    void refreshDashboard(false);
  });

  $("toggle-archived").addEventListener("change", (ev) => {
    includeArchived = (ev.target as HTMLInputElement).checked;
    void refreshDashboard(false);
  });

  $("toggle-autopoll").addEventListener("change", (ev) => {
    autoPoll = (ev.target as HTMLInputElement).checked;
  });

  $("session-search").addEventListener("input", (ev) => {
    sessionSearchQuery = (ev.target as HTMLInputElement).value;
    $("btn-clear-session-search").classList.toggle("hidden", sessionSearchQuery.length === 0);
    renderSessionList();
  });

  $("btn-clear-session-search").addEventListener("click", () => {
    sessionSearchQuery = "";
    ($("session-search") as HTMLInputElement).value = "";
    $("btn-clear-session-search").classList.add("hidden");
    renderSessionList();
  });

  $("agy-search").addEventListener("input", (ev) => {
    agySearchQuery = (ev.target as HTMLInputElement).value;
    renderAgyConversations();
  });

  $("btn-clear-agy-search").addEventListener("click", () => {
    agySearchQuery = "";
    ($("agy-search") as HTMLInputElement).value = "";
    renderAgyConversations();
  });

  $("compose-role").addEventListener("change", () => {
    syncComposerSelectors();
  });

  $("compose-mode").addEventListener("change", () => {
    syncComposerSelectors();
  });

  $("compose-target-id").addEventListener("input", () => {
    syncComposerSelectors();
  });

  $("btn-clear-target-id").addEventListener("click", () => {
    ($("compose-target-id") as HTMLInputElement).value = "";
    syncComposerSelectors();
  });

  $("compose-model").addEventListener("change", () => {
    syncComposerEffortOptions();
  });

  $("btn-send").addEventListener("click", () => {
    void handleSend();
  });

  $("compose-input").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      void handleSend();
    }
  });

  $("btn-interrupt").addEventListener("click", async () => {
    if (!selectedSessionId) return;
    await callTool("interrupt_session", { session_id: selectedSessionId });
    showToast(tr("toastInterrupted"));
    await refreshDashboard(false);
  });

  $("btn-wf-create").addEventListener("click", async () => {
    const titleEl = $("wf-create-title") as HTMLInputElement;
    const goalEl = $("wf-create-goal") as HTMLTextAreaElement;
    const cwdEl = $("wf-create-cwd") as HTMLInputElement;
    const tplEl = $("wf-create-template") as HTMLSelectElement;
    const title = titleEl.value.trim();
    const goal = goalEl.value.trim();
    if (!title || !goal) return;
    const res = await callTool<{ workflow?: WorkflowRun }>("create_workflow", {
      title,
      goal,
      template: tplEl.value || "feature_dev",
      cwd: cwdEl.value.trim() || undefined,
    });
    if (res?.workflow) {
      titleEl.value = "";
      goalEl.value = "";
      selectedWorkflowId = res.workflow.workflowId;
      showToast(tr("wfCreatedToast", { id: res.workflow.workflowId, title: res.workflow.title }));
      await refreshDashboard(false);
    }
  });

  const handlePeerSend = async () => {
    const toEl = $("peer-compose-to") as HTMLInputElement;
    const kindEl = $("peer-compose-kind") as HTMLSelectElement;
    const titleEl = $("peer-compose-title") as HTMLInputElement;
    const msgEl = $("peer-compose-msg") as HTMLInputElement;
    const to = toEl.value.trim();
    const message = msgEl.value.trim();
    if (!to || !message) return;
    const title = titleEl.value.trim() || message.slice(0, 48);
    const res = await callTool<{ message?: PeerMessage; targetPeer?: string; delivery?: string }>(
      "send_peer_message",
      {
        from_session: "ui",
        to,
        kind: kindEl.value || "message",
        title,
        message,
      },
    );
    if (res) {
      titleEl.value = "";
      msgEl.value = "";
      showToast(
        tr("peerSentToast", {
          seq: res.message?.seq ?? "-",
          target: res.targetPeer ?? to,
          delivery: res.delivery ?? "ok",
        }),
      );
      await refreshDashboard(false);
    }
  };

  $("btn-peer-send").addEventListener("click", () => {
    void handlePeerSend();
  });

  $("peer-compose-msg").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      void handlePeerSend();
    }
  });

  $("btn-inbox-mark-all").addEventListener("click", async () => {
    const maxSeq = (dashboard?.inbox ?? []).reduce((acc, m) => Math.max(acc, m.seq), 0);
    if (maxSeq <= 0) return;
    const res = await callTool("get_bridge_inbox", { ack_up_to_seq: maxSeq, limit: 1 });
    if (res) {
      showToast(tr("inboxMarkedAllRead"));
      await refreshDashboard(false);
    }
  });
}

function startPolling(): void {
  if (pollTimer !== null) window.clearInterval(pollTimer);
  pollTimer = window.setInterval(() => {
    if (!autoPoll || !dashboard) return;
    const shouldPoll =
      activeTab === "inbox" ||
      activeTab === "workflows" ||
      dashboard.pendingRequests.length > 0 ||
      dashboard.sessions.some((s) => s.turnStatus === "inProgress");
    if (shouldPoll) {
      void refreshDashboard(true);
    }
  }, 3500);
}

async function main(): Promise<void> {
  renderStaticChrome();
  setupUiEvents();

  // Register MCP App handlers BEFORE connect() so initial tool payloads are never missed.
  app.ontoolinput = () => {
    $("status-label").textContent = tr("statusLoading");
  };

  app.ontoolresult = (result) => {
    const sc = result.structuredContent as (DashboardSnapshot & { view?: string }) | undefined;
    if (sc && Array.isArray(sc.sessions) && sc.bridgeStatus) {
      dashboard = sc;
      applyDashboardLocaleIfNeeded(sc);
      if (!selectedSessionId && sc.sessions.length > 0) {
        selectedSessionId = sc.sessions[0].sessionId;
        void loadTranscript(selectedSessionId);
      }
      renderAll(false);
    } else {
      void refreshDashboard(false);
    }
  };

  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx.locale) {
      hostLocaleHint = ctx.locale;
      if (dashboard) applyDashboardLocaleIfNeeded(dashboard);
    }
  };

  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx?.locale) {
      hostLocaleHint = ctx.locale;
      if (!localeUserOverride && !dashboard?.uiLocale) {
        currentLocale = detectInitialLocale(undefined, ctx.locale);
        renderStaticChrome();
      }
    }

    const caps = app.getHostCapabilities();
    canMessageHost = Boolean(caps?.message);
    canUpdateModelContext = Boolean(caps?.updateModelContext);

    startPolling();
    if (!dashboard) {
      await refreshDashboard(false);
    }
  } catch (err) {
    showToast(
      tr("toastHandshakeFailed", { error: err instanceof Error ? err.message : String(err) }),
      true,
    );
  }
}

void main();
