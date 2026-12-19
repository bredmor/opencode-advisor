import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

const CLI_PATH = fileURLToPath(new URL("../src/logs.ts", import.meta.url));
const NAMESPACE = `plugin:${"opencode-advisor"
  .split("")
  .map((value) => value.charCodeAt(0).toString(16).padStart(4, "0"))
  .join("")}:`;

function entry(time: number, label: string) {
  return { time, kind: "tool", label, detail: "detail" };
}

function withDatabase(run: (dbPath: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "opencode-advisor-logs-"));
  try {
    run(join(directory, "opencode.db"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function createDatabase(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)",
  );
  return db;
}

function runCli(dbPath: string) {
  return spawnSync(process.execPath, [CLI_PATH], {
    env: { ...process.env, OPENCODE_DB: dbPath },
    encoding: "utf8",
  });
}

test("logs CLI lists persisted logs in recency order with their storage keys", () => {
  withDatabase((dbPath) => {
    const db = createDatabase(dbPath);
    const insert = db.prepare(
      "INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, ?, 0, 0)",
    );
    insert.run(
      `${NAMESPACE}log/ses_old`,
      JSON.stringify([entry(1000, "old one"), entry(2000, "old two")]),
    );
    insert.run(`${NAMESPACE}log/ses_new`, JSON.stringify([entry(5000, "new one")]));
    insert.run(`${NAMESPACE}session/ses_unrelated`, "{}");
    insert.run("plugin:unrelated:log/ses_other", "[]");
    db.close();

    const result = runCli(dbPath);
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trim().split("\n");
    assert.equal(lines[0], "Persisted Advisor logs (2):");
    assert.match(lines[1]!, /^log\/ses_new\s+1 entry\s+last 1970-01-01T00:00:05\.000Z$/);
    assert.match(lines[2]!, /^log\/ses_old\s+2 entries\s+last 1970-01-01T00:00:02\.000Z$/);
  });
});

test("logs CLI reports when no logs are persisted", () => {
  withDatabase((dbPath) => {
    createDatabase(dbPath).close();
    const result = runCli(dbPath);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "No persisted Advisor logs found.");
  });
});

test("logs module can be imported without running the CLI", async () => {
  const previous = process.env.OPENCODE_DB;
  process.env.OPENCODE_DB = join(tmpdir(), "opencode-advisor-import-test-missing.db");
  try {
    const logs = await import(new URL("../src/logs.ts", import.meta.url).href);
    assert.equal(typeof logs.resolveDatabasePath, "function");
    assert.equal(typeof logs.listPersistedLogs, "function");
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = previous;
  }
});

test("logs CLI reports database read failures with a non-zero exit", () => {
  withDatabase((dbPath) => {
    const result = runCli(dbPath);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /opencode-advisor logs: failed to read/);
  });
});
