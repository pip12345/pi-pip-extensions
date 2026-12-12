import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipPath } from "../../pip-common/index.ts";
import type { SyncRecord } from "./sync.ts";

// Saved sessions and records are deleted after this long without use. Only sessions this extension
// created are listed in its records, so Claude sessions started elsewhere are never touched.
export const RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60_000;

export interface StoredRecord extends SyncRecord {
  /** Pi's working directory, which also locates the saved session under Claude Code's projects folder. */
  readonly cwd: string;
}

export interface RecordStore {
  get(key: string): Promise<StoredRecord | undefined>;
  set(key: string, record: StoredRecord): Promise<void>;
  /** Deletes records unused for `maxAgeMs`, after `remove` has deleted their Claude sessions. */
  prune(maxAgeMs: number, remove: (record: StoredRecord) => Promise<void>): Promise<void>;
}

function valid(value: unknown): value is StoredRecord {
  const record = value as Partial<StoredRecord> | null;
  return !!record && typeof record.claudeSessionID === "string" && typeof record.cwd === "string" && typeof record.configDir === "string"
    && Array.isArray(record.history) && record.history.every((entry) => typeof entry?.hash === "string"
      && (entry.claudeMessageID === undefined || typeof entry.claudeMessageID === "string"));
}

export function fileRecords(directory = pipPath("claude-agent", "sessions")): RecordStore {
  // Pi session IDs are not guaranteed to be safe file names.
  const path = (key: string) => join(directory, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`);
  const read = async (file: string) => {
    try {
      const record: unknown = JSON.parse(await readFile(file, "utf8"));
      return valid(record) ? record : undefined;
    } catch { return undefined; }
  };
  return {
    get: (key) => read(path(key)),
    async set(key, record) {
      await mkdir(directory, { recursive: true });
      // A crash mid-write must not leave a truncated record that silently disables resume.
      const temporary = join(directory, `.${randomUUID()}.tmp`);
      await writeFile(temporary, JSON.stringify(record));
      await rename(temporary, path(key));
    },
    async prune(maxAgeMs, remove) {
      const names = await readdir(directory).catch(() => [] as string[]);
      for (const name of names.filter((name) => name.endsWith(".json"))) {
        const file = join(directory, name);
        try {
          if (Date.now() - (await stat(file)).mtimeMs < maxAgeMs) continue;
          const record = await read(file);
          if (record) await remove(record);
          await unlink(file);
        } catch { /* Kept for the next pass. */ }
      }
    },
  };
}

export function memoryRecords(): RecordStore & { records: Map<string, StoredRecord> } {
  const records = new Map<string, StoredRecord>();
  return {
    records,
    get: async (key) => records.get(key),
    set: async (key, record) => { records.set(key, record); },
    prune: async () => {},
  };
}

// Claude Code's saved sessions. The SDK helpers read CLAUDE_CONFIG_DIR from this process, so callers use
// them only for sessions saved under the same folder.
export interface ClaudeSessionFiles {
  exists(sessionID: string, cwd: string): Promise<boolean>;
  /** Copies the session up to and including `messageID`. Maps each copied message UUID to its new UUID. */
  fork(sessionID: string, messageID: string, cwd: string): Promise<{ sessionID: string; messages: ReadonlyMap<string, string> } | undefined>;
  remove(sessionID: string, cwd: string): Promise<void>;
}

type SessionHelpers = Pick<typeof import("@anthropic-ai/claude-agent-sdk"), "deleteSession" | "forkSession" | "getSessionMessages">;
// The SDK's core entry, which the runtime uses, does not export the session helpers.
const loadHelpers = (): Promise<SessionHelpers> => import("@anthropic-ai/claude-agent-sdk");

export function claudeSessionFiles(load: () => Promise<SessionHelpers> = loadHelpers): ClaudeSessionFiles {
  return {
    async exists(sessionID, cwd) {
      const { getSessionMessages } = await load();
      return (await getSessionMessages(sessionID, { dir: cwd, limit: 1 })).length > 0;
    },
    // The SDK gives forked messages fresh UUIDs. The copied prefix is verified before checkpoints are mapped onto it.
    async fork(sessionID, messageID, cwd) {
      const { deleteSession, forkSession, getSessionMessages } = await load();
      const source = await getSessionMessages(sessionID, { dir: cwd });
      const end = source.findIndex((message) => message.uuid === messageID);
      if (end < 0) return undefined;
      const fork = await forkSession(sessionID, { dir: cwd, upToMessageId: messageID });
      try {
        const copied = await getSessionMessages(fork.sessionId, { dir: cwd });
        if (copied.length !== end + 1) throw new Error("Claude fork did not preserve the requested history boundary.");
        const messages = new Map<string, string>();
        copied.forEach((after, i) => {
          const before = source[i]!;
          if (before.type !== after.type || JSON.stringify(before.message) !== JSON.stringify(after.message)) throw new Error("Claude fork changed the copied conversation.");
          messages.set(before.uuid, after.uuid);
        });
        return { sessionID: fork.sessionId, messages };
      } catch (error) {
        await deleteSession(fork.sessionId, { dir: cwd }).catch(() => {});
        throw error;
      }
    },
    async remove(sessionID, cwd) {
      const { deleteSession } = await load();
      await deleteSession(sessionID, { dir: cwd });
    },
  };
}
