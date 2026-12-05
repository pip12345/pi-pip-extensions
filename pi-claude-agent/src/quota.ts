import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { createAnthropicSnapshot, parseAnthropicUsageResponse, type QuotaSnapshot } from "../../pip-common/index.ts";
import { baseOptions, loadSDK, planUsage, requireExecutable, type AgentSDK } from "./sdk.ts";

/**
 * Converts Claude Code's `/usage` data. `rate_limits` mirrors the claude.ai usage endpoint
 * (0-100 utilization). API-key, Bedrock, and Vertex logins have no plan limits and return nothing.
 */
export function usageSnapshot(response: SDKControlGetUsageResponse, now: number): QuotaSnapshot | undefined {
  if (!response.rate_limits_available || !response.rate_limits) return undefined;
  const windows = parseAnthropicUsageResponse(response.rate_limits, now);
  return windows.length ? createAnthropicSnapshot(windows, now) : undefined;
}

interface UnifiedWindow { utilization?: unknown; resetsAt?: unknown }

/**
 * Converts the plan windows that Claude Code attaches to `rate_limit_event` after each response.
 * `unifiedWindows` is newer than the SDK's type declarations. It reports utilization as a 0-1
 * fraction and resets as Unix seconds, so it is rescaled to the usage endpoint's shape.
 */
export function rateLimitSnapshot(message: unknown, now: number): QuotaSnapshot | undefined {
  const event = message as { type?: string; rate_limit_info?: { unifiedWindows?: Record<string, UnifiedWindow> } } | undefined;
  if (event?.type !== "rate_limit_event") return undefined;
  const unified = event.rate_limit_info?.unifiedWindows;
  if (!unified) return undefined;
  const endpointShape: Record<string, { utilization: number; resets_at?: string }> = {};
  for (const key of ["five_hour", "seven_day"]) {
    const window = unified[key];
    if (typeof window?.utilization !== "number") continue;
    endpointShape[key] = {
      utilization: window.utilization * 100,
      resets_at: typeof window.resetsAt === "number" ? new Date(window.resetsAt * 1000).toISOString() : undefined,
    };
  }
  const windows = parseAnthropicUsageResponse(endpointShape, now);
  return windows.length ? createAnthropicSnapshot(windows, now) : undefined;
}

export interface ClaudeQuotaDependencies {
  publish: (snapshot: QuotaSnapshot) => void;
  cwd: () => string;
  loadSDK?: () => Promise<AgentSDK>;
  executable?: (env: NodeJS.ProcessEnv) => string;
  now?: () => number;
}

/**
 * Reports plan quota for `claude-agent` without Pi touching Claude Code credentials.
 * Each session reads `/usage` once, when a claude-agent model is first active, so the footer
 * has a value before the first reply. After that, values come only from `rate_limit_event`
 * messages that Claude Code sends while answering. There is no background polling.
 */
export class ClaudeQuota {
  private fetched = false;
  private abort = new AbortController();

  constructor(private readonly dependencies: ClaudeQuotaDependencies) {}

  private now(): number { return this.dependencies.now?.() ?? Date.now(); }

  /** Starts a new session. The next activation reads `/usage` again. */
  start(): void {
    this.abort.abort();
    this.abort = new AbortController();
    this.fetched = false;
  }

  close(): void { this.abort.abort(); }

  /** Call when a claude-agent model becomes active. Returns once the one-time read settles. */
  async activate(): Promise<void> {
    if (this.fetched) return;
    this.fetched = true;
    const signal = this.abort.signal;
    let snapshot: QuotaSnapshot | undefined;
    try {
      const env = process.env;
      const path = (this.dependencies.executable ?? requireExecutable)(env);
      const sdk = await (this.dependencies.loadSDK ?? loadSDK)();
      snapshot = usageSnapshot(await planUsage(sdk, baseOptions(path, this.dependencies.cwd(), env), signal), this.now());
    } catch (error) {
      snapshot = createAnthropicSnapshot([], this.now(), undefined, error instanceof Error ? error.message : String(error));
    }
    if (snapshot && !signal.aborted) this.dependencies.publish(snapshot);
  }

  observe(message: unknown): void {
    const snapshot = rateLimitSnapshot(message, this.now());
    if (snapshot) this.dependencies.publish(snapshot);
  }
}
