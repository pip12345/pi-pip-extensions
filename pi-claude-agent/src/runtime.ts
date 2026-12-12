import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  clampThinkingLevel, createAssistantMessageEventStream, getCurrentSystemMessage, getCurrentTools, getSystemMessageText,
  type Api, type AssistantMessage, type AssistantMessageEventStream, type Model,
  type SimpleStreamOptions, type ToolResultMessage, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ToolBridge } from "./bridge.ts";
import { conversation, inputContent, type ConversationMessage, type InputContent } from "./history.ts";
import { baseOptions, bounded, IDLE_MS, loadSDK, requireExecutable, type AgentSDK } from "./sdk.ts";
import type { QuotaTracker } from "./quota.ts";
import { ClaudeSession } from "./session.ts";
import { claudeSessionFiles, fileRecords, RECORD_MAX_AGE_MS, type ClaudeSessionFiles, type RecordStore, type StoredRecord } from "./store.ts";
import { boundary, checkpoints, decide } from "./sync.ts";
import { emptyUsage, StreamConverter } from "./stream.ts";

interface Live {
  session: ClaudeSession;
  // Settings that need a new process to change. The model changes on the running one.
  launch: string;
  model: string;
  /** Claude's saved session, or undefined when this process does not persist one. */
  sessionID?: string;
  /** Tool calls of a parked turn, waiting for Pi's results. */
  waiting: string[];
}

interface Entry {
  queue: Promise<void>;
  live?: Live;
  /** Undefined until read from the store. Null when there is no usable record. */
  record?: StoredRecord | null;
  timer?: ReturnType<typeof setTimeout>;
  active: boolean;
  pending: number;
  abort: AbortController;
}

// Claude Code's preset already tells Claude who it is. Pi's preamble ("You are a
// coding assistant running inside pi...") would add a second, conflicting identity,
// so only Pi's other sections (tools, rules, skills, extension instructions) are
// appended. A prompt forced by an extension has no sections and is passed whole.
export function piInstructions(messages: TranscriptContext["messages"]): string {
  const current = getCurrentSystemMessage(messages);
  if (!current) return "";
  const { preamble: _preamble, ...sections } = current.sections ?? {};
  return getSystemMessageText({ ...current, sections });
}

export interface RuntimeDependencies {
  loadSDK?: () => Promise<AgentSDK>;
  executable?: (env: NodeJS.ProcessEnv) => string;
  cwd?: () => string;
  idleMs?: number;
  quota?: QuotaTracker;
  records?: RecordStore;
  sessions?: ClaudeSessionFiles;
}

// How a request maps onto Claude Code's sessions:
// - A chat turn (a Pi session ID, prompt caching not turned off) keeps one Claude Code process per Pi
//   session, and Claude Code saves its session to disk. A record links Pi's transcript to that saved
//   session, so the conversation resumes natively after idle timeouts, reloads, restarts and launch
//   changes, and a history edit continues from a copy (fork) of the saved session.
// - Any other request (compaction, summaries, one-off completions) runs in a throwaway process that
//   saves nothing and never touches a chat's process or record.
export class ClaudeRuntime {
  private readonly entries = new Map<string, Entry>();
  private readonly records: RecordStore;
  private readonly sessions: ClaudeSessionFiles;
  private pruned = false;
  private cwd: string;
  constructor(private readonly dependencies: RuntimeDependencies = {}) {
    this.cwd = dependencies.cwd?.() ?? process.cwd();
    this.records = dependencies.records ?? fileRecords();
    this.sessions = dependencies.sessions ?? claudeSessionFiles();
  }
  setCwd(cwd: string): void { this.cwd = cwd; }

  // Stops the process. The record and Claude's saved session stay, so the next request resumes them.
  private async stop(entry: Entry): Promise<void> {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    const session = entry.live?.session;
    entry.live = undefined;
    await session?.stop();
  }

  private armIdle(key: string, entry: Entry): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (entry.active || entry.pending) return;
      void this.stop(entry).finally(() => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      }).catch(() => {});
    }, this.dependencies.idleMs ?? IDLE_MS);
    entry.timer.unref();
  }

  idle(): void {
    for (const [key, entry] of this.entries) if (!entry.active) this.armIdle(key, entry);
  }

  async close(): Promise<void> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) entry.abort.abort(new Error("Claude Agent session was closed."));
    await Promise.all(entries.map((entry) => this.stop(entry)));
  }

  // Claude Code's session helpers read CLAUDE_CONFIG_DIR from this process. Sessions saved under
  // another folder can be resumed by Claude Code but not found, copied or deleted from here.
  private reachable(configDir: string): boolean { return configDir === (process.env.CLAUDE_CONFIG_DIR ?? ""); }

  // A record owns exactly one saved Claude session. A replaced one is never resumed again.
  private discard(record: StoredRecord): void {
    if (record.claudeSessionID && this.reachable(record.configDir)) void this.sessions.remove(record.claudeSessionID, record.cwd).catch(() => {});
  }

  private save(key: string, entry: Entry, record: StoredRecord): void {
    entry.record = record;
    // The in-memory record still serves this process when the file cannot be written.
    void this.records.set(key, record).catch(() => {});
  }

  // Copies Claude's saved session up to the last point that Pi's edited transcript still shares with it.
  private async branch(messages: ConversationMessage[], source: StoredRecord): Promise<{ record: StoredRecord; start: number } | undefined> {
    const point = boundary(messages, source);
    if (!point) return undefined;
    try {
      const fork = await this.sessions.fork(source.claudeSessionID, point.messageID, source.cwd);
      if (!fork) return undefined;
      const history = point.history.map((checkpoint) => ({
        hash: checkpoint.hash,
        claudeMessageID: checkpoint.claudeMessageID ? fork.messages.get(checkpoint.claudeMessageID) : undefined,
      }));
      return { record: { claudeSessionID: fork.sessionID, history, configDir: source.configDir, cwd: source.cwd }, start: point.start };
    } catch {
      return undefined;
    }
  }

  stream(model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions = {}): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    const output: AssistantMessage = {
      role: "assistant", provider: model.provider, model: model.id, api: model.api,
      content: [], stopReason: "pending", usage: emptyUsage(), timestamp: Date.now(),
    };
    void this.run(model, context, options, stream, output);
    return stream;
  }

  private async run(model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions,
    stream: AssistantMessageEventStream, output: AssistantMessage): Promise<void> {
    // Pi marks one-off requests that share the chat's session ID, such as compaction summaries, by turning off
    // prompt caching. They must not replace the chat's native session.
    const chat = options.sessionId && options.cacheRetention !== "none" ? options.sessionId : undefined;
    const key = chat ?? randomUUID();
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { queue: Promise.resolve(), active: false, pending: 0, abort: new AbortController() };
      this.entries.set(key, entry);
    }
    entry.pending++;
    options = { ...options, signal: options.signal ? AbortSignal.any([options.signal, entry.abort.signal]) : entry.abort.signal };
    const previous = entry.queue;
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    // A cancelled waiter must not let the next request overtake the request still holding the session.
    entry.queue = previous.then(() => gate);
    let converter: StreamConverter | undefined;
    let acquired = false;
    // Set once input reaches Claude. From then on, a failure leaves Claude holding part of a turn.
    let sent: { live: Live; messages: ConversationMessage[]; userID?: string; toolMessages: Map<string, string>; configDir: string } | undefined;
    try {
      await bounded(previous, options.signal, 10 * 60_000);
      options.signal?.throwIfAborted();
      acquired = true;
      entry.active = true;
      clearTimeout(entry.timer);
      if (options.fetch) throw new Error("Claude Agent cannot use a custom fetch implementation. Claude Code owns the HTTP transport.");
      if (options.deferred) throw new Error("Claude Agent does not support deferred requests.");
      const env = { ...process.env, ...options.env };
      if (options.apiKey) env.ANTHROPIC_API_KEY = options.apiKey;
      if (model.baseUrl && model.baseUrl !== "https://api.anthropic.com") env.ANTHROPIC_BASE_URL = model.baseUrl;
      const headers = Object.entries(options.headers ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string");
      if (headers.length) env.ANTHROPIC_CUSTOM_HEADERS = [env.ANTHROPIC_CUSTOM_HEADERS, ...headers.map(([key, value]) => `${key}: ${value}`)].filter(Boolean).join("\n");
      const path = (this.dependencies.executable ?? requireExecutable)(env);
      const tools = options.toolChoice === "none" ? [] : getCurrentTools(context.messages);
      const thinking = !options.reasoning && model.thinkingLevelMap?.off === "off"
        ? { type: "disabled" as const } : { type: "adaptive" as const, display: "summarized" as const };
      const level = options.reasoning ? clampThinkingLevel(model, options.reasoning) : "off";
      const effort = level === "off" ? undefined : model.thinkingLevelMap?.[level] ?? undefined;
      if (effort && !["low", "medium", "high", "xhigh", "max"].includes(effort)) throw new Error(`Unsupported Claude effort: ${effort}`);
      const system = {
        type: "preset" as const, preset: "claude_code" as const, snapshot: false,
        append: `<runtime_info>You are running in Pi through the Claude Code harness. Mention this only when asked.</runtime_info>\n\n${piInstructions(context.messages)}`,
      };
      const launchOptions: Options = {
        ...baseOptions(path, this.cwd, env),
        model: model.id,
        thinking,
        effort: effort as Options["effort"],
        systemPrompt: system,
        ...(options.maxTokens ? { env: { ...baseOptions(path, this.cwd, env).env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(options.maxTokens) } } : {}),
      };
      // This is a logical SDK request, not the private HTTP payload produced by Claude Code.
      // HTTP response/header hooks cannot run because the SDK owns that transport.
      const payload = { model: model.id, systemPrompt: system, messages: context.messages.filter((message) => message.role !== "system"), tools, effort, maxTokens: options.maxTokens };
      // Hooks may return an equal copy (hosts that pass hook results across a process boundary always do),
      // so compare content, ignoring key order and undefined fields. Any real change is still rejected.
      const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value) ?? "null");
      const originalPayload = plain(payload);
      const replacement = await options.onPayload?.(payload, model);
      if ((replacement !== undefined && !isDeepStrictEqual(plain(replacement), originalPayload)) || !isDeepStrictEqual(plain(payload), originalPayload)) throw new Error("Claude Agent does not support replacing SDK request payloads. Change the transcript or provider environment instead.");
      const launch = JSON.stringify([path, this.cwd, launchOptions.env, system, thinking, effort, tools]);
      const messages = conversation(context.messages);
      const configDir = env.CLAUDE_CONFIG_DIR ?? "";
      const persist = !!chat && this.reachable(configDir);
      if (persist && !this.pruned) {
        this.pruned = true;
        void this.records.prune(RECORD_MAX_AGE_MS, async (record) => {
          if (!this.reachable(record.configDir)) throw new Error("Saved under another Claude config folder.");
          await this.sessions.remove(record.claudeSessionID, record.cwd);
        }).catch(() => {});
      }

      // A launch change restarts the process, except while a parked tool turn waits for Pi: stopping it would make
      // Claude Code record the waiting calls as refused. That turn finishes on the old launch first.
      if (entry.live && (entry.live.session.stopped || (entry.live.launch !== launch && !entry.live.waiting.length))) await this.stop(entry);

      let start = 0;
      if (chat) {
        if (entry.record === undefined) entry.record = persist ? await this.records.get(chat) ?? null : null;
        const previous = entry.record ?? undefined;
        const record = previous && previous.cwd === this.cwd && previous.configDir === configDir ? previous : undefined;
        const decision = decide(messages, record);
        if (decision.kind === "fresh" || decision.kind === "changed") {
          await this.stop(entry);
          entry.record = null;
          const forked = decision.kind === "changed" && record && persist ? await this.branch(messages, record) : undefined;
          if (forked) { entry.record = forked.record; start = forked.start; }
          if (previous) this.discard(previous);
        } else {
          start = decision.start;
          // Without a process, the record is useful only if Claude Code can resume its saved session.
          if (!entry.live && !(persist && record && await this.sessions.exists(record.claudeSessionID, this.cwd).catch(() => false))) {
            entry.record = null;
            start = 0;
          }
        }
      }

      // Pi's results for a parked tool turn continue that turn. Anything else ends it first.
      let results: ToolResultMessage[] | undefined;
      let end = start;
      const parked = entry.live?.waiting ?? [];
      if (entry.live && parked.length) {
        let stop = start;
        while (stop < messages.length && messages[stop]!.role === "toolResult") stop++;
        const byID = new Map((messages.slice(start, stop) as ToolResultMessage[]).map((result) => [result.toolCallId, result]));
        if (entry.live.session.running && stop - start === parked.length && parked.every((id) => byID.has(id))) {
          results = parked.map((id) => byID.get(id)!);
          end = stop;
        } else await entry.live.session.interrupt();
        entry.live.waiting = [];
        // The parked turn kept an outdated launch alive. Claude's session already holds that turn's reply.
        if (!results && entry.live.launch !== launch) await this.stop(entry);
      }

      if (!entry.live) {
        const sdk = await (this.dependencies.loadSDK ?? loadSDK)();
        options.signal?.throwIfAborted();
        const bridge = new ToolBridge(tools);
        const resume = persist ? entry.record?.claudeSessionID : undefined;
        const sessionID = persist ? resume ?? randomUUID() : undefined;
        try {
          launchOptions.hooks = bridge.hooks;
          launchOptions.mcpServers = tools.length ? { pi: await bridge.server() } : {};
          launchOptions.persistSession = persist;
          if (resume) launchOptions.resume = resume;
          else if (sessionID) launchOptions.sessionId = sessionID;
          options.signal?.throwIfAborted();
          entry.live = { session: new ClaudeSession(sdk, launchOptions, bridge), launch, model: model.id, sessionID, waiting: [] };
          await bounded(entry.live.session.ready, options.signal);
        } catch (error) { await bridge.close(); throw error; }
        // Runs beside the turn and never delays it.
        const started = entry.live.session;
        void this.dependencies.quota?.refresh(() => started.usage());
      } else if (entry.live.model !== model.id) {
        // Before sending input or releasing parked results, so the next inference uses the new model.
        await entry.live.session.setModel(model.id, options.signal);
        entry.live.model = model.id;
      }
      const live = entry.live;
      const session = live.session;
      const costModel = !env.ANTHROPIC_BASE_URL && session.account?.apiProvider === "firstParty" && session.account.apiKeySource
        ? model : { ...model, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      converter = new StreamConverter(output, stream, costModel, session.bridge);
      output.providerThinkingLevel = effort;
      stream.push({ type: "start", partial: output });

      const unseen = messages.slice(results ? end : start);
      let content: InputContent = inputContent(unseen);
      // A request with nothing new still needs input to start a Claude turn.
      if (!content.length && !results) content = [{ type: "text", text: "Continue the conversation." }];
      const userID = content.length ? randomUUID() : undefined;
      const toolMessages = new Map<string, string>();
      sent = { live, messages, userID, toolMessages, configDir };
      if (results) session.continue(results, content.length ? content : undefined, userID);
      else session.begin(content, userID);
      let replyID: string | undefined;
      const outcome = await session.readStep(async (message) => {
        await options.onProviderStreamEvent?.(message, model);
        if (message.type === "rate_limit_event") this.dependencies.quota?.rateLimit(message.rate_limit_info);
        replyID = claudeIDs(message, toolMessages) ?? replyID;
        converter!.accept(message);
        return converter!.hasTools;
      }, options.signal);
      options.signal?.throwIfAborted();
      converter.closeBlocks();
      if (outcome === "stop" && converter.hasTools) throw new Error("Claude ended its turn before accepting Pi's tool results.");
      output.stopReason = outcome === "tools" ? "toolUse" : converter.length ? "length" : "stop";
      live.waiting = output.content.filter((part) => part.type === "toolCall").map((part) => part.id);
      if (chat) {
        const history = checkpoints({ messages, previous: entry.record ?? undefined, userID, reply: output, replyID, toolMessages });
        if (live.sessionID) this.save(chat, entry, { claudeSessionID: live.sessionID, history, configDir, cwd: this.cwd });
        else entry.record = { claudeSessionID: "", history, configDir, cwd: this.cwd };
      }
      sent = undefined;
      stream.push({ type: "done", reason: output.stopReason, message: output });
    } catch (error) {
      converter?.closeBlocks();
      if (sent && chat) {
        // Keep the process and Claude's session: Claude ends the turn and records its partial reply.
        // The record ends at the input Claude received, so the next request neither repeats it nor
        // replays Pi's copy of the partial reply.
        const { live, messages, userID, toolMessages, configDir } = sent;
        live.waiting = [];
        await live.session.interrupt().catch(() => this.stop(entry!));
        if (live.session.stopped && entry.live === live) await this.stop(entry);
        const history = checkpoints({ messages, previous: entry.record ?? undefined, userID, toolMessages });
        const record = { claudeSessionID: live.sessionID ?? "", history, interrupted: true, configDir, cwd: this.cwd };
        if (live.sessionID) this.save(chat, entry, record);
        else entry.record = entry.live === live ? record : null;
      } else if (acquired) await this.stop(entry).catch(() => {});
      output.stopReason = options.signal?.aborted ? "aborted" : "error";
      output.errorMessage = error instanceof Error ? error.message : String(error);
      stream.push({ type: "error", reason: output.stopReason, error: output });
    } finally {
      entry.pending--;
      if (acquired) {
        entry.active = false;
        if (!chat) {
          await this.stop(entry).catch(() => {});
          if (this.entries.get(key) === entry) this.entries.delete(key);
        } else if (!entry.live?.waiting.length && !entry.pending && !entry.abort.signal.aborted) this.armIdle(key, entry);
      }
      release();
      stream.end();
    }
  }
}

// Claude's message IDs, which become fork points: the reply's last message, and the message that
// carried each tool result into Claude's transcript.
function claudeIDs(message: SDKMessage, toolMessages: Map<string, string>): string | undefined {
  if (message.type === "assistant" && message.parent_tool_use_id === null && !message.error) return message.uuid;
  if (message.type === "user" && message.parent_tool_use_id === null && message.uuid && Array.isArray(message.message.content)) {
    for (const part of message.message.content) if (part.type === "tool_result") toolMessages.set(part.tool_use_id, message.uuid);
  }
  return undefined;
}
