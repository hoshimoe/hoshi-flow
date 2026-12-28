// Antigravity watches each plugin's MCP configuration and replaces only the
// affected stdio server when its environment changes. Never kill a saved PID.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const root = path.join(os.homedir(), ".gemini", "config", "plugins", "hoshi-flow");
const file = path.join(root, "mcp_config.json");
const config = JSON.parse(fs.readFileSync(file, "utf8"));
const flow = config.mcpServers?.flow;
if (!flow || !flow.args?.some(a => a.endsWith("/dist/hoshi-flow-server.mjs"))) {
  throw new Error("Hoshi Flow MCP server not found in the installed plugin.");
}
const env = flow.env ??= {};
const data = env.HOSHI_FLOW_DATA_DIR || process.env.HOSHI_FLOW_DATA_DIR ||
  env.CODEX_BRIDGE_DATA_DIR || process.env.CODEX_BRIDGE_DATA_DIR || path.join(os.homedir(), ".hoshi-flow");
const runtime = () => {
  try { return JSON.parse(fs.readFileSync(path.join(data, "runtime.json"), "utf8")); }
  catch { return null; }
};
const previous = runtime()?.pid;
if (process.argv.includes("--auto-update")) {
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, "auto-update.enabled"), "", { flag: "a" });
}
const version = JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8")).version;
const id = randomUUID();
env.HOSHI_FLOW_RESTART_ID = id;
env.HOSHI_FLOW_BUNDLE_VERSION = version;
const tmp = file + "." + id + ".tmp";
fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { flag: "wx" });
fs.renameSync(tmp, file);
const deadline = Date.now() + 45_000;
while (Date.now() < deadline) {
  await sleep(400);
  const current = runtime();
  if (!current || current.pid === previous || current.restartId !== id || current.pluginVersion !== version) continue;
  try {
    const url = new URL(current.url);
    if (url.hostname !== "127.0.0.1" || url.protocol !== "http:") continue;
    const res = await fetch(new URL("/healthz", url), { redirect: "error", signal: AbortSignal.timeout(1500) });
    const health = await res.json();
    if (health.ok && health.service === "hoshi-flow" && health.version === version) {
      console.log("Hoshi Flow v" + version + " ready. PID " + (previous ?? "none") + " -> " + current.pid);
      process.exit(0);
    }
  } catch { /* wait for listener */ }
}
throw new Error("No matching live Hoshi Flow instance. Check that AGY is running and the plugin is enabled.");
