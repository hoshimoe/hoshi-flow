import type {
  ApprovalPolicy,
  ApprovalsReviewer,
  ReasoningEffort,
  RoleDefaultOverride,
  RolePreset,
  RoleResolvedConfig,
  SandboxMode,
  SessionRole,
} from "./types.js";

const COMMON_BRIDGE_GUIDANCE = [
  "You are collaborating with the Antigravity (AGY / Gemini) Orchestrator through the Codex Bridge.",
  "Use `notify_orchestrator` to report key milestones, findings, blockers, or handoff summaries.",
  "Use `ask_orchestrator` whenever an architectural, product, scope, or security decision requires Gemini or user confirmation.",
  "Use `get_session_context`, `list_bridge_sessions`, `list_agy_conversations`, and `handoff_session` when coordinating or handing off by session ID.",
].join(" ");

export const ROLE_PRESETS: Record<SessionRole, RolePreset> = {
  dev: {
    role: "dev",
    label: "開發會話",
    shortLabel: "開發",
    description: "核心實作、問題修復、重構與程式碼變更（預設 workspace-write + gpt-6.2-sol + high）。",
    model: "gpt-6.2-sol",
    defaultEffort: "high",
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
    developerInstructions: [
      "Role: Development Session (開發會話).",
      "Focus on clean, minimal, well-tested implementation, bug fixes, and refactoring.",
      "Keep diffs focused on the assigned task and summarize modified files and verification results clearly.",
      COMMON_BRIDGE_GUIDANCE,
    ].join(" "),
  },
  review: {
    role: "review",
    label: "審查會話",
    shortLabel: "審查",
    description: "獨立程式碼審查、正確性、邊界條件與安全稽核（預設 read-only + gpt-6.2-astra + xhigh）。",
    model: "gpt-6.2-astra",
    defaultEffort: "xhigh",
    sandbox: "read-only",
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
    developerInstructions: [
      "Role: Review Session (審查會話).",
      "Focus on strict, independent code review: correctness, regressions, race conditions, security boundaries, contract fidelity, and missing tests.",
      "Do not modify workspace files unless explicitly instructed and granted write permissions.",
      "Report structured findings prioritized by severity with exact file paths and line references.",
      COMMON_BRIDGE_GUIDANCE,
    ].join(" "),
  },
  test: {
    role: "test",
    label: "測試會話",
    shortLabel: "測試",
    description: "撰寫與執行單元、整合與 E2E 測試、重現缺陷與收集驗證收據（預設 workspace-write + gpt-6.2-sol + high）。",
    model: "gpt-6.2-sol",
    defaultEffort: "high",
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
    developerInstructions: [
      "Role: Test Session (測試會話).",
      "Focus on designing and running unit, integration, and end-to-end tests, reproducing failures reliably, and reporting exact commands and pass/fail evidence.",
      "Never mask skipped or failing checks as passing.",
      COMMON_BRIDGE_GUIDANCE,
    ].join(" "),
  },
};

const MODEL_ALIASES: Record<string, string> = {
  "6astra": "gpt-6-astra",
  "gpt6astra": "gpt-6-astra",
  "gpt-6astra": "gpt-6-astra",
  "6-astra": "gpt-6-astra",
  "6.2astra": "gpt-6.2-astra",
  "gpt6.2astra": "gpt-6.2-astra",
  "6.2-astra": "gpt-6.2-astra",
  "6.2sol": "gpt-6.2-sol",
  "gpt6.2sol": "gpt-6.2-sol",
  "6.2-sol": "gpt-6.2-sol",
  "6.1sol": "gpt-6.1-sol",
  "gpt6.1sol": "gpt-6.1-sol",
  "6.1-sol": "gpt-6.1-sol",
  "6sol": "gpt-6-sol",
  "gpt6sol": "gpt-6-sol",
  "6-sol": "gpt-6-sol",
  "6.1terra": "gpt-6.1-terra",
  "6.1-terra": "gpt-6.1-terra",
  "6luna": "gpt-6-luna",
  "6-luna": "gpt-6-luna",
};

export function normalizeModelAlias(input?: string | null): string | undefined {
  if (!input) return undefined;
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  const key = trimmed.toLowerCase().replace(/\s+/g, "");
  return MODEL_ALIASES[key] ?? trimmed;
}

export interface RoleOverrideOptions {
  model?: string;
  effort?: ReasoningEffort;
  sandbox?: SandboxMode;
  approvalPolicy?: ApprovalPolicy;
  approvalsReviewer?: ApprovalsReviewer;
  developerInstructions?: string;
}

export interface PersistedDefaultsSnapshot {
  modelDefaultEfforts?: Record<string, ReasoningEffort>;
  roleDefaults?: Partial<Record<SessionRole, RoleDefaultOverride>>;
}

export function isSessionRole(value: unknown): value is SessionRole {
  return value === "dev" || value === "review" || value === "test";
}

export function getRoleLabel(role?: SessionRole): string | undefined {
  return role ? ROLE_PRESETS[role].label : undefined;
}

export function defaultSessionTitle(role?: SessionRole, customName?: string): string | undefined {
  const trimmed = customName?.trim();
  if (trimmed) {
    if (role) {
      const prefix = `[${ROLE_PRESETS[role].label}]`;
      return trimmed.startsWith(prefix) ? trimmed : `${prefix} ${trimmed}`;
    }
    return trimmed;
  }
  if (!role) return undefined;
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  return `[${ROLE_PRESETS[role].label}] ${stamp}`;
}

export function resolveRoleConfig(
  role?: SessionRole,
  overrides: RoleOverrideOptions = {},
  persisted: PersistedDefaultsSnapshot = {},
): RoleResolvedConfig {
  const base = role ? ROLE_PRESETS[role] : ROLE_PRESETS.dev;
  const roleDefault = role ? persisted.roleDefaults?.[role] : undefined;

  const model =
    normalizeModelAlias(overrides.model) ??
    normalizeModelAlias(roleDefault?.model) ??
    base.model;

  // Effort precedence: explicit per-call -> per-model default -> per-role default -> built-in preset.
  const modelDefaultEffort = persisted.modelDefaultEfforts?.[model];
  const effort: ReasoningEffort =
    overrides.effort ??
    modelDefaultEffort ??
    roleDefault?.effort ??
    base.defaultEffort;

  const sandbox = overrides.sandbox ?? roleDefault?.sandbox ?? base.sandbox;

  const developerInstructions = overrides.developerInstructions
    ? `${base.developerInstructions}\n\n${overrides.developerInstructions}`
    : base.developerInstructions;

  return {
    role,
    model,
    effort,
    sandbox,
    approvalPolicy: overrides.approvalPolicy ?? base.approvalPolicy,
    approvalsReviewer: overrides.approvalsReviewer ?? base.approvalsReviewer,
    developerInstructions,
  };
}
