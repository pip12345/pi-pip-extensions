import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import {
  CLAUDE_AGENT_QUOTA_KINDS, claudeAgentQuotaCurrent,
  type ClaudeAgentQuotaKind as Kind, type ClaudeAgentQuotaSnapshot as QuotaSnapshot, type ClaudeAgentQuotaWindow,
} from "../../pip-common/index.ts";
import { bounded } from "./sdk.ts";

interface Window {
  utilization: number;
  known: boolean;
  status: string;
  overage: boolean;
  reset?: number;
  observed: number;
}

const isKind = (value: unknown): value is Kind => CLAUDE_AGENT_QUOTA_KINDS.includes(value as Kind);

// Claude Code sends this beside the documented fields of SDKRateLimitInfo. It carries every
// window's utilization, while the top-level fields describe one window and may lack a percentage.
type RateLimitInfo = SDKRateLimitInfo & {
  unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number; status?: string }>;
};

// Quotas are observations of what Claude Code reported, never estimates from token usage.
export class QuotaTracker {
  private readonly windows = new Map<Kind, Window>();

  constructor(private readonly publish: (snapshot: QuotaSnapshot) => void, private readonly now = () => Date.now()) {}

  // A window is kept only when it says something: a percentage, a reset time, or a rejection.
  private store(kind: Kind, window: Window): void {
    if (window.known || window.reset !== undefined || window.status === "rejected") this.windows.set(kind, window);
  }

  // A rejection can arrive without a percentage, so windows the event does not mention stay as they were.
  rateLimit(info: RateLimitInfo): void {
    const observed = this.now();
    const overage = info.isUsingOverage === true;
    const record = (kind: unknown, utilization: unknown, resetsAt: unknown, status: unknown) => {
      if (!isKind(kind)) return;
      const known = typeof utilization === "number" && utilization >= 0 && utilization <= 1;
      const reset = typeof resetsAt === "number" && resetsAt > 0 && resetsAt < 1e11 ? resetsAt * 1000 : undefined;
      this.store(kind, { utilization: known ? utilization : 0, known, status: typeof status === "string" ? status : "", overage, reset, observed });
    };
    record(info.rateLimitType, info.utilization, info.resetsAt, info.status);
    for (const [kind, window] of Object.entries(info.unifiedWindows ?? {})) {
      record(kind, window?.utilization, window?.resetsAt, window?.status);
    }
    this.emit();
  }

  // Reads Claude Code's /usage data through an SDK method that Anthropic marks unstable. It only adds
  // to the event observations, so any failure, timeout or missing method leaves the snapshot unchanged.
  async refresh(read: () => Promise<SDKControlGetUsageResponse | undefined> | undefined, signal?: AbortSignal): Promise<void> {
    try {
      const pending = read();
      if (!pending) return;
      const usage = await bounded(pending, signal, 10_000);
      if (!usage) return;
      if (!usage.rate_limits_available) { this.clear(); return; }
      const observed = this.now();
      for (const kind of ["five_hour", "seven_day"] as const) {
        const window = usage.rate_limits?.[kind];
        if (!window) continue;
        const percent = window.utilization;
        const known = typeof percent === "number" && percent >= 0 && percent <= 100;
        const parsed = window.resets_at ? Date.parse(window.resets_at) : NaN;
        const previous = this.windows.get(kind);
        // The usage answer has no per-window status or overage flag. Keep what the last event said.
        this.store(kind, {
          utilization: known ? percent / 100 : 0, known,
          status: known ? "" : previous?.status ?? "",
          overage: previous?.overage ?? false,
          reset: Number.isFinite(parsed) ? parsed : undefined,
          observed,
        });
      }
      this.emit();
    } catch {
      // Unstable API: no data is the correct answer to any failure.
    }
  }

  clear(): void {
    const had = this.windows.size > 0;
    this.windows.clear();
    if (had) this.emit();
  }

  snapshot(): QuotaSnapshot {
    const now = this.now();
    const windows: ClaudeAgentQuotaWindow[] = [];
    for (const kind of CLAUDE_AGENT_QUOTA_KINDS) {
      const window = this.windows.get(kind);
      if (!window) continue;
      const json: ClaudeAgentQuotaWindow = {
        kind, utilization: window.utilization, known: window.known, status: window.status, overage: window.overage,
        ...(window.reset !== undefined ? { reset: new Date(window.reset).toISOString() } : {}),
        observed: new Date(window.observed).toISOString(),
      };
      if (claudeAgentQuotaCurrent(json, now)) windows.push(json);
    }
    return { windows };
  }

  status(): string {
    const lines = this.snapshot().windows.map((window) => {
      const parts = [`${window.kind}:`];
      if (window.status) parts.push(window.status);
      if (window.known) parts.push(`${Math.round(window.utilization * 100)}% used`);
      if (window.reset) parts.push(`resets ${window.reset}`);
      if (window.overage) parts.push("(extra usage)");
      return parts.join(" ");
    });
    return lines.length ? lines.join("\n") : "No recent Claude Code quota data.";
  }

  private emit(): void {
    try { this.publish(this.snapshot()); } catch { /* the footer is optional; a failed emit must not fail a request */ }
  }
}
