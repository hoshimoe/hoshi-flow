import { runClaudeDesktopMcpServer } from "./claudeDesktopServer.js";

runClaudeDesktopMcpServer().catch((err) => {
  process.stderr.write(
    `[hoshi-flow-claude] Fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});
