import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const PLUGIN_ID = "opencode-advisor";
const LOG_PREFIX = "log/";

interface PersistedLog {
  readonly key: string;
  readonly entries: number;
  readonly lastTime?: number;
}

function pluginStorageNamespace(pluginID: string): string {
  const encoded = pluginID
    .split("")
    .map((value) => value.charCodeAt(0).toString(16).padStart(4, "0"))
    .join("");
  return `plugin:${encoded}:`;
}

export function resolveDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OPENCODE_DB) return env.OPENCODE_DB;
  const dataHome = env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  return join(dataHome, "opencode", "opencode.db");
}

function summarizeLog(value: string): { entries: number; lastTime?: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { entries: 0 };
  }
  if (!Array.isArray(parsed)) return { entries: 0 };
  let entries = 0;
  let lastTime: number | undefined;
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (
      typeof record.time !== "number" ||
      typeof record.label !== "string" ||
      typeof record.detail !== "string" ||
      (record.kind !== "tool" && record.kind !== "final" && record.kind !== "halt")
    ) {
      continue;
    }
    entries++;
    if (lastTime === undefined || record.time > lastTime) lastTime = record.time;
  }
  return lastTime === undefined ? { entries } : { entries, lastTime };
}

export function listPersistedLogs(dbPath: string): PersistedLog[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const namespace = `${pluginStorageNamespace(PLUGIN_ID)}${LOG_PREFIX}`;
    const rows = db
      .prepare("SELECT key, value FROM kv WHERE substr(key, 1, length(?)) = ?")
      .all(namespace, namespace) as { key: string; value: string }[];
    return rows
      .map((row) => {
        const summary = summarizeLog(row.value);
        return {
          key: row.key.slice(namespace.length - LOG_PREFIX.length),
          entries: summary.entries,
          ...(summary.lastTime === undefined ? {} : { lastTime: summary.lastTime }),
        };
      })
      .sort((left, right) => (right.lastTime ?? 0) - (left.lastTime ?? 0) || left.key.localeCompare(right.key));
  } finally {
    db.close();
  }
}

function main(): void {
  const dbPath = resolveDatabasePath();
  let logs: PersistedLog[];
  try {
    logs = listPersistedLogs(dbPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`opencode-advisor logs: failed to read ${dbPath}: ${message}`);
    process.exitCode = 1;
    return;
  }
  if (logs.length === 0) {
    console.log("No persisted Advisor logs found.");
    return;
  }
  console.log(`Persisted Advisor logs (${logs.length}):`);
  for (const log of logs) {
    const last = log.lastTime === undefined ? "unknown" : new Date(log.lastTime).toISOString();
    console.log(
      `${log.key}  ${log.entries} ${log.entries === 1 ? "entry" : "entries"}  last ${last}`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
