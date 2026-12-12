import { describe, expect, it, vi } from "vitest";
import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { QuotaTracker } from "./src/quota.ts";
import { claudeAgentQuotaToSnapshot, type ClaudeAgentQuotaSnapshot as QuotaSnapshot } from "../pip-common/index.ts";

// Recorded from Claude Code 2.1.346 on a Max subscription.
const event = {
  status: "allowed", resetsAt: 1797114000, rateLimitType: "five_hour", overageStatus: "rejected",
  overageDisabledReason: "org_level_disabled", isUsingOverage: false,
  unifiedWindows: {
    five_hour: { utilization: 0.08, resetsAt: 1797114000, status: "allowed" },
    seven_day: { utilization: 0.04, resetsAt: 1797620400, status: "allowed" },
  },
} as SDKRateLimitInfo;

const usage = (fiveHour: number | null, sevenDay: number | null): SDKControlGetUsageResponse => ({
  subscription_type: "max", rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: fiveHour, resets_at: "2026-12-12T22:20:00.212712+00:00" },
    seven_day: { utilization: sevenDay, resets_at: "2026-12-18T19:00:00.212740+00:00" },
  },
} as unknown as SDKControlGetUsageResponse);

function setup(start = "2026-12-12T18:00:00.000Z") {
  let now = Date.parse(start);
  const published: QuotaSnapshot[] = [];
  const quota = new QuotaTracker((snapshot) => published.push(snapshot), () => now);
  return { quota, published, advance: (ms: number) => { now += ms; } };
}

describe("Claude Code quota tracking", () => {
  it("publishes the JSON shape that Pi's and PiG's footers read", () => {
    const { quota, published } = setup();
    quota.rateLimit(event);
    expect(published).toEqual([{ windows: [
      { kind: "five_hour", utilization: 0.08, known: true, status: "allowed", overage: false, reset: "2026-12-12T22:20:00.000Z", observed: "2026-12-12T18:00:00.000Z" },
      { kind: "seven_day", utilization: 0.04, known: true, status: "allowed", overage: false, reset: "2026-12-18T19:00:00.000Z", observed: "2026-12-12T18:00:00.000Z" },
    ] }]);
    // The footer's converter accepts exactly what the tracker publishes.
    expect(claudeAgentQuotaToSnapshot(published[0], Date.parse("2026-12-12T18:00:00.000Z")).windows.map((window) => window.usedPercent)).toEqual([8, 4]);
  });

  it("keeps other windows when a rejection arrives without a percentage", () => {
    const { quota } = setup();
    quota.rateLimit(event);
    quota.rateLimit({ status: "rejected", rateLimitType: "five_hour", isUsingOverage: true } as SDKRateLimitInfo);
    expect(quota.snapshot().windows).toMatchObject([
      { kind: "five_hour", known: false, utilization: 0, status: "rejected", overage: true },
      { kind: "seven_day", known: true, utilization: 0.04 },
    ]);
    expect(quota.snapshot().windows[0]).not.toHaveProperty("reset");
    expect(quota.status()).toContain("five_hour: rejected (extra usage)");
  });

  it("ignores unknown kinds and windows that report nothing", () => {
    const { quota } = setup();
    quota.rateLimit({ status: "allowed", rateLimitType: "seven_day_opus", utilization: 0.5 } as SDKRateLimitInfo);
    quota.rateLimit({ status: "allowed", rateLimitType: "five_hour", utilization: 7 } as SDKRateLimitInfo);
    expect(quota.snapshot().windows).toEqual([]);
    expect(quota.status()).toBe("No recent Claude Code quota data.");
  });

  it("drops windows after 30 minutes or once their reset has passed", () => {
    const { quota, advance } = setup("2026-12-12T22:00:00.000Z");
    quota.rateLimit(event);
    advance(20 * 60_000);
    expect(quota.snapshot().windows.map((window) => window.kind)).toEqual(["seven_day"]);
    advance(10 * 60_000);
    expect(quota.snapshot().windows).toEqual([]);
  });

  it("maps the usage answer onto the same windows and keeps the last event's overage flag", async () => {
    const { quota, published } = setup();
    quota.rateLimit({ ...event, isUsingOverage: true });
    await quota.refresh(async () => usage(12, null));
    expect(published).toHaveLength(2);
    expect(quota.snapshot().windows).toEqual([
      { kind: "five_hour", utilization: 0.12, known: true, status: "", overage: true, reset: "2026-12-12T22:20:00.212Z", observed: "2026-12-12T18:00:00.000Z" },
      { kind: "seven_day", utilization: 0, known: false, status: "allowed", overage: true, reset: "2026-12-18T19:00:00.212Z", observed: "2026-12-12T18:00:00.000Z" },
    ]);
  });

  it("clears the windows when the login has no plan limits", async () => {
    const { quota, published } = setup();
    quota.rateLimit(event);
    await quota.refresh(async () => ({ rate_limits_available: false, rate_limits: null }) as unknown as SDKControlGetUsageResponse);
    expect(published.at(-1)).toEqual({ windows: [] });
  });

  it("leaves the snapshot alone when the unstable usage call is missing, fails or hangs", async () => {
    const { quota, published } = setup();
    quota.rateLimit(event);
    const before = quota.snapshot();
    await quota.refresh(() => undefined);
    await quota.refresh(async () => { throw new Error("renamed"); });
    vi.useFakeTimers();
    try {
      const hanging = quota.refresh(() => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(10_000);
      await hanging;
    } finally { vi.useRealTimers(); }
    expect(quota.snapshot()).toEqual(before);
    expect(published).toHaveLength(1);
  });

  it("publishes a clear only when there was something to clear", () => {
    const { quota, published } = setup();
    quota.clear();
    expect(published).toEqual([]);
    quota.rateLimit(event);
    quota.clear();
    expect(published.at(-1)).toEqual({ windows: [] });
  });

  it("survives a failing publisher", () => {
    const quota = new QuotaTracker(() => { throw new Error("bus closed"); });
    expect(() => quota.rateLimit(event)).not.toThrow();
  });
});
