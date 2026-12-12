import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claudeAgentQuotaToSnapshot,
  detectQuotaProvider,
  quotaProviderForModelProvider,
  fetchQuotaForProvider,
  getCodexCredentials,
  getWindowLabel,
  quotaCacheIdentity,
  parseAnthropicUsageResponse,
  parseCodexUsageResponse,
  parseCopilotUsageResponse,
} from "../src/quota/index.ts";

const now = Date.parse("2026-01-01T00:00:00Z");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("quota helpers", () => {
  it("auto-detects only exact OAuth subscription providers", () => {
    expect(detectQuotaProvider("openai-codex", "auto", true)).toBe("codex");
    expect(detectQuotaProvider("anthropic", "auto", true)).toBe("anthropic");
    expect(detectQuotaProvider("github-copilot", "auto", true)).toBe("copilot");
    expect(detectQuotaProvider("openai", "auto", true)).toBeNull();
    expect(detectQuotaProvider("openai-codex", "auto", false)).toBeNull();
    expect(detectQuotaProvider("whatever", "codex")).toBe("codex");
    expect(detectQuotaProvider("openai-codex", "off", true)).toBeNull();
  });

  it("never maps Claude Agent to a Pi quota source", () => {
    expect(detectQuotaProvider("claude-agent", "auto", false)).toBeNull();
    expect(detectQuotaProvider("claude-agent", "auto", true)).toBeNull();
    expect(detectQuotaProvider("claude-agent", "anthropic", false)).toBe("anthropic");
    expect(quotaProviderForModelProvider("claude-agent")).toBeNull();
  });

  it("converts published Claude Agent windows into footer quota, dropping stale and unknown ones", () => {
    const now = Date.parse("2026-12-12T18:00:00.000Z");
    const observed = "2026-12-12T17:55:00.000Z";
    const snapshot = claudeAgentQuotaToSnapshot({ windows: [
      { kind: "five_hour", utilization: 0.08, known: true, status: "allowed", overage: false, reset: "2026-12-12T20:30:00.000Z", observed },
      { kind: "seven_day", utilization: 0, known: false, status: "rejected", overage: true, observed },
      { kind: "seven_day_overage_included", utilization: 0, known: false, status: "", overage: false, observed },
      { kind: "five_hour", utilization: 0.5, known: true, status: "", overage: false, observed: "2026-12-12T17:00:00.000Z" },
      { kind: "five_hour", utilization: 0.5, known: true, status: "", overage: false, reset: "2026-12-12T17:59:00.000Z", observed },
      { kind: "seven_day_opus", utilization: 0.5, known: true, status: "", overage: false, observed },
    ] }, now);
    expect(snapshot).toMatchObject({ provider: "Claude", providerId: "anthropic", windows: [
      { label: "5h", usedPercent: 8, resetsIn: "2h30m" },
      { label: "Week", usedPercent: 100, resetsIn: undefined },
    ] });
    expect(snapshot.windows).toHaveLength(2);
    expect(claudeAgentQuotaToSnapshot(null, now).windows).toEqual([]);
    expect(claudeAgentQuotaToSnapshot({ windows: "bad" }, now).windows).toEqual([]);
  });

  it("accepts only Codex subscription credentials", () => {
    expect(getCodexCredentials({ auth: { "openai-codex": { type: "oauth", access: "pi-token", accountId: "acct" } }, env: {} })).toEqual({ token: "pi-token", accountId: "acct" });
    expect(getCodexCredentials({ auth: { "openai-codex": { type: "api_key", key: "api-token" } }, env: { OPENAI_API_KEY: "env-token" }, codexAuthPath: "/does/not/exist" })).toBeUndefined();
  });

  it("keys quota cache identities by endpoint, account, and credential without exposing secrets", () => {
    const first = quotaCacheIdentity("codex", "https://one.example", { token: "secret-one", accountId: "acct-1" });
    expect(first).not.toContain("secret-one");
    expect(quotaCacheIdentity("codex", "https://one.example", { token: "secret-two", accountId: "acct-1" })).not.toBe(first);
    expect(quotaCacheIdentity("codex", "https://one.example", { token: "secret-one", accountId: "acct-2" })).not.toBe(first);
    expect(quotaCacheIdentity("codex", "https://two.example", { token: "secret-one", accountId: "acct-1" })).not.toBe(first);
  });

  it("parses codex usage windows", () => {
    const windows = parseCodexUsageResponse(
      {
        rate_limit: {
          primary_window: { limit_window_seconds: 18_000, used_percent: 42, reset_at: now / 1000 + 3600 },
          secondary_window: { limit_window_seconds: 604_800, used_percent: 12, reset_at: now / 1000 + 86_400 },
        },
      },
      now
    );
    expect(windows.map((window) => window.label)).toEqual(["5h", "Week"]);
    expect(windows[0].usedPercent).toBe(42);
    expect(windows[0].resetsIn).toBe("1h");
  });

  it("parses anthropic and copilot usage windows", () => {
    expect(parseAnthropicUsageResponse({ five_hour: { utilization: 50 }, seven_day: { utilization: 25 } }, now).map((window) => window.usedPercent)).toEqual([50, 25]);
    expect(parseCopilotUsageResponse({ quota_reset_date_utc: new Date(now + 3600_000).toISOString(), quota_snapshots: { premium_interactions: { percent_remaining: 80 }, chat: { percent_remaining: 50 } } }, now).map((window) => window.usedPercent)).toEqual([20, 50]);
  });

  it.each([0, 0.5, 1, 25, 100])("keeps Anthropic utilization %s in percentage points", (utilization) => {
    const windows = parseAnthropicUsageResponse({ five_hour: { utilization }, seven_day: { utilization } }, now);
    expect(windows.map((window) => window.usedPercent)).toEqual([utilization, utilization]);
  });

  it("keeps unknown api shapes easy to inspect", () => {
    expect(parseCodexUsageResponse({ something_else: true }, now)).toEqual([]);
    expect(getWindowLabel(604_800_000, "fallback")).toBe("Week");
  });

  it("does not request Anthropic quota without resolved credentials", async () => {
    const fetchImpl = vi.fn();
    const snapshot = await fetchQuotaForProvider("anthropic", { credentials: null, fetchImpl });
    expect(snapshot.error).toBe("no-auth");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("routes Codex quota through the active model baseUrl", async () => {
    const urls: string[] = [];
    const snapshot = await fetchQuotaForProvider("codex", {
      modelBaseUrl: "http://172.17.0.1:9898/chatgpt/backend-api/",
      credentials: { token: "oauth-token", accountId: "acct" },
      now: () => now,
      fetchImpl: async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return new Response(
          JSON.stringify({ rate_limit: { primary_window: { limit_window_seconds: 18_000, used_percent: 42, reset_at: now / 1000 + 3600 } } }),
          { status: 200 },
        );
      },
    });

    expect(urls).toEqual(["http://172.17.0.1:9898/chatgpt/backend-api/wham/usage"]);
    expect(snapshot.windows[0]?.usedPercent).toBe(42);
  });

  it("routes Anthropic quota through the active model baseUrl", async () => {
    const urls: string[] = [];
    const snapshot = await fetchQuotaForProvider("anthropic", {
      modelBaseUrl: "http://172.17.0.1:9898/anthropic/",
      credentials: { token: "oauth-token" },
      now: () => now,
      fetchImpl: async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return new Response(JSON.stringify({ five_hour: { utilization: 50 } }), { status: 200 });
      },
    });

    expect(urls).toEqual(["http://172.17.0.1:9898/anthropic/api/oauth/usage"]);
    expect(snapshot.windows[0]?.usedPercent).toBe(50);
  });
});
