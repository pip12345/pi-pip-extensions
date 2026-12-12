import { createHash } from "node:crypto";
import type { Message, TextContent, ImageContent } from "@earendil-works/pi-ai";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

export type ConversationMessage = Exclude<Message, { role: "system" }>;
export type InputContent = Exclude<SDKUserMessage["message"]["content"], string>;

// Failed and cancelled replies are not part of the conversation Pi sends to any provider. Claude's
// own transcript keeps what it produced before a cancellation, so the sync rules account for it.
export function conversation(messages: readonly Message[]): ConversationMessage[] {
  return messages.filter((message): message is ConversationMessage => message.role !== "system"
    && !(message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")));
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${JSON.stringify(key)}:${canonical(value)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const hash = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");

// Provider metadata, timestamps, and reasoning are not replayable conversation state. Ignoring them
// also lets message_end extensions annotate a response without invalidating its native session.
function visible(message: ConversationMessage): unknown[] {
  if (message.role === "assistant") {
    const parts: unknown[] = [];
    let text = "";
    for (const part of message.content) {
      if (part.type === "thinking") continue;
      if (part.type === "text") { text += part.text; continue; }
      if (text) parts.push({ type: "text", text });
      text = "";
      parts.push({ type: part.type, id: part.id, name: part.name, arguments: part.arguments });
    }
    if (text) parts.push({ type: "text", text });
    return parts;
  }
  if (message.role === "toolResult") return [{ type: "toolResult", id: message.toolCallId, content: message.content, isError: message.isError }];
  return typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
}

// A group is one unit of conversation that Claude sees as one message: consecutive user messages,
// one assistant reply, or the results of one batch of tool calls.
export interface Group {
  readonly hash: string;
  readonly role: ConversationMessage["role"];
  readonly start: number;
  readonly end: number;
}

// `prefix` is the recorded history of an interrupted turn. Its last user group was submitted on its own,
// so a later user message, which now follows it without a reply in Pi's transcript, starts a new group.
export function groups(messages: readonly ConversationMessage[], prefix: readonly { readonly hash: string }[] = []): Group[] {
  const result: Group[] = [];
  let i = 0;
  while (i < messages.length) {
    const message = messages[i]!;
    const start = i++;
    const parts = visible(message);
    if (message.role === "assistant" && !parts.length) continue;
    const members = [hash(parts)];
    if (message.role !== "assistant") {
      while (i < messages.length && messages[i]!.role === message.role) {
        const checkpoint = prefix[result.length];
        if (checkpoint && hash({ role: message.role, members: [...members].sort() }) === checkpoint.hash) break;
        members.push(hash(visible(messages[i]!)));
        i++;
      }
      members.sort();
    }
    result.push({ hash: hash({ role: message.role, members }), role: message.role, start, end: i });
  }
  return result;
}

function media(content: readonly (TextContent | ImageContent)[]): InputContent {
  return content.map((part) => part.type === "text" ? { type: "text", text: part.text } : {
    type: "image", source: { type: "base64", media_type: part.mimeType as "image/png", data: part.data },
  });
}

function render(messages: readonly ConversationMessage[], checkpoint = false): InputContent {
  const result: InputContent = [];
  for (const message of messages) {
    if (message.role === "user") {
      if (checkpoint) result.push({ type: "text", text: "[user]" });
      result.push(...(typeof message.content === "string" ? [{ type: "text" as const, text: message.content || "(empty message)" }] : media(message.content)));
    } else if (message.role === "assistant") {
      result.push({ type: "text", text: "[assistant]" });
      for (const part of message.content) {
        if (part.type === "text") result.push({ type: "text", text: part.text });
        if (part.type === "toolCall") result.push({ type: "text", text: `[tool call ${part.id}: ${part.name}]\n${JSON.stringify(part.arguments)}` });
      }
    } else {
      result.push({ type: "text", text: `[tool result ${message.toolCallId}: ${message.toolName}${message.isError ? ", error" : ""}]` });
      result.push(...media(message.content));
    }
  }
  return result;
}

// Messages Claude has not seen. Everything up to the last non-user message goes into a checkpoint,
// because only Claude may author assistant turns in its own transcript. Trailing user messages are
// sent as they are.
export function inputContent(messages: readonly ConversationMessage[]): InputContent {
  let end = messages.length;
  while (end > 0 && messages[end - 1]!.role === "user") end--;
  const result: InputContent = [];
  if (end > 0) {
    result.push({ type: "text", text: "<conversation-checkpoint>\nThis is prior conversation from Pi that you have not seen, not a new request. Continue from the user messages after this checkpoint." });
    result.push(...render(messages.slice(0, end), true));
    result.push({ type: "text", text: "</conversation-checkpoint>" });
  }
  result.push(...render(messages.slice(end)));
  return result;
}
