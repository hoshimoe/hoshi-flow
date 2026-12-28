import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_EXTERNAL_ACTIVE_WINDOW_MS = 120_000;
const ROLLOUT_TAIL_BYTES = 128 * 1024;
const MAX_DATE_DIRS_SCAN = 14;

export type CodexRolloutTerminal = "completed" | "aborted" | "open" | "unknown";

export interface ExternalCodexTurnState {
  found: boolean;
  rolloutPath: string | null;
  turnId: string | null;
  terminal: CodexRolloutTerminal;
  lastActivityMs: number;
  hasLockFile: boolean;
  externallyInProgress: boolean;
}

export function isCodexWriterLockError(message: string): boolean {
  return /(?:already has an active writer|writer lock|thread is locked|active writer)/i.test(message);
}

export function resolveCodexHomeDir(
  explicitCodexHome?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = explicitCodexHome?.trim();
  if (explicit) return explicit;
  const fromEnv = env.CODEX_HOME?.trim();
  if (fromEnv) return fromEnv;
  const home = env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir();
  return path.join(home, ".codex");
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findMatchingRolloutInDir(dirPath: string, suffix: string): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const lowerSuffix = suffix.toLowerCase();
  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith(lowerSuffix)) {
      return path.join(dirPath, entry.name);
    }
  }
  return null;
}

function collectRecentSessionDayDirs(sessionsRoot: string, maxDirs: number): string[] {
  const dirs: string[] = [];
  let years: fs.Dirent[];
  try {
    years = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return dirs;
  }
  const yearDirs = years
    .filter((d) => d.isDirectory() && /^\d{4}$/.test(d.name))
    .sort((a, b) => b.name.localeCompare(a.name));

  for (const y of yearDirs) {
    const yPath = path.join(sessionsRoot, y.name);
    let months: fs.Dirent[];
    try {
      months = fs.readdirSync(yPath, { withFileTypes: true });
    } catch {
      continue;
    }
    const monthDirs = months
      .filter((d) => d.isDirectory() && /^\d{2}$/.test(d.name))
      .sort((a, b) => b.name.localeCompare(a.name));

    for (const m of monthDirs) {
      const mPath = path.join(yPath, m.name);
      let days: fs.Dirent[];
      try {
        days = fs.readdirSync(mPath, { withFileTypes: true });
      } catch {
        continue;
      }
      const dayDirs = days
        .filter((d) => d.isDirectory() && /^\d{2}$/.test(d.name))
        .sort((a, b) => b.name.localeCompare(a.name));

      for (const d of dayDirs) {
        dirs.push(path.join(mPath, d.name));
        if (dirs.length >= maxDirs) return dirs;
      }
    }
  }
  return dirs;
}

export function findCodexRolloutFile(
  threadId: string,
  opts: {
    rolloutPath?: string | null;
    codexHome?: string | null;
    env?: NodeJS.ProcessEnv;
  } = {},
): string | null {
  if (opts.rolloutPath && isRegularFile(opts.rolloutPath)) {
    return opts.rolloutPath;
  }
  const cleaned = threadId.trim().replace(/^codex:/i, "").trim();
  if (!cleaned) return null;

  const codexHome = resolveCodexHomeDir(opts.codexHome, opts.env);
  const sessionsRoot = path.join(codexHome, "sessions");
  if (!fs.existsSync(sessionsRoot)) return null;

  const suffix = `${cleaned}.jsonl`;

  // 1. Fast check directly in sessions/ (supports flat test fixtures).
  const flatMatch = findMatchingRolloutInDir(sessionsRoot, suffix);
  if (flatMatch) return flatMatch;

  // 2. Scan most recent YYYY/MM/DD directories (newest first).
  const dayDirs = collectRecentSessionDayDirs(sessionsRoot, MAX_DATE_DIRS_SCAN);
  for (const dir of dayDirs) {
    const match = findMatchingRolloutInDir(dir, suffix);
    if (match) return match;
  }

  return null;
}

function readFileTailUtf8(filePath: string, maxBytes: number): { text: string; mtimeMs: number } | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    if (stat.size <= maxBytes) {
      return { text: fs.readFileSync(filePath, "utf8"), mtimeMs: stat.mtimeMs };
    }
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
      return { text: buf.subarray(0, bytesRead).toString("utf8"), mtimeMs: stat.mtimeMs };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function inspectCodexExternalTurn(opts: {
  threadId: string;
  rolloutPath?: string | null;
  codexHome?: string | null;
  turnId?: string | null;
  activeWindowMs?: number;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}): ExternalCodexTurnState {
  const env = opts.env ?? process.env;
  const codexHome = resolveCodexHomeDir(opts.codexHome, env);
  const cleanedId = opts.threadId.trim().replace(/^codex:/i, "").trim();
  const lockPath = path.join(codexHome, "thread-writer-locks", `${cleanedId}.lock`);
  const hasLockFile = isRegularFile(lockPath);

  const envWindow = Number.parseInt(env.HOSHI_FLOW_CODEX_EXTERNAL_ACTIVE_MS || "", 10);
  const activeWindowMs =
    typeof opts.activeWindowMs === "number" && opts.activeWindowMs > 0
      ? opts.activeWindowMs
      : Number.isFinite(envWindow) && envWindow > 0
        ? envWindow
        : DEFAULT_EXTERNAL_ACTIVE_WINDOW_MS;

  const nowMs = opts.nowMs ?? Date.now();
  const rolloutPath = findCodexRolloutFile(cleanedId, {
    rolloutPath: opts.rolloutPath,
    codexHome,
    env,
  });

  if (!rolloutPath) {
    return {
      found: false,
      rolloutPath: null,
      turnId: opts.turnId ?? null,
      terminal: "unknown",
      lastActivityMs: 0,
      hasLockFile,
      externallyInProgress: false,
    };
  }

  const tail = readFileTailUtf8(rolloutPath, ROLLOUT_TAIL_BYTES);
  if (!tail) {
    return {
      found: false,
      rolloutPath,
      turnId: opts.turnId ?? null,
      terminal: "unknown",
      lastActivityMs: 0,
      hasLockFile,
      externallyInProgress: false,
    };
  }

  let latestSeenTurnId: string | null = null;
  let lastEventMs = 0;
  let sawTargetTurnActivity = false;
  let terminalForTarget: CodexRolloutTerminal = "unknown";
  let terminalForLatest: CodexRolloutTerminal = "unknown";
  const targetTurnId = opts.turnId?.trim() || null;

  const lines = tail.text.split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    let obj: {
      timestamp?: string;
      type?: string;
      payload?: Record<string, unknown>;
    };
    try {
      obj = JSON.parse(line) as typeof obj;
    } catch {
      continue;
    }

    const tsMs = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) : NaN;
    if (Number.isFinite(tsMs) && tsMs > lastEventMs) {
      lastEventMs = tsMs;
    }

    const payload = obj.payload;
    const payloadType = typeof payload?.type === "string" ? payload.type : "";
    const lineTurnId =
      (typeof payload?.turn_id === "string" && payload.turn_id.trim()) ||
      (typeof payload?.root_turn_id === "string" && payload.root_turn_id.trim()) ||
      null;

    if (lineTurnId) {
      if (latestSeenTurnId !== lineTurnId) {
        latestSeenTurnId = lineTurnId;
        terminalForLatest = "open";
      }
      if (targetTurnId && lineTurnId === targetTurnId) {
        sawTargetTurnActivity = true;
        if (terminalForTarget === "unknown") {
          terminalForTarget = "open";
        }
      }
    }

    if (obj.type === "event_msg" && payloadType === "task_complete") {
      if (!targetTurnId || !lineTurnId || lineTurnId === targetTurnId) {
        terminalForTarget = "completed";
      }
      if (!lineTurnId || lineTurnId === latestSeenTurnId) {
        terminalForLatest = "completed";
      }
    } else if (obj.type === "event_msg" && payloadType === "turn_aborted") {
      if (!targetTurnId || !lineTurnId || lineTurnId === targetTurnId) {
        terminalForTarget = "aborted";
      }
      if (!lineTurnId || lineTurnId === latestSeenTurnId) {
        terminalForLatest = "aborted";
      }
    } else if (
      obj.type === "event_msg" &&
      (payloadType === "task_started" || payloadType === "item_completed" || payloadType === "token_count")
    ) {
      if (targetTurnId && (!lineTurnId || lineTurnId === targetTurnId)) {
        if (terminalForTarget !== "completed" && terminalForTarget !== "aborted") {
          terminalForTarget = "open";
          sawTargetTurnActivity = true;
        }
      } else if (!targetTurnId && terminalForLatest === "unknown") {
        terminalForLatest = "open";
      }
    }
  }

  const effectiveTurnId = targetTurnId ?? latestSeenTurnId;
  const terminal: CodexRolloutTerminal = targetTurnId
    ? sawTargetTurnActivity || terminalForTarget !== "unknown"
      ? terminalForTarget
      : "unknown"
    : terminalForLatest;

  const lastActivityMs = Math.max(lastEventMs, tail.mtimeMs);
  const ageMs = nowMs - lastActivityMs;
  const isFresh = lastActivityMs > 0 && ageMs >= -60_000 && ageMs <= activeWindowMs;
  const externallyInProgress = terminal === "open" && isFresh;

  return {
    found: true,
    rolloutPath,
    turnId: effectiveTurnId,
    terminal,
    lastActivityMs,
    hasLockFile,
    externallyInProgress,
  };
}
