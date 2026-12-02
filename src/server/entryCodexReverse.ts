import { runCodexReverseStdioServer } from "./codexReverseStdio.js";

void runCodexReverseStdioServer().catch((err) => {
  process.stderr.write(`[agy-bridge] Fatal startup error: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
