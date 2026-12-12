import type { QuotaSnapshot, QuotaWindow } from "./types.ts";
import { clampPercent, formatResetTime } from "./util.ts";

// pi-claude-agent publishes Claude Code's plan limits on this event-bus channel, and pi-pip-footer
// shows them. Claude Code reports the limits itself, so no Pi code reads Claude Code's credentials.
// PiG's footer reads the same channel and decodes this JSON into Go time.Time fields, so the shape
// must stay compatible with QuotaSnapshot in PiG's internal/pip/quota.go.
export const CLAUDE_AGENT_QUOTA_CHANNEL = "pip-claude-agent:quota";

export const CLAUDE_AGENT_QUOTA_KINDS = ["five_hour", "seven_day", "seven_day_overage_included"] as const;
export type ClaudeAgentQuotaKind = typeof CLAUDE_AGENT_QUOTA_KINDS[number];

// Observations older than this are not shown, because Claude Code reports limits only during turns
// and an idle session would otherwise keep displaying an outdated percentage.
export const CLAUDE_AGENT_QUOTA_STALE_MS = 30 * 60_000;

export interface ClaudeAgentQuotaWindow {
  kind: ClaudeAgentQuotaKind;
  /** Fraction from 0 to 1. Meaningful only when `known` is true. */
  utilization: number;
  known: boolean;
  /** Claude Code's window status, such as "allowed" or "rejected". Empty when not reported. */
  status: string;
  overage: boolean;
  /** RFC 3339. Absent when unknown. */
  reset?: string;
  /** RFC 3339. */
  observed: string;
}

/** A complete set. An empty list clears earlier observations. */
export interface ClaudeAgentQuotaSnapshot {
  windows: ClaudeAgentQuotaWindow[];
}

/** True while a window is recent and its reset time has not passed. */
export function claudeAgentQuotaCurrent(window: Pick<ClaudeAgentQuotaWindow, "observed" | "reset">, now = Date.now()): boolean {
  const observed = Date.parse(window.observed);
  const reset = window.reset === undefined ? undefined : Date.parse(window.reset);
  return Number.isFinite(observed) && now - observed < CLAUDE_AGENT_QUOTA_STALE_MS && (reset === undefined || !Number.isFinite(reset) || now < reset);
}

const LABELS: Record<ClaudeAgentQuotaKind, string> = { five_hour: "5h", seven_day: "Week", seven_day_overage_included: "extra" };

/** Converts a published snapshot into the footer's quota format, keeping only current windows. */
export function claudeAgentQuotaToSnapshot(data: unknown, now = Date.now()): QuotaSnapshot {
  const windows: QuotaWindow[] = [];
  const list = (data as { windows?: unknown } | null)?.windows;
  for (const raw of Array.isArray(list) ? list : []) {
    const window = raw as Partial<ClaudeAgentQuotaWindow> | null;
    if (!window || !CLAUDE_AGENT_QUOTA_KINDS.includes(window.kind as ClaudeAgentQuotaKind) || typeof window.observed !== "string") continue;
    if (!claudeAgentQuotaCurrent({ observed: window.observed, reset: typeof window.reset === "string" ? window.reset : undefined }, now)) continue;
    // A rejection without a percentage means the limit is reached. Any other unknown value has nothing to show.
    let usedPercent: number;
    if (window.known === true && typeof window.utilization === "number") usedPercent = clampPercent(window.utilization * 100);
    else if (window.status === "rejected") usedPercent = 100;
    else continue;
    const reset = typeof window.reset === "string" ? new Date(window.reset) : undefined;
    windows.push({ label: LABELS[window.kind as ClaudeAgentQuotaKind], usedPercent, resetsIn: reset ? formatResetTime(reset, now) : undefined, raw: window });
  }
  return { provider: "Claude", providerId: "anthropic", windows, fetchedAt: now };
}
