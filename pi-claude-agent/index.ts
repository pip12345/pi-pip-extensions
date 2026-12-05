import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { QUOTA_UPDATE_EVENT, type QuotaUpdate } from "../pip-common/index.ts";
import { ClaudeRuntime } from "./src/runtime.ts";
import { createClaudeProvider, PROVIDER_ID } from "./src/provider.ts";
import { ClaudeQuota, type ClaudeQuotaDependencies } from "./src/quota.ts";
import { executable, MINIMUM_VERSION } from "./src/sdk.ts";

// Tests replace the quota process dependencies. Pi loads the default export.
export function createClaudeAgent(quotaDependencies: Partial<ClaudeQuotaDependencies> = {}) {
  return function claudeAgent(pi: ExtensionAPI): void {
    let cwd = process.cwd();
    const runtime = new ClaudeRuntime({ cwd: () => cwd });
    const quota = new ClaudeQuota({
      cwd: () => cwd,
      publish: (snapshot) => pi.events.emit(QUOTA_UPDATE_EVENT, { modelProvider: PROVIDER_ID, snapshot } satisfies QuotaUpdate),
      ...quotaDependencies,
    });
    pi.registerProvider(createClaudeProvider(runtime, () => cwd));
    pi.on("session_start", (_event, ctx) => {
      cwd = ctx.cwd; runtime.setCwd(cwd);
      quota.start();
      if (ctx.model?.provider === PROVIDER_ID) void quota.activate();
    });
    pi.on("model_select", (event) => { if (event.model.provider === PROVIDER_ID) void quota.activate(); });
    pi.on("provider_stream_event", (event) => { if (event.provider === PROVIDER_ID) quota.observe(event.data); });
    pi.on("session_shutdown", () => { quota.close(); return runtime.close(); });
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
          "Pi does not read Claude Code credentials. Anthropic approval for OpenCode does not establish approval for Pi subscription use.",
        ].join("\n"), path ? "info" : "warning");
      },
    });
  };
}

export default createClaudeAgent();
