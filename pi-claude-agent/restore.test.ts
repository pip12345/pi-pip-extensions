import { describe, expect, it, vi } from "vitest";
import { createMockCtx } from "../pip-common/testing.ts";
import { recordedModel, restoreRecordedModel } from "./src/restore.ts";

const opus = { provider: "claude-agent", id: "opus" };
const fallback = { provider: "openai-codex", id: "gpt" };

function setup(options: { branch?: any[]; model?: any; sessionFile?: string | undefined; setModel?: boolean; known?: boolean } = {}) {
  const branch = options.branch ?? [
    { type: "thinking_level_change", thinkingLevel: "high" },
    { type: "model_change", provider: "claude-agent", modelId: "opus" },
    { type: "message", message: { role: "assistant", provider: "claude-agent", model: "claude-opus-5-5" } },
  ];
  const ctx: any = createMockCtx();
  ctx.model = options.model ?? fallback;
  ctx.sessionManager = { getSessionFile: () => ("sessionFile" in options ? options.sessionFile : "/s.jsonl"), getBranch: () => branch };
  const refresh = vi.fn(async () => ({ aborted: false, errors: new Map() }));
  ctx.modelRegistry = { find: (provider: string, id: string) => (options.known === false ? undefined : provider === "claude-agent" && id === "opus" ? opus : undefined), refresh };
  const pi = { setModel: vi.fn(async () => options.setModel ?? true), setThinkingLevel: vi.fn() };
  return { ctx, pi, refresh };
}

describe("restoring the recorded Claude model", () => {
  it("reads the latest model_change before the physical model of later replies", () => {
    expect(recordedModel([{ type: "model_change", provider: "claude-agent", modelId: "opus" }, { type: "message", message: { role: "assistant", provider: "claude-agent", model: "claude-opus-5-5" } }]))
      .toEqual({ provider: "claude-agent", modelId: "claude-opus-5-5" });
    expect(recordedModel([{ type: "message", message: { role: "assistant", provider: "x", model: "y" } }, { type: "model_change", provider: "claude-agent", modelId: "opus" }]))
      .toEqual({ provider: "claude-agent", modelId: "opus" });
  });

  it("re-checks the login, switches back, keeps the thinking level and says so", async () => {
    const { ctx, pi, refresh } = setup({ branch: [{ type: "thinking_level_change", thinkingLevel: "high" }, { type: "model_change", provider: "claude-agent", modelId: "opus" }] });
    await restoreRecordedModel(pi as any, ctx, []);
    expect(refresh).toHaveBeenCalledWith({ providers: ["claude-agent"], allowNetwork: false });
    expect(pi.setModel).toHaveBeenCalledWith(opus);
    expect(pi.setThinkingLevel).toHaveBeenCalledWith("high");
    expect(ctx.ui.notifications.at(-1).message).toContain("Restored claude-agent/opus");
  });

  it.each([
    ["the session already runs the recorded model", { model: opus, branch: [{ type: "model_change", provider: "claude-agent", modelId: "opus" }] }, []],
    ["the recorded model belongs to another provider", { branch: [{ type: "model_change", provider: "openai-codex", modelId: "gpt" }] }, []],
    ["the session is not saved, such as a subagent child", { sessionFile: undefined, branch: [{ type: "model_change", provider: "claude-agent", modelId: "opus" }] }, []],
    ["--model was given", { branch: [{ type: "model_change", provider: "claude-agent", modelId: "opus" }] }, ["--model", "openai-codex/gpt"]],
    ["the model is not in the catalog", { known: false, branch: [{ type: "model_change", provider: "claude-agent", modelId: "opus" }] }, []],
  ])("leaves the model alone when %s", async (_case, options, argv) => {
    const { ctx, pi } = setup(options as any);
    await restoreRecordedModel(pi as any, ctx, argv as string[]);
    expect(pi.setModel).not.toHaveBeenCalled();
  });

  it("stays quiet when Claude Code is still not signed in", async () => {
    const { ctx, pi } = setup({ setModel: false, branch: [{ type: "model_change", provider: "claude-agent", modelId: "opus" }] });
    await restoreRecordedModel(pi as any, ctx, []);
    expect(pi.setThinkingLevel).not.toHaveBeenCalled();
    expect(ctx.ui.notifications).toEqual([]);
  });
});
