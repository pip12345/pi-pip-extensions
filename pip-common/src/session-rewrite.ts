import { readFileSync, rmSync } from "node:fs";
import {
  backupSessionText,
  cleanupBackups,
  parseSessionText,
  replaceSessionTextIfUnchanged,
  serializeSessionRecords,
  type BackupCleanupOptions,
  type ParsedSessionFile,
  type SessionRecord,
} from "./session-file.ts";

// Pip commands that rewrite the current session file (tree-edit, undo and redo) go through
// rewriteSession, so these rules hold for all of them:
//
// - The file is replaced only while it still holds exactly the bytes the command read, and while the live
//   session is still on the leaf it was on. Otherwise entries added in between, such as a turn started by a
//   background subagent result while the tree editor was open, would be silently dropped.
// - The backup holds exactly those bytes.
// - Pi then has to switch to the rewritten file. If the switch is cancelled or fails before the replacement
//   session is bound, the old session stays active in memory and keeps appending to the file. The file is
//   put back so that its history still matches that session.

export interface SessionSnapshot {
  path: string;
  text: string;
  file: ParsedSessionFile;
  leafId: string | null;
}

export class SessionChangedError extends Error {
  constructor() {
    super("The session changed after it was read, so nothing was saved.");
    this.name = "SessionChangedError";
  }
}

/** Reads the session file once. Pass the live session's current leaf. */
export function readSessionSnapshot(path: string, leafId: string | null): SessionSnapshot {
  const text = readFileSync(path, "utf8");
  return { path, text, file: parseSessionText(text), leafId };
}

export interface SessionRewriteContext {
  sessionManager: { getLeafId?: () => string | null | undefined };
  switchSession: (path: string, options: { withSession: (ctx: any) => Promise<void> }) => Promise<unknown>;
}

export interface SessionRewriteOptions {
  /** Short label used in the backup file name, such as "undo". */
  reason: string;
  backupDir: string;
  cleanup?: BackupCleanupOptions;
  /** Runs against the replacement session once Pi has bound it. Receives the backup path. */
  withSession?: (ctx: any, backup: string) => Promise<void> | void;
}

/**
 * Replaces the session file read into `snapshot` with `records` and switches Pi to it.
 * Throws SessionChangedError, without writing anything, when the session changed since the snapshot.
 * Throws when the switch does not happen. The file is restored first unless it changed again meanwhile.
 */
export async function rewriteSession(ctx: SessionRewriteContext, snapshot: SessionSnapshot, records: SessionRecord[], options: SessionRewriteOptions): Promise<{ backup: string }> {
  if ((ctx.sessionManager.getLeafId?.() ?? null) !== snapshot.leafId) throw new SessionChangedError();
  const next = serializeSessionRecords(records);
  const backup = backupSessionText(snapshot.path, snapshot.text, options.reason, { backupDir: options.backupDir });
  if (!replaceSessionTextIfUnchanged(snapshot.path, snapshot.text, next)) {
    rmSync(backup, { force: true });
    throw new SessionChangedError();
  }
  cleanupBackups(options.backupDir, options.cleanup);

  // Pi calls withSession only after it has torn down the old session and bound the replacement, so this
  // flag tells whether the old session can still be writing to the file.
  let bound = false;
  let failure: unknown;
  try {
    await ctx.switchSession(snapshot.path, {
      withSession: async (replacement) => {
        bound = true;
        await options.withSession?.(replacement, backup);
      },
    });
  } catch (error) {
    if (bound) throw error;
    failure = error;
  }
  if (bound) return { backup };

  const restored = replaceSessionTextIfUnchanged(snapshot.path, next, snapshot.text);
  const cause = failure === undefined ? "The session switch was cancelled" : failure instanceof Error ? failure.message : String(failure);
  throw new Error(restored
    ? `${cause}. The session file was restored.`
    : `${cause}. The session file changed again and was not restored. The original is in ${backup}.`);
}
