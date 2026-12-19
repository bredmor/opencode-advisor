import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import * as ts from "typescript";

interface TuiContext {
  readonly client: {
    rpc(definition: unknown): {
      readonly events: {
        on(name: string, callback: (event: { data: Record<string, unknown> }) => void): () => void;
      };
      readonly getState: (input: { sessionID: string }) => Promise<unknown>;
      readonly getLog: (input: { sessionID: string }) => Promise<unknown>;
    };
  };
  readonly ui: {
    readonly panel: { open(name: string): void };
    readonly toast: { show(input: Record<string, unknown>): void };
    readonly slot: (input: {
      readonly append: string;
      readonly render: (input: Record<string, unknown>) => unknown;
    }) => () => void;
  };
  readonly theme: {
    readonly text: {
      readonly base: string;
      readonly muted: string;
      readonly feedback: {
        readonly success: { readonly base: string };
        readonly error: { readonly base: string };
        readonly warning: { readonly base: string };
      };
    };
    readonly background: { readonly raised: { readonly high: string } };
  };
}

interface TuiPlugin {
  readonly id: string;
  readonly setup: (context: TuiContext) => (() => void) | undefined;
}

async function loadTuiPlugin(): Promise<{ readonly default: TuiPlugin }> {
  const directory = mkdtempSync(join(process.cwd(), ".tmp-tui-test-"));
  try {
    const source = readFileSync(join(process.cwd(), "src/tui.tsx"), "utf8");
    let output = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        jsxImportSource: "@opentui/solid",
      },
      fileName: "tui.tsx",
    }).outputText;
    output = output.replaceAll(
      '"./core.ts"',
      JSON.stringify(pathToFileURL(join(process.cwd(), "src/core.ts")).href),
    );
    output = output.replaceAll(
      '"./rpc.ts"',
      JSON.stringify(pathToFileURL(join(process.cwd(), "src/rpc.ts")).href),
    );
    const file = join(directory, "tui.mjs");
    writeFileSync(file, output);
    return (await import(pathToFileURL(file).href)) as { default: TuiPlugin };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("TUI setup wires RPC events, slots, toasts, and cleanup", async () => {
  const plugin = await loadTuiPlugin();
  const listeners = new Map<string, (event: { data: Record<string, unknown> }) => void>();
  const slots = new Map<string, (input: Record<string, unknown>) => unknown>();
  const opened: string[] = [];
  const toasts: Record<string, unknown>[] = [];
  let unsubscribed = 0;
  const unsubscribe = () => {
    unsubscribed += 1;
  };
  const context: TuiContext = {
    client: {
      rpc: () => ({
        events: {
          on: (name, callback) => {
            listeners.set(name, callback);
            return unsubscribe;
          },
        },
        getState: async () => ({}),
        getLog: async () => ({ entries: [] }),
      }),
    },
    ui: {
      panel: { open: (name) => opened.push(name) },
      toast: { show: (input) => toasts.push(input) },
      slot: (input) => {
        slots.set(input.append, input.render);
        return unsubscribe;
      },
    },
    theme: {
      text: {
        base: "base",
        muted: "muted",
        feedback: {
          success: { base: "success" },
          error: { base: "error" },
          warning: { base: "warning" },
        },
      },
      background: { raised: { high: "high" } },
    },
  };

  const cleanup = plugin.default.setup(context);
  assert.equal(plugin.default.id, "opencode-advisor-tui");
  assert.deepEqual([...listeners.keys()].sort(), ["changed", "log", "openLog", "toast"]);
  assert.deepEqual([...slots.keys()].sort(), ["session.panel", "sidebar.content"]);

  listeners.get("openLog")!({ data: { sessionID: "root" } });
  assert.deepEqual(opened, ["opencode-advisor.log"]);

  listeners.get("toast")!({ data: { sessionID: "root", message: "hello", level: "warning" } });
  assert.deepEqual(toasts, [
    { title: "Advisor", message: "hello", variant: "warning", sessionID: "root" },
  ]);

  listeners.get("toast")!({ data: { message: "info only", level: "unknown" } });
  assert.deepEqual(toasts[1], { title: "Advisor", message: "info only", variant: "info" });

  cleanup?.();
  assert.equal(unsubscribed, 6);
});
