import { type Entry, type Header } from "./types.ts";
import { entryMap } from "./tree.ts";

export function validateDraft(header: Header, entries: Entry[]): string[] {
  const errors: string[] = [];
  if (!header || header.type !== "session") errors.push("Missing session header");
  const ids = new Set<string>();
  for (const entry of entries) {
    if (!entry.id) errors.push(`Entry without id (${entry.type})`);
    if (ids.has(entry.id)) errors.push(`Duplicate id ${entry.id}`);
    ids.add(entry.id);
  }
  for (const entry of entries) {
    if (entry.parentId !== null && !ids.has(entry.parentId)) errors.push(`${entry.id} has missing parent ${entry.parentId}`);
    if (entry.type === "label" && !ids.has(entry.targetId)) errors.push(`${entry.id} labels missing target ${entry.targetId}`);
  }
  const byId = entryMap(entries);
  for (const entry of entries) {
    const seen = new Set<string>();
    let cur: Entry | undefined = entry;
    while (cur) {
      if (seen.has(cur.id)) {
        errors.push(`Cycle detected at ${cur.id}`);
        break;
      }
      seen.add(cur.id);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
  }
  return errors;
}
