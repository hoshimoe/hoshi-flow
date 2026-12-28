import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const distUiDir = path.join(distDir, "ui");

fs.mkdirSync(distUiDir, { recursive: true });

// 1. Bundle AGY MCP App Server (self-contained Node ESM)
await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "server", "entryAgy.ts")],
  outfile: path.join(distDir, "hoshi-flow-server.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
  banner: {
    // Allow CJS-style dynamic require() inside bundled Node dependencies when running as ESM.
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
});

// 2. Bundle Codex Reverse MCP stdio proxy (self-contained Node ESM)
await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "server", "entryCodexReverse.ts")],
  outfile: path.join(distDir, "hoshi-flow-codex-mcp.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
});

// 3. Bundle Claude Desktop MCP App Server (self-contained Node ESM)
await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "server", "entryClaudeDesktop.ts")],
  outfile: path.join(distDir, "hoshi-flow-claude-mcp.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
});

// 4. Bundle Antigravity lifecycle hook (SessionStart / PreInvocation / Stop + --sync-ls-env)
await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "hooks", "agyHook.ts")],
  outfile: path.join(distDir, "hoshi-flow-hook.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
});

// 4b. Bundle Antigravity plugin sidecar daemon (syncs LS runtime & wakes AGY conversations via agentapi)
await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "sidecar", "agySidecar.ts")],
  outfile: path.join(distDir, "hoshi-flow-sidecar.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
});

// 4c. Bundle Claude Code lifecycle hook (SessionStart / UserPromptSubmit / Stop)
await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "hooks", "claudeHook.ts")],
  outfile: path.join(distDir, "hoshi-flow-claude-hook.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
});

// 4d. Bundle Codex lifecycle hook (SessionStart / UserPromptSubmit / Stop)
await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "hooks", "codexHook.ts")],
  outfile: path.join(distDir, "hoshi-flow-codex-hook.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
});

// 5. Bundle MCP App UI into a single CSP-compliant self-contained HTML document
const uiJsResult = await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "ui", "app.ts")],
  bundle: true,
  write: false,
  platform: "browser",
  target: "es2022",
  format: "esm",
  minify: true,
});

const uiCss = fs.readFileSync(path.join(rootDir, "src", "ui", "styles.css"), "utf8");
const uiTemplate = fs.readFileSync(path.join(rootDir, "src", "ui", "index.html"), "utf8");
const uiJs = uiJsResult.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");

// Use callback replacements so `$&`, `$'`, `` $` ``, and `$$` in minified JS/CSS are never interpreted.
const singleFileHtml = uiTemplate
  .replace("<!-- INLINE_STYLES -->", () => `<style>\n${uiCss}\n</style>`)
  .replace("<!-- INLINE_SCRIPT -->", () => `<script type="module">\n${uiJs}\n</script>`);

// Verify the generated inline <script> parses cleanly as JS before writing.
const scriptMatch = singleFileHtml.match(/<script type="module">\n([\s\S]*?)\n<\/script>/);
if (!scriptMatch) {
  throw new Error('Build verification failed: missing inline <script type="module"> in app.html');
}
const extractedJs = scriptMatch[1];
if (extractedJs.includes("<!-- INLINE_SCRIPT -->") || extractedJs.includes("<!doctype")) {
  throw new Error("Build verification failed: detected corrupted HTML marker inside inline script");
}
esbuild.transformSync(extractedJs, { loader: "js", target: "es2022" });

const htmlOutPath = path.join(distUiDir, "app.html");
fs.writeFileSync(htmlOutPath, singleFileHtml, "utf8");

const stats = [
  "hoshi-flow-server.mjs",
  "hoshi-flow-codex-mcp.mjs",
  "hoshi-flow-claude-mcp.mjs",
  "hoshi-flow-hook.mjs",
  "hoshi-flow-sidecar.mjs",
  "hoshi-flow-claude-hook.mjs",
  "hoshi-flow-codex-hook.mjs",
  path.join("ui", "app.html"),
].map((rel) => {
  const full = path.join(distDir, rel);
  const sizeKb = (fs.statSync(full).size / 1024).toFixed(1);
  return `${rel} (${sizeKb} KiB)`;
});

console.log(`Built hoshi-flow artifacts:\n- ${stats.join("\n- ")}`);
