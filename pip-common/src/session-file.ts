import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { ensurePipSubdir } from "./paths.ts";

export type SessionHeader = { type: "session"; [key: string]: any };
export type SessionEntry = { type: string; id: string; parentId?: string | null; parent?: string | null; [key: string]: any };
export type SessionRecord = SessionHeader | SessionEntry | Record<string, any>;

export interface ParsedSessionFile {
  header: SessionHeader;
  entries: SessionEntry[];
  raw: SessionRecord[];
}

export interface BackupCleanupOptions {
  keepBackups?: number;
  maxAgeDays?: number | "never";
  now?: number;
}

export function isSessionEntry(record: SessionRecord): record is SessionEntry {
  return record.type !== "session" && typeof (record as any).id === "string";
}

export function parseSessionFile(path: string): ParsedSessionFile {
  return parseSessionText(readFileSync(path, "utf8"));
}

export function parseSessionText(text: string): ParsedSessionFile {
  const raw = text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line)) as SessionRecord[];
  const header = raw.find((record) => record.type === "session") as SessionHeader | undefined;
  if (!header) throw new Error("Session file has no header");
  return { header, entries: raw.filter(isSessionEntry), raw };
}

export function serializeSessionRecords(records: SessionRecord[]): string {
  return records.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

export function serializeSessionFile(file: Pick<ParsedSessionFile, "header" | "entries">): string {
  return serializeSessionRecords([file.header, ...file.entries]);
}

export function writeSessionRecordsAtomic(path: string, records: SessionRecord[]): void {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
  try {
    writeFileSync(tmp, serializeSessionRecords(records), { mode });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Replaces the file with `next` only while it still holds exactly `expected`, and returns whether it did.
 * The comparison runs after the new content is staged, so the unguarded window is only the final rename.
 */
export function replaceSessionTextIfUnchanged(path: string, expected: string, next: string): boolean {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, next, { mode: statSync(path).mode & 0o777 });
    if (readFileSync(path, "utf8") !== expected) return false;
    renameSync(tmp, path);
    return true;
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function writeSessionFileAtomic(path: string, file: Pick<ParsedSessionFile, "header" | "entries">): void {
  writeSessionRecordsAtomic(path, [file.header, ...file.entries]);
}

export function hashSessionRecords(records: SessionRecord[]): string {
  return createHash("sha256").update(serializeSessionRecords(records)).digest("hex");
}

export function hashSessionFile(file: Pick<ParsedSessionFile, "header" | "entries">): string {
  return hashSessionRecords([file.header, ...file.entries]);
}

function timestampForBackup(now = Date.now()): string {
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, "0")}`;
}

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, "-").slice(0, 80) || "session";
}

function newBackupPath(path: string, reason: string, options: { backupDir?: string; now?: number }): string {
  const backupDir = options.backupDir ?? ensurePipSubdir("backup", "undo-redo");
  mkdirSync(backupDir, { recursive: true });
  let out = join(backupDir, `${timestampForBackup(options.now)}-${safeName(basename(path))}-${safeName(reason)}.jsonl`);
  let counter = 1;
  while (existsSync(out)) {
    out = join(backupDir, `${timestampForBackup(options.now)}-${safeName(basename(path))}-${safeName(reason)}-${counter++}.jsonl`);
  }
  return out;
}

export function backupSessionFile(path: string, reason: string, options: { backupDir?: string; now?: number } = {}): string {
  const out = newBackupPath(path, reason, options);
  copyFileSync(path, out);
  return out;
}

/** Backs up the given content of the session file at `path`, such as the bytes a rewrite was based on. */
export function backupSessionText(path: string, text: string, reason: string, options: { backupDir?: string; now?: number } = {}): string {
  const out = newBackupPath(path, reason, options);
  writeFileSync(out, text, { mode: 0o600 });
  return out;
}

export function cleanupBackups(dir: string, options: BackupCleanupOptions = {}): void {
  if (!existsSync(dir)) return;
  const keepBackups = options.keepBackups ?? 25;
  const maxAgeDays = options.maxAgeDays ?? 7;
  const now = options.now ?? Date.now();
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => {
      const path = join(dir, name);
      const stat = statSync(path);
      return { path, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  if (maxAgeDays !== "never") {
    const cutoff = now - maxAgeDays * 24 * 60 * 60 * 1000;
    for (const file of files) if (file.mtimeMs < cutoff) unlinkSync(file.path);
  }

  const remaining = readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => {
      const path = join(dir, name);
      return { path, mtimeMs: statSync(path).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const file of remaining.slice(Math.max(0, keepBackups))) unlinkSync(file.path);
}

export function makeEffectiveLeafLast(records: SessionRecord[], leafId: string | null): SessionRecord[] {
  if (!leafId) return records;
  const leafIndex = records.findIndex((record) => isSessionEntry(record) && record.id === leafId);
  if (leafIndex < 0 || leafIndex === records.length - 1) return records;
  const next = [...records];
  const [leaf] = next.splice(leafIndex, 1);
  next.push(leaf);
  return next;
}

export function setSessionHeaderLeaf(header: SessionHeader, leafId: string | null): void {
  for (const key of ["leafId", "currentLeafId", "activeLeafId"]) {
    if (key in header) header[key] = leafId;
  }
}

export function sessionHeaderLeafValues(header: SessionHeader): Array<string | null> {
  return ["leafId", "currentLeafId", "activeLeafId"].filter((key) => key in header).map((key) => header[key] ?? null);
}

export function parentIdOf(entry: SessionEntry): string | null {
  return (entry.parentId ?? entry.parent ?? null) as string | null;
}

export function buildChildMap(entries: SessionEntry[]): Map<string | null, SessionEntry[]> {
  const children = new Map<string | null, SessionEntry[]>();
  for (const entry of entries) {
    const parentId = parentIdOf(entry);
    const list = children.get(parentId) ?? [];
    list.push(entry);
    children.set(parentId, list);
  }
  return children;
}

export function hasExternalChildren(tailIds: Set<string>, entries: SessionEntry[]): boolean {
  for (const entry of entries) {
    const parentId = parentIdOf(entry);
    if (parentId && tailIds.has(parentId) && !tailIds.has(entry.id)) return true;
  }
  return false;
}
