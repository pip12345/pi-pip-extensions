import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PROVIDER_ID } from "./provider.ts";

// Pi restores a resumed session's model only if the provider already counts as signed in. For claude-agent
// that depends on an asynchronous `claude auth status` check, which can still be pending when Pi restores the
// model (Pi 1.8 and 1.10). Pi then falls back to another model, warns "Could not restore model", and leaves
// the session's recorded selection unchanged. This puts the recorded Claude model back once the login has
// been checked. Remove it once Pi waits for the restored provider's availability before falling back.

type BranchEntry = { type: string; provider?: string; modelId?: string; thinkingLevel?: string; message?: { role?: string; provider?: string; model?: string } };

/** The model the branch last selected, read the way Pi reads it when it restores a session. */
export function recordedModel(branch: readonly BranchEntry[]): { provider: string; modelId: string } | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type === "model_change" && entry.provider && entry.modelId) return { provider: entry.provider, modelId: entry.modelId };
    if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.provider && entry.message.model) {
      return { provider: entry.message.provider, modelId: entry.message.model };
    }
  }
  return undefined;
}

function recordedThinkingLevel(branch: readonly BranchEntry[]): string | undefined {
  for (let i = branch.length - 1; i >= 0; i--) if (branch[i]!.type === "thinking_level_change") return branch[i]!.thinkingLevel;
  return undefined;
}

export async function restoreRecordedModel(pi: Pick<ExtensionAPI, "setModel" | "setThinkingLevel">, ctx: ExtensionContext, argv: readonly string[] = process.argv): Promise<void> {
  // In-memory sessions, such as subagent children, set their own model after they start.
  if (!ctx.sessionManager.getSessionFile()) return;
  // An explicit --model replaces the recorded one on purpose.
  if (argv.includes("--model")) return;
  const branch = ctx.sessionManager.getBranch() as readonly BranchEntry[];
  const wanted = recordedModel(branch);
  if (wanted?.provider !== PROVIDER_ID) return;
  if (ctx.model?.provider === wanted.provider && ctx.model.id === wanted.modelId) return;
  const model = ctx.modelRegistry.find(wanted.provider, wanted.modelId);
  if (!model) return;
  // Checks only this provider's login, without fetching its catalog, and records the result for pi.setModel.
  await ctx.modelRegistry.refresh({ providers: [PROVIDER_ID], allowNetwork: false });
  if (!await pi.setModel(model)) return;
  // setModel applies the default thinking level. Keep the one the session recorded.
  const level = recordedThinkingLevel(branch);
  if (level) pi.setThinkingLevel(level as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
  ctx.ui.notify(`Restored ${wanted.provider}/${wanted.modelId} once Claude Code's login was checked.`, "info");
}
