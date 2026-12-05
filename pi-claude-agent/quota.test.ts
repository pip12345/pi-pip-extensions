import { describe, expect, it, vi } from "vitest";
import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { QUOTA_UPDATE_EVENT, type QuotaUpdate } from "../pip-common/index.ts";
import { createMockCtx, createMockPi, emitEvent } from "../pip-common/testing.ts";
import { createClaudeAgent } from "./index.ts";
import { rateLimitSnapshot, usageSnapshot } from "./src/quota.ts";
import type { AgentSDK } from "./src/sdk.ts";

const now = Date.parse("2026-01-01T00:00:00Z");
const usage = (rateLimits: unknown, available = true) => ({ rate_limits_available: available, rate_limits: rateLimits }) as SDKControlGetUsageResponse;

describe("Claude plan quota conversion", () => {
  it("reads /usage windows as 0-100 percentages", () => {
    const snapshot = usageSnapshot(usage({ five_hour: { utilization: 5, resets_at: "2026-01-01T02:00:00Z" }, seven_day: { utilization: 1, resets_at: null } }), now);
    expect(snapshot).toMatchObject({ provider: "Claude", providerId: "anthropic", fetchedAt: now });
    expect(snapshot!.windows.map(({ label, usedPercent, resetsIn }) => ({ label, usedPercent, resetsIn }))).toEqual([
      { label: "5h", usedPercent: 5, resetsIn: "2h" },
      { label: "Week", usedPercent: 1, resetsIn: undefined },
    ]);
  });

  it("reports nothing for logins without plan limits", () => {
    expect(usageSnapshot(usage(null, false), now)).toBeUndefined();
    expect(usageSnapshot(usage({ five_hour: null }), now)).toBeUndefined();
  });

  it("rescales rate_limit_event windows from fractions and Unix seconds", () => {
    const snapshot = rateLimitSnapshot({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.04, resetsAt: now / 1000 + 3600 }, seven_day: { utilization: 0.01, resetsAt: now / 1000 + 86_400 } } },
    }, now);
    expect(snapshot!.windows.map(({ label, usedPercent, resetsIn }) => ({ label, usedPercent, resetsIn }))).toEqual([
      { label: "5h", usedPercent: 4, resetsIn: "1h" },
      { label: "Week", usedPercent: 1, resetsIn: "1d" },
    ]);
  });

  it("ignores other messages and events without plan windows", () => {
    expect(rateLimitSnapshot({ type: "stream_event" }, now)).toBeUndefined();
    expect(rateLimitSnapshot({ type: "rate_limit_event", rate_limit_info: { status: "allowed", utilization: 0.5 } }, now)).toBeUndefined();
  });
});

function setup(getUsage: () => Promise<unknown>) {
  const usageCalls = vi.fn(getUsage);
  const sdk = {
    query: () => Object.assign((async function* () {})(), {
      initializationResult: async () => ({}),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usageCalls,
      close: () => {},
    }),
  } as unknown as AgentSDK;
  const pi = createMockPi();
  createClaudeAgent({ loadSDK: async () => sdk, executable: () => "/fake/claude", now: () => now })(pi as any);
  const updates: QuotaUpdate[] = [];
  pi.events.on(QUOTA_UPDATE_EVENT, (data) => updates.push(data as QuotaUpdate));
  const ctx = (provider: string) => Object.assign(createMockCtx(), { model: { provider, id: "opus" } });
  return { pi, updates, usageCalls, ctx };
}

const planResponse = usage({ five_hour: { utilization: 5 }, seven_day: { utilization: 1 } });

describe("Claude Agent quota reporting", () => {
  it("reads /usage once per session when a claude-agent model is active, then follows rate-limit events", async () => {
    const { pi, updates, usageCalls, ctx } = setup(async () => planResponse);
    await emitEvent(pi, "session_start", {}, ctx("claude-agent"));
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({ modelProvider: "claude-agent", snapshot: { windows: [{ usedPercent: 5 }, { usedPercent: 1 }] } });

    await emitEvent(pi, "model_select", { model: { provider: "claude-agent" } });
    await emitEvent(pi, "provider_stream_event", { provider: "anthropic", data: { type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.9 } } } } });
    await emitEvent(pi, "provider_stream_event", { provider: "claude-agent", data: { type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.06 } } } } });
    expect(usageCalls).toHaveBeenCalledTimes(1);
    expect(updates).toHaveLength(2);
    expect(updates[1]!.snapshot.windows).toMatchObject([{ label: "5h", usedPercent: 6 }]);

    await emitEvent(pi, "session_shutdown");
    await emitEvent(pi, "session_start", {}, ctx("claude-agent"));
    await vi.waitFor(() => expect(usageCalls).toHaveBeenCalledTimes(2));
    await emitEvent(pi, "session_shutdown");
  });

  it("waits until a claude-agent model is selected before starting Claude Code", async () => {
    const { pi, updates, usageCalls, ctx } = setup(async () => planResponse);
    await emitEvent(pi, "session_start", {}, ctx("openai-codex"));
    await new Promise((done) => setTimeout(done, 10));
    expect(usageCalls).not.toHaveBeenCalled();
    await emitEvent(pi, "model_select", { model: { provider: "claude-agent" } });
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    await emitEvent(pi, "session_shutdown");
  });

  it("publishes an error snapshot when the experimental request fails", async () => {
    const { pi, updates, ctx } = setup(async () => { throw new Error("Unknown control request subtype: get_usage"); });
    await emitEvent(pi, "session_start", {}, ctx("claude-agent"));
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]!.snapshot).toMatchObject({ windows: [], error: "Unknown control request subtype: get_usage" });
    await emitEvent(pi, "session_shutdown");
  });

  it("drops a /usage result that arrives after the session ended", async () => {
    let answer!: (value: unknown) => void;
    const { pi, updates, usageCalls, ctx } = setup(() => new Promise((done) => { answer = done; }));
    await emitEvent(pi, "session_start", {}, ctx("claude-agent"));
    await vi.waitFor(() => expect(usageCalls).toHaveBeenCalled());
    await emitEvent(pi, "session_shutdown");
    answer(planResponse);
    await new Promise((done) => setTimeout(done, 10));
    expect(updates).toEqual([]);
  });
});
