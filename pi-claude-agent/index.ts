import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CLAUDE_AGENT_QUOTA_CHANNEL } from "../pip-common/index.ts";
import { ClaudeRuntime } from "./src/runtime.ts";
import { createClaudeProvider, PROVIDER_ID } from "./src/provider.ts";
import { QuotaTracker } from "./src/quota.ts";
import { restoreRecordedModel } from "./src/restore.ts";
import { authenticated, baseOptions, executable, loadSDK, MINIMUM_VERSION, probeUsage } from "./src/sdk.ts";

// Fills the footer before the first Claude reply. Rate-limit events update it after that.
async function refreshAtStartup(quota: QuotaTracker, cwd: string, signal: AbortSignal): Promise<void> {
  const path = executable();
  if (!path) return;
  try {
    if (!await authenticated(path, cwd, process.env, signal)) { quota.clear(); return; }
  } catch { return; }
  await quota.refresh(async () => probeUsage(await loadSDK(), baseOptions(path, cwd), signal), signal);
}

export default function claudeAgent(pi: ExtensionAPI): void {
  let cwd = process.cwd();
  let startup: AbortController | undefined;
  const quota = new QuotaTracker((snapshot) => pi.events.emit(CLAUDE_AGENT_QUOTA_CHANNEL, snapshot));
  const runtime = new ClaudeRuntime({ cwd: () => cwd, quota });
  pi.registerProvider(createClaudeProvider(runtime, () => cwd, quota));
  // The usage call starts a Claude Code process, so make it only where its answer is shown: the interactive
  // footer, which shows Claude quotas only for claude-agent models. Print mode, RPC, subagent sessions and
  // sessions on other models start nothing. Once a window is known, rate-limit events keep it current.
  const refreshFor = (ctx: { hasUI: boolean; mode?: string }, model: { provider?: string } | undefined) => {
    if (!ctx.hasUI || ctx.mode !== "tui" || model?.provider !== PROVIDER_ID) return;
    if (quota.snapshot().windows.length) return;
    startup?.abort();
    startup = new AbortController();
    void refreshAtStartup(quota, cwd, startup.signal);
  };
  pi.on("session_start", async (_event, ctx) => {
    cwd = ctx.cwd;
    runtime.setCwd(cwd);
    try {
      await restoreRecordedModel(pi, ctx);
    } catch {
      // Keep the model Pi picked. The user can still choose the Claude model with /model.
    }
    refreshFor(ctx, ctx.model);
  });
  pi.on("model_select", (event, ctx) => refreshFor(ctx, event.model));
  pi.on("session_shutdown", () => {
    startup?.abort();
    return runtime.close();
  });
  pi.on("agent_end", () => runtime.idle());

  pi.registerCommand("claude-agent", {
    description: "Inspect Claude Agent setup",
    handler: async (args, ctx) => {
      const command = args.trim() || "status";
      if (command !== "status") { ctx.ui.notify("Usage: /claude-agent [status]", "error"); return; }
      const path = executable();
      ctx.ui.notify([
        `Claude Agent executable: ${path ?? "not found"}`,
        `Requires Claude Code ${MINIMUM_VERSION}+ on this machine. Set PI_CLAUDE_PATH to use a specific executable.`,
        "Sign in using `claude auth login`, then select a claude-agent model with /model.",
        "Claude Code owns model authentication. Anthropic approval for OpenCode does not establish approval for Pi subscription use.",
        quota.status(),
      ].join("\n"), path ? "info" : "warning");
    },
  });
}
