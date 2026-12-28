import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ClaudeBinaryInvocation {
  command: string;
  prefixArgs: string[];
  source: "env" | "path" | "claude_desktop_bundled" | "local_fallback";
}

function parseSemverSegments(name: string): number[] {
  const match = name.match(/^v?([0-9]+(?:\.[0-9]+)*)/i);
  if (!match) return [0];
  return match[1].split(".").map((seg) => Number.parseInt(seg, 10) || 0);
}

function compareSemverDesc(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function isRegularFile(p: string): boolean {
  try {
    return fs.existsSync(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function findOnPath(env: NodeJS.ProcessEnv): string | null {
  const pathValue = env.PATH || env.Path || "";
  const delimiter = process.platform === "win32" ? ";" : ":";
  const names = process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude"] : ["claude"];
  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isRegularFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export function resolveClaudeDesktopAppDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.CLAUDE_DESKTOP_CONFIG_DIR?.trim();
  if (explicit) return explicit;
  const home = env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir();
  if (process.platform === "win32") {
    const appData = env.APPDATA?.trim() || path.join(home, "AppData", "Roaming");
    return path.join(appData, "Claude");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Claude");
  }
  return path.join(home, ".config", "Claude");
}

const pathVersionCache = new Map<string, number[] | null>();

function parseSemverFromVersionText(text: string): number[] | null {
  const match = text.match(/v?([0-9]+(?:\.[0-9]+)+)/i);
  if (!match) return null;
  return match[1].split(".").map((seg) => Number.parseInt(seg, 10) || 0);
}

function runVersionCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeout: number,
): string {
  const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
  const execCmd = isWinBatch ? process.env.ComSpec || "cmd.exe" : command;
  const execArgs = isWinBatch ? ["/d", "/s", "/c", command, ...args] : args;
  return execFileSync(execCmd, execArgs, {
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout,
    windowsHide: true,
  }).trim();
}

function readExecutableSemverCached(
  exePath: string,
  env: NodeJS.ProcessEnv,
): number[] | null {
  let cacheKey = exePath;
  try {
    const stat = fs.statSync(exePath);
    cacheKey = `${exePath}|${stat.size}|${Math.floor(stat.mtimeMs)}`;
  } catch {
    return null;
  }
  if (pathVersionCache.has(cacheKey)) {
    return pathVersionCache.get(cacheKey) ?? null;
  }
  try {
    const out = runVersionCommand(exePath, ["--version"], env, 3000);
    const parsed = parseSemverFromVersionText(out);
    pathVersionCache.set(cacheKey, parsed);
    return parsed;
  } catch {
    pathVersionCache.set(cacheKey, null);
    return null;
  }
}

function findBundledClaudeCandidate(
  claudeCodeRoot: string,
): { exePath: string; version: number[] } | null {
  if (!fs.existsSync(claudeCodeRoot)) return null;
  let versionEntries: fs.Dirent[];
  try {
    versionEntries = fs.readdirSync(claudeCodeRoot, { withFileTypes: true });
  } catch {
    return null;
  }

  const exeNames = process.platform === "win32" ? ["claude.exe", "claude"] : ["claude"];
  const candidates: Array<{ version: number[]; exePath: string; mtimeMs: number }> = [];

  for (const verEntry of versionEntries) {
    if (!verEntry.isDirectory()) continue;
    const verDir = path.join(claudeCodeRoot, verEntry.name);
    const version = parseSemverSegments(verEntry.name);

    // Layout 1: <claude-code>/<version>/claude(.exe)
    for (const exeName of exeNames) {
      const direct = path.join(verDir, exeName);
      if (isRegularFile(direct)) {
        candidates.push({ version, exePath: direct, mtimeMs: fs.statSync(direct).mtimeMs });
      }
    }

    // Layout 2: <claude-code>/<version>/<hash>/claude(.exe) (Claude Desktop Windows/macOS layout)
    let subEntries: fs.Dirent[] = [];
    try {
      subEntries = fs.readdirSync(verDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sub of subEntries) {
      if (!sub.isDirectory()) continue;
      for (const exeName of exeNames) {
        const nested = path.join(verDir, sub.name, exeName);
        if (isRegularFile(nested)) {
          candidates.push({ version, exePath: nested, mtimeMs: fs.statSync(nested).mtimeMs });
        }
      }
    }
  }

  candidates.sort((a, b) => {
    const cmp = compareSemverDesc(a.version, b.version);
    return cmp !== 0 ? cmp : b.mtimeMs - a.mtimeMs;
  });

  return candidates.length > 0
    ? { exePath: candidates[0].exePath, version: candidates[0].version }
    : null;
}

export function resolveClaudeBinary(
  env: NodeJS.ProcessEnv = process.env,
): ClaudeBinaryInvocation | null {
  // 1. Explicit override (also supports .mjs/.js mock scripts for deterministic tests).
  const override = env.HOSHI_FLOW_CLAUDE_BIN?.trim() || env.CLAUDE_CLI_PATH?.trim();
  if (override && isRegularFile(override)) {
    if (/\.(mjs|cjs|js)$/i.test(override)) {
      return { command: process.execPath, prefixArgs: [override], source: "env" };
    }
    return { command: override, prefixArgs: [], source: "env" };
  }

  // Allow explicit disable in isolated unit tests that want to test missing-binary fallback.
  if (env.HOSHI_FLOW_DISABLE_CLAUDE_WAKE === "1" || env.HOSHI_FLOW_DISABLE_CLAUDE_WAKE === "true") {
    return null;
  }

  // 2 & 3. Compare Claude Code CLI on PATH vs Claude Desktop's bundled Claude Code binary
  // and select the newer semver when both exist (avoiding resuming a newer Desktop session with an older PATH CLI).
  const onPath = findOnPath(env);
  const desktopAppDir = resolveClaudeDesktopAppDataDir(env);
  const bundled = findBundledClaudeCandidate(path.join(desktopAppDir, "claude-code"));

  if (onPath && bundled) {
    const pathVersion = readExecutableSemverCached(onPath, env);
    if (pathVersion && compareSemverDesc(bundled.version, pathVersion) < 0) {
      return { command: bundled.exePath, prefixArgs: [], source: "claude_desktop_bundled" };
    }
    return { command: onPath, prefixArgs: [], source: "path" };
  }
  if (onPath) {
    return { command: onPath, prefixArgs: [], source: "path" };
  }
  if (bundled) {
    return { command: bundled.exePath, prefixArgs: [], source: "claude_desktop_bundled" };
  }

  // 4. Common user-local fallback paths.
  const home = env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir();
  const exeName = process.platform === "win32" ? "claude.exe" : "claude";
  const localCandidates = [
    path.join(home, ".local", "bin", exeName),
    path.join(home, ".claude", "local", exeName),
  ];
  for (const candidate of localCandidates) {
    if (isRegularFile(candidate)) {
      return { command: candidate, prefixArgs: [], source: "local_fallback" };
    }
  }

  return null;
}

export function readClaudeVersion(
  invocation: ClaudeBinaryInvocation,
  env: NodeJS.ProcessEnv = process.env,
): string {
  try {
    const out = runVersionCommand(invocation.command, [...invocation.prefixArgs, "--version"], env, 5000);
    return out.split(/\r?\n/)[0]?.trim() || "unknown";
  } catch {
    return "unknown";
  }
}

export function resolveClaudeMcpScriptPath(
  env: NodeJS.ProcessEnv = process.env,
  sharedDataDir?: string,
): string | null {
  const fromEnv = env.HOSHI_FLOW_CLAUDE_MCP_SCRIPT?.trim();
  if (fromEnv && isRegularFile(fromEnv)) return fromEnv;

  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const dataDir =
    sharedDataDir ||
    env.HOSHI_FLOW_DATA_DIR?.trim() ||
    env.CODEX_BRIDGE_DATA_DIR?.trim() ||
    path.join(os.homedir(), ".hoshi-flow");

  const candidates = [
    path.resolve(thisDir, "hoshi-flow-claude-mcp.mjs"),
    path.resolve(thisDir, "..", "hoshi-flow-claude-mcp.mjs"),
    path.resolve(thisDir, "..", "..", "dist", "hoshi-flow-claude-mcp.mjs"),
    path.join(dataDir, "claude-desktop", "hoshi-flow-claude-mcp.mjs"),
  ];
  for (const candidate of candidates) {
    if (isRegularFile(candidate)) return candidate;
  }
  return null;
}
