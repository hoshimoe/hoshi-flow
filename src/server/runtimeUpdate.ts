import { EnvHttpProxyAgent } from "undici";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { version } from "../../package.json";

const repo = "hoshimoe/hoshi-flow";
const latest = "https://api.github.com/repos/" + repo + "/releases/latest";
const maxBytes = 8 * 1024 * 1024;

export function newer(candidate: string, current: string): boolean {
  const valid = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
  if (!valid.test(candidate) || !valid.test(current)) return false;
  const a = candidate.split(".").map(Number);
  const b = current.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

// Only update known files at an existing installation. Never run a downloaded
// installer, accept remote destination paths or rewrite client registrations.
export async function updateInstalled(
  home: string,
  request: typeof fetch = fetch,
  shared = path.join(home, ".hoshi-flow"),
  canCommit: () => boolean = () => true,
): Promise<string | null> {
  const root = path.join(home, ".gemini", "config", "plugins", "hoshi-flow");
  const manifest = path.join(root, "plugin.json");
  const config = path.join(root, "mcp_config.json");
  const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
  const plugin = read(manifest);
  if (plugin.name !== "hoshi-flow" || plugin.version !== version) return null;
  const meta = await request(latest, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!meta.ok) throw new Error("Release check HTTP " + meta.status);
  const release = await meta.json();
  const tag = String(release.tag_name);
  if (!tag.startsWith("v") || release.draft || release.prerelease || !newer(tag.slice(1), version)) return null;
  const next = tag.slice(1);
  const name = "hoshi-flow-" + tag + "-runtime.json.gz";
  const url = "https://github.com/" + repo + "/releases/download/" + tag + "/" + name;
  const asset = release.assets.find((a: { name: string }) => a.name === name);
  if (!asset || asset.browser_download_url !== url || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)
    || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > maxBytes) {
    throw new Error("Missing or invalid runtime release asset");
  }
  const res = await request(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok || !res.body) throw new Error("Runtime download failed");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > asset.size) { await reader.cancel(); throw new Error("Runtime too large"); }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks);
  if (size !== asset.size || "sha256:" + createHash("sha256").update(bytes).digest("hex") !== asset.digest) {
    throw new Error("Runtime integrity mismatch");
  }
  const payload = JSON.parse(gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 }).toString("utf8"));
  if (payload.version !== next || !payload.files) throw new Error("Invalid runtime version");
  const changes = new Map<string, string>();
  const bundle = (dir: string, names: string[]) => {
    for (const key of names) {
      const content = payload.files[key];
      if (typeof content !== "string" || !content.trim()) throw new Error("Incomplete runtime");
      changes.set(path.join(dir, key), content);
    }
  };
  bundle(path.join(root, "dist"), [
    "hoshi-flow-server.mjs", "hoshi-flow-hook.mjs", "hoshi-flow-sidecar.mjs", "ui/app.html",
  ]);
  const codex = path.join(home, ".codex", "marketplaces", "hoshimoe-local", "plugins", "hoshi-flow");
  const codexManifest = path.join(codex, ".codex-plugin", "plugin.json");
  if (fs.existsSync(codexManifest)) {
    const info = read(codexManifest);
    if (info.name === "hoshi-flow" && newer(next, info.version)) {
      bundle(path.join(codex, "dist"), ["hoshi-flow-codex-mcp.mjs"]);
      changes.set(codexManifest, JSON.stringify({ ...info, version: next }, null, 2));
    }
  }
  if (fs.existsSync(path.join(shared, "codex", "hoshi-flow-codex-hook.mjs"))) {
    bundle(path.join(shared, "codex"), ["hoshi-flow-codex-hook.mjs"]);
  }
  const claude = path.join(shared, "claude-desktop");
  if (fs.existsSync(path.join(claude, "hoshi-flow-claude-mcp.mjs"))) {
    bundle(claude, ["hoshi-flow-claude-mcp.mjs", "hoshi-flow-claude-hook.mjs", "ui/app.html"]);
  }
  // No asynchronous work between rechecking the installed version and commit.
  if (!canCommit()) return null;
  const current = read(manifest);
  if (current.version !== version || current.name !== "hoshi-flow") return null;
  const mcp = read(config);
  const flow = mcp.mcpServers.flow;
  flow.env = { ...flow.env, HOSHI_FLOW_BUNDLE_VERSION: next };
  changes.set(manifest, JSON.stringify({ ...current, version: next }, null, 2));
  changes.set(config, JSON.stringify(mcp, null, 2)); // trigger the AGY reload last
  const id = randomUUID();
  const originals = new Map<string, Buffer>();
  const applied: string[] = [];
  const temp = (file: string) => file + "." + id + ".tmp";
  try {
    for (const [file, data] of changes) {
      if (!fs.lstatSync(file).isFile()) throw new Error("Expected a regular runtime file");
      originals.set(file, fs.readFileSync(file));
      fs.writeFileSync(temp(file), data, { flag: "wx" });
    }
    for (const file of changes.keys()) {
      fs.renameSync(temp(file), file);
      applied.push(file);
    }
    return next;
  } catch (err) {
    for (const file of applied.reverse()) {
      fs.writeFileSync(temp(file), originals.get(file)!, { flag: "wx" });
      fs.renameSync(temp(file), file);
    }
    throw err;
  } finally {
    for (const file of changes.keys()) fs.rmSync(temp(file), { force: true });
  }
}

// Scope proxy handling to release traffic, including redirects to GitHub's
// asset host. Local MCP and other application requests retain their dispatcher.
export async function checkForUpdates(home: string, shared: string, ready: () => boolean) {
  if (!ready()) return null;
  const dispatcher = new EnvHttpProxyAgent();
  const request: typeof fetch = (url, init) => {
    const options = { ...init, dispatcher };
    return fetch(url, options);
  };
  try {
    return await updateInstalled(home, request, shared, ready);
  } finally {
    await dispatcher.destroy();
  }
}

export function startUpdateChecks(shared: string, isIdleOwner: () => boolean): () => void {
  const home = os.homedir();
  const optIn = path.join(shared, "auto-update.enabled");
  let stopped = false;
  const ready = () => !stopped && fs.existsSync(optIn) && isIdleOwner();
  const tick = () => void checkForUpdates(home, shared, ready).catch(() => {
    // Proxy URLs may contain credentials. Keep network errors out of MCP logs.
    console.error("[hoshi-flow] runtime update deferred until next check");
  });
  const startup = setTimeout(tick, 30_000);
  const interval = setInterval(tick, 6 * 60 * 60 * 1000);
  startup.unref();
  interval.unref();
  return () => { stopped = true; clearTimeout(startup); clearInterval(interval); };
}
