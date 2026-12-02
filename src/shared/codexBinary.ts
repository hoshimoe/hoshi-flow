import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export interface ResolvedCodexBinary {
  path: string;
  source: "env" | "path" | "windowsapps" | "codex_home_fallback";
}

function parseVersionSegments(folderName: string): number[] {
  // Expected format: OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0
  const match = folderName.match(/^OpenAI\.Codex_([0-9]+(?:\.[0-9]+)*)_/i);
  if (!match) return [0];
  return match[1].split(".").map((segment) => Number.parseInt(segment, 10) || 0);
}

function compareVersionDesc(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function findOnPath(env: NodeJS.ProcessEnv): string | null {
  const pathValue = env.PATH || env.Path || "";
  const delimiter = process.platform === "win32" ? ";" : ":";
  const names = process.platform === "win32" ? ["codex.exe", "codex"] : ["codex"];
  for (const dir of pathValue.split(delimiter)) {
    const trimmed = dir.trim().replace(/^"|"$/g, "");
    if (!trimmed) continue;
    for (const name of names) {
      const candidate = path.join(trimmed, name);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Ignore unreadable PATH directories.
      }
    }
  }
  return null;
}

function findInWindowsApps(): string | null {
  if (process.platform !== "win32") return null;

  // Query AppX package metadata directly because WindowsApps denies directory listing (EPERM).
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object { [version]$_.Version } -Descending | Select-Object -First 1 -ExpandProperty InstallLocation",
      ],
      { encoding: "utf8", timeout: 8000, windowsHide: true },
    ).trim();
    if (out) {
      const candidate = path.join(out, "app", "resources", "codex.exe");
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  } catch {
    // Fall through to directory scan (if elevated) or fallback binary.
  }

  const windowsAppsDir = path.join(
    process.env.ProgramFiles || "C:\\Program Files",
    "WindowsApps",
  );
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(windowsAppsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates = entries
    .filter((entry) => entry.isDirectory() && /^OpenAI\.Codex_/i.test(entry.name))
    .map((entry) => ({
      folder: entry.name,
      version: parseVersionSegments(entry.name),
      exePath: path.join(windowsAppsDir, entry.name, "app", "resources", "codex.exe"),
    }))
    .filter((item) => {
      try {
        return fs.existsSync(item.exePath) && fs.statSync(item.exePath).isFile();
      } catch {
        return false;
      }
    })
    .sort((a, b) => compareVersionDesc(a.version, b.version));

  return candidates.length > 0 ? candidates[0].exePath : null;
}

export function resolveCodexBinary(env: NodeJS.ProcessEnv = process.env): ResolvedCodexBinary {
  // 1. Explicit environment override
  const envPath = env.CODEX_CLI_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) {
    return { path: envPath, source: "env" };
  }

  // 2. Executable on PATH
  const onPath = findOnPath(env);
  if (onPath) {
    return { path: onPath, source: "path" };
  }

  // 3. Microsoft Store Codex Desktop package (highest installed version)
  const fromWindowsApps = findInWindowsApps();
  if (fromWindowsApps) {
    return { path: fromWindowsApps, source: "windowsapps" };
  }

  // 4. Codex local plugin app-server copy fallback
  const fallback = path.join(
    os.homedir(),
    ".codex",
    "plugins",
    ".plugin-appserver",
    process.platform === "win32" ? "codex.exe" : "codex",
  );
  if (fs.existsSync(fallback)) {
    return { path: fallback, source: "codex_home_fallback" };
  }

  throw new Error(
    "Unable to locate codex executable. Set CODEX_CLI_PATH or install Codex Desktop / Codex CLI.",
  );
}

export function readCodexVersion(binaryPath: string): string {
  try {
    const out = execFileSync(binaryPath, ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    }).trim();
    return out || "unknown";
  } catch {
    return "unknown";
  }
}
