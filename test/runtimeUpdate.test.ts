import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { version } from "../package.json";
import { checkForUpdates, newer, updateInstalled } from "../src/server/runtimeUpdate.js";

let home: string;
let root: string;
let config: string;
let manifest: string;
const agy = ["hoshi-flow-server.mjs", "hoshi-flow-hook.mjs", "hoshi-flow-sidecar.mjs", "ui/app.html"];
const all = [...agy, "hoshi-flow-codex-mcp.mjs", "hoshi-flow-codex-hook.mjs", "hoshi-flow-claude-mcp.mjs", "hoshi-flow-claude-hook.mjs"];
const target = "99.0.0";

function create(file: string, data = "old") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "hf-updater-"));
  root = path.join(home, ".gemini/config/plugins/hoshi-flow");
  config = path.join(root, "mcp_config.json");
  manifest = path.join(root, "plugin.json");
  create(manifest, JSON.stringify({ name: "hoshi-flow", version, keep: true }));
  create(config, JSON.stringify({ mcpServers: { flow: { env: { KEEP: "yes" } } } }));
  for (const file of agy) create(path.join(root, "dist", file));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

function release(badDigest = false) {
  const name = "hoshi-flow-v" + target + "-runtime.json.gz";
  const url = "https://github.com/hoshimoe/hoshi-flow/releases/download/v" + target + "/" + name;
  const files = Object.fromEntries([...all, "../evil"].map(file => [file, "new"]));
  const data = gzipSync(JSON.stringify({ version: target, files }));
  const digest = "sha256:" + (badDigest ? "0".repeat(64) : createHash("sha256").update(data).digest("hex"));
  return vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
    tag_name: "v" + target, assets: [{ name, browser_download_url: url, digest, size: data.length }],
  })).mockResolvedValueOnce(new Response(data));
}

it("uses a private proxy dispatcher only for update requests", async () => {
  const original = globalThis.fetch;
  const mock = release();
  vi.stubGlobal("fetch", mock);
  try {
    expect(await checkForUpdates(home, path.join(home, ".hoshi-flow"), () => false)).toBeNull();
    expect(mock).not.toHaveBeenCalled();
    expect(await checkForUpdates(home, path.join(home, ".hoshi-flow"), () => true)).toBe(target);
    const opts = mock.mock.calls.map(([, options]) => options as RequestInit & { dispatcher?: unknown });
    expect(opts).toHaveLength(2);
    expect(opts[0].dispatcher).toBeDefined();
    expect(opts[1].dispatcher).toBe(opts[0].dispatcher);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(globalThis.fetch).toBe(original);
});

it("only accepts strictly newer stable versions", () => {
  expect(newer("1.10.0", "1.9.10")).toBe(true);
  for (const v of ["1.1.1", "1.1.0", "2.0.0-beta", "2.0.0/../../", "1.02.0"]) {
    expect(newer(v, "1.1.1")).toBe(false);
  }
});

it("updates all present runtimes and preserves local preferences", async () => {
  const codex = path.join(home, ".codex/marketplaces/hoshimoe-local/plugins/hoshi-flow");
  create(path.join(codex, ".codex-plugin/plugin.json"), JSON.stringify({ name: "hoshi-flow", version }));
  const extra = [
    path.join(codex, "dist/hoshi-flow-codex-mcp.mjs"),
    path.join(home, ".hoshi-flow/codex/hoshi-flow-codex-hook.mjs"),
    ...["hoshi-flow-claude-mcp.mjs", "hoshi-flow-claude-hook.mjs", "ui/app.html"].map(name =>
      path.join(home, ".hoshi-flow/claude-desktop", name)),
  ];
  for (const file of extra) create(file);
  expect(await updateInstalled(home, release())).toBe(target);
  for (const file of [...agy.map(name => path.join(root, "dist", name)), ...extra]) {
    expect(fs.readFileSync(file, "utf8")).toBe("new");
  }
  expect(fs.existsSync(path.join(root, "evil"))).toBe(false);
  expect(JSON.parse(fs.readFileSync(config, "utf8")).mcpServers.flow.env)
    .toEqual({ KEEP: "yes", HOSHI_FLOW_BUNDLE_VERSION: target });
  expect(JSON.parse(fs.readFileSync(manifest, "utf8"))).toMatchObject({ version: target, keep: true });
});

it("honors a custom data directory and defers if work arrives during download", async () => {
  const custom = path.join(home, "other");
  const hook = "codex/hoshi-flow-codex-hook.mjs";
  create(path.join(custom, hook));
  create(path.join(home, ".hoshi-flow", hook));
  expect(await updateInstalled(home, release(), custom, () => false)).toBeNull();
  expect(fs.readFileSync(path.join(custom, hook), "utf8")).toBe("old");
  expect(await updateInstalled(home, release(), custom)).toBe(target);
  expect(fs.readFileSync(path.join(custom, hook), "utf8")).toBe("new");
  expect(fs.readFileSync(path.join(home, ".hoshi-flow", hook), "utf8")).toBe("old");
});

it("rejects corrupt downloads before changing installed files", async () => {
  await expect(updateInstalled(home, release(true))).rejects.toThrow("integrity");
  for (const file of agy) expect(fs.readFileSync(path.join(root, "dist", file), "utf8")).toBe("old");
});

it("rolls back staged files if the reload config cannot be replaced", async () => {
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((src, dest) => {
    if (dest === config) throw new Error("locked");
    rename(src, dest);
  });
  await expect(updateInstalled(home, release())).rejects.toThrow("locked");
  for (const file of agy) expect(fs.readFileSync(path.join(root, "dist", file), "utf8")).toBe("old");
  expect(JSON.parse(fs.readFileSync(manifest, "utf8")).version).toBe(version);
});
