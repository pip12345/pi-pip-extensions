import { getClaudeToken } from "../auth.ts";
import { fetchWithTimeout, joinUrlPath } from "../http.ts";
import type { QuotaFetchOptions, QuotaSnapshot, QuotaWindow } from "../types.ts";
import { clampPercent, formatResetTime } from "../util.ts";

const PROVIDER = "Claude";
const PROVIDER_ID = "anthropic" as const;
const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_USAGE_PATH = "/api/oauth/usage";

export function createAnthropicSnapshot(windows: QuotaWindow[], fetchedAt: number, raw?: unknown, error?: string): QuotaSnapshot {
  return { provider: PROVIDER, providerId: PROVIDER_ID, windows, error, fetchedAt, raw };
}

function snapshot(windows: QuotaWindow[], options: QuotaFetchOptions | undefined, raw?: unknown, error?: string): QuotaSnapshot {
  return createAnthropicSnapshot(windows, options?.now?.() ?? Date.now(), raw, error);
}

// The usage endpoint reports utilization as a 0-100 percentage. A fraction heuristic would
// misread a genuine 1% as 100%, so values are only clamped.
export function parseAnthropicUsageResponse(data: any, now = Date.now()): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  if (data?.five_hour?.utilization != null) {
    windows.push({ label: "5h", usedPercent: clampPercent(data.five_hour.utilization), resetsIn: data.five_hour.resets_at ? formatResetTime(new Date(data.five_hour.resets_at), now) : undefined, raw: data.five_hour });
  }
  if (data?.seven_day?.utilization != null) {
    windows.push({ label: "Week", usedPercent: clampPercent(data.seven_day.utilization), resetsIn: data.seven_day.resets_at ? formatResetTime(new Date(data.seven_day.resets_at), now) : undefined, raw: data.seven_day });
  }
  return windows;
}

export function resolveAnthropicUsageUrl(modelBaseUrl?: string): string {
  return joinUrlPath(modelBaseUrl?.trim() || DEFAULT_ANTHROPIC_BASE_URL, ANTHROPIC_USAGE_PATH);
}

export async function fetchAnthropicUsage(options: QuotaFetchOptions = {}): Promise<QuotaSnapshot> {
  const token = options.credentials === undefined ? getClaudeToken() : options.credentials?.token;
  if (!token) return snapshot([], options, undefined, "no-auth");
  try {
    const res = await fetchWithTimeout(resolveAnthropicUsageUrl(options.modelBaseUrl), {
      headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
    }, options.timeoutMs, options.fetchImpl);
    if (!res.ok) return snapshot([], options, undefined, `HTTP ${res.status}`);
    const data = (await res.json()) as any;
    return snapshot(parseAnthropicUsageResponse(data, options.now?.() ?? Date.now()), options, data);
  } catch (error) {
    return snapshot([], options, undefined, String(error));
  }
}

export const anthropicQuotaAdapter = {
  id: PROVIDER_ID,
  label: PROVIDER,
  getCredentials: () => {
    const token = getClaudeToken();
    return token ? { token } : undefined;
  },
  fetchUsage: fetchAnthropicUsage,
};
