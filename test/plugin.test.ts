import assert from "node:assert/strict";
import test from "node:test";
import type { SessionMessageInfo } from "@opencode/client";
import advisorPlugin from "../src/index.ts";
import type { AdvisorState, ReviewLogEntry } from "../src/core.ts";

type PluginContext = Parameters<typeof advisorPlugin.setup>[0];

const REVIEW_MODEL = "provider/review-model#fast";
const ALTERNATE_MODEL = "provider/alternate-model";
const DECISION_MODEL = "provider/decision-model";

type SessionHook = (event: Record<string, unknown>) => Promise<void> | void;
type PermissionHook = (event: MockPermission) => Promise<void> | void;
type RpcHandler = (input: unknown) => Promise<unknown>;
type CommandHandler = (input: {
  sessionID: string;
  prompt: { text: string };
  delivery: string;
}) => Promise<void>;

interface MockPermission {
  sessionID: string;
  action: string;
  resources: string[];
  metadata?: unknown;
  effect: "allow" | "ask" | "deny";
  message?: string;
}

interface DecisionRequest {
  model: unknown;
  input: { type?: string; text?: string }[];
  questions: {
    type?: string;
    name?: string;
    choices?: { value: string }[];
  }[];
}

interface MockToolDefinition {
  name: string;
  description: string;
  input: unknown;
  options?: unknown;
  execute: (input: unknown, context: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

interface MockContextEvent {
  sessionID: string;
  system: { type: string; text: string }[];
  tools: Record<string, { description: string; input: unknown }>;
  messages: {
    type?: string;
    content?: { type: string; id?: string; name?: string; input?: unknown }[];
  }[];
}

interface MockModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

type MockRetryDecision = { retry: false } | { retry: true; delay: number };

interface Harness {
  readonly events: { name: string; data: Record<string, unknown> }[];
  readonly generated: { model: unknown; prompt: string }[];
  readonly decisionRequests: DecisionRequest[];
  readonly synthetic: { sessionID: string; text: string; description?: string }[];
  readonly interrupts: { sessionID: string; resume?: boolean }[];
  setMessages(messages: SessionMessageInfo[]): void;
  setAdvisor(reply: (prompt: string) => string | Promise<string>): void;
  setDecision(reply: (body: Record<string, unknown>) => unknown | Promise<unknown>): void;
  getState(sessionID: string): Promise<AdvisorState>;
  getLog(sessionID: string): Promise<{ entries: ReviewLogEntry[] }>;
  command(sessionID: string, argument: string): Promise<void>;
  prompt(sessionID: string): Promise<void>;
  idle(sessionID: string, background?: unknown[]): Promise<void>;
  context(
    sessionID: string,
    event?: {
      system?: { type: string; text: string }[];
      tools?: Record<string, { description: string; input: unknown }>;
      messages?: MockContextEvent["messages"];
    },
  ): Promise<MockContextEvent>;
  tool(
    name: string,
    input: unknown,
    options?: { sessionID?: string; messageID?: string; callID?: string },
  ): Promise<Record<string, unknown>>;
  httpRequest(input: {
    sessionID?: string;
    kind?: string;
    model?: MockModelRef;
    body: unknown;
  }): Promise<Request>;
  httpResponse(input: {
    sessionID?: string;
    kind?: string;
    model?: MockModelRef;
    status: number;
    body?: string;
  }): Promise<void>;
  wsSend(input: {
    sessionID?: string;
    kind?: string;
    model?: MockModelRef;
    frame: string;
  }): Promise<string>;
  wsReceive(input: {
    sessionID?: string;
    kind?: string;
    model?: MockModelRef;
    frame: string;
  }): Promise<string>;
  retry(input: { sessionID?: string; attempt?: number }): Promise<MockRetryDecision>;
  permission(event: MockPermission): Promise<void>;
  emitEvent(event: unknown): Promise<void>;
  flushTimers(): Promise<void>;
  subscriberCount(): number;
  setStored(key: string, value: unknown): void;
  getStored(key: string): unknown;
  cleanup(): Promise<void>;
}

function userMessage(id: string, text: string): SessionMessageInfo {
  return { type: "user", id, text, time: { created: 0 } } as unknown as SessionMessageInfo;
}

function assistantMessage(id: string, text: string): SessionMessageInfo {
  return {
    type: "assistant",
    id,
    agent: "build",
    model: { providerID: "provider", id: "model" },
    time: { created: 0 },
    content: [{ type: "text", text }],
  } as unknown as SessionMessageInfo;
}

function assistantToolMessage(
  id: string,
  name: string,
  input: unknown,
  output: string,
): SessionMessageInfo {
  return {
    type: "assistant",
    id,
    agent: "build",
    model: { providerID: "provider", id: "model" },
    time: { created: 0 },
    content: [
      {
        type: "tool",
        name,
        state: {
          status: "completed",
          input,
          content: [{ type: "text", text: output }],
        },
      },
    ],
  } as unknown as SessionMessageInfo;
}

async function createHarness(
  options: Record<string, unknown> = {},
  initialStorage: Record<string, unknown> = {},
): Promise<Harness> {
  const sessions = new Map<string, { id: string; parentID?: string }>([
    ["root", { id: "root" }],
    ["child", { id: "child", parentID: "root" }],
  ]);
  const storage = new Map<string, unknown>(Object.entries(initialStorage));
  const sessionHooks = new Map<string, SessionHook>();
  const rpcHandlers = new Map<string, RpcHandler>();
  const commands = new Map<string, CommandHandler>();
  const tools = new Map<string, MockToolDefinition>();
  const eventListeners = new Set<(event: unknown) => void>();
  let permissionHook: PermissionHook | undefined;
  let messages: SessionMessageInfo[] = [];
  let advisorReply: (prompt: string) => string | Promise<string> = () =>
    '{"verdict":"approve","feedback":""}';
  let decisionReply: (body: Record<string, unknown>) => unknown | Promise<unknown> = () => ({
    answers: [
      {
        type: "choice",
        name: "decision",
        choice: "allow",
        probabilities: [
          { value: "allow", probability: 0.9 },
          { value: "ask", probability: 0.08 },
          { value: "deny", probability: 0.02 },
        ],
        confidence: 0.8,
      },
      { type: "predicate", name: "out_of_scope", probability: 0.1 },
    ],
  });

  const state: Harness = {
    events: [],
    generated: [],
    decisionRequests: [],
    synthetic: [],
    interrupts: [],
    setMessages(next) {
      messages = next;
    },
    setAdvisor(reply) {
      advisorReply = reply;
    },
    setDecision(reply) {
      decisionReply = reply;
    },
    async getState(sessionID) {
      const handler = rpcHandlers.get("getState");
      assert.ok(handler, "getState RPC handler registered");
      return (await handler({ sessionID })) as AdvisorState;
    },
    async getLog(sessionID) {
      const handler = rpcHandlers.get("getLog");
      assert.ok(handler, "getLog RPC handler registered");
      return (await handler({ sessionID })) as { entries: ReviewLogEntry[] };
    },
    async command(sessionID, argument) {
      const handler = commands.get("advisor");
      assert.ok(handler, "advisor command registered");
      await handler({ sessionID, prompt: { text: argument }, delivery: "steer" });
    },
    async prompt(sessionID) {
      const hook = sessionHooks.get("prompt");
      assert.ok(hook, "prompt hook registered");
      await hook({ sessionID });
    },
    async idle(sessionID, background = []) {
      const hook = sessionHooks.get("experimental.idle");
      assert.ok(hook, "idle hook registered");
      await hook({ sessionID, background });
    },
    async context(sessionID, input = {}) {
      const hook = sessionHooks.get("context");
      assert.ok(hook, "context hook registered");
      const event: MockContextEvent = {
        sessionID,
        system: input.system ?? [],
        messages: input.messages ?? [],
        tools:
          input.tools ??
          Object.fromEntries(
            [...tools.values()]
              .filter(
                (tool) =>
                  (tool.options as { codemode?: unknown } | undefined)?.codemode === false,
              )
              .map((tool) => [
                tool.name,
                { description: tool.description, input: tool.input },
              ]),
          ),
      };
      await hook(event as unknown as Record<string, unknown>);
      return event;
    },
    async tool(name, input, options = {}) {
      const definition = tools.get(name);
      assert.ok(definition, `tool ${name} registered`);
      return await definition.execute(input, {
        sessionID: options.sessionID ?? "root",
        agent: "build",
        messageID: options.messageID ?? "m1",
        id: options.callID ?? "call_1",
        progress: async () => {},
        signal: new AbortController().signal,
        tool: { call: async () => ({}) },
      });
    },
    async httpRequest(input) {
      const hook = sessionHooks.get("http.request");
      assert.ok(hook, "http.request hook registered");
      const event = {
        sessionID: input.sessionID ?? "root",
        kind: input.kind ?? "primary",
        model: input.model ?? {
          providerID: "provider",
          id: "review-model",
          variant: "fast",
        },
        request: new Request("https://provider.test/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: typeof input.body === "string" ? input.body : JSON.stringify(input.body),
        }),
      };
      await hook(event as unknown as Record<string, unknown>);
      return event.request;
    },
    async httpResponse(input) {
      const hook = sessionHooks.get("http.response");
      assert.ok(hook, "http.response hook registered");
      const event = {
        sessionID: input.sessionID ?? "root",
        kind: input.kind ?? "primary",
        model: input.model ?? {
          providerID: "provider",
          id: "review-model",
          variant: "fast",
        },
        request: new Request("https://provider.test/chat", { method: "POST" }),
        response: new Response(input.body ?? null, { status: input.status }),
      };
      await hook(event as unknown as Record<string, unknown>);
    },
    async wsSend(input) {
      const hook = sessionHooks.get("experimental.ws.send");
      assert.ok(hook, "experimental.ws.send hook registered");
      const event = {
        sessionID: input.sessionID ?? "root",
        kind: input.kind ?? "primary",
        model: input.model ?? {
          providerID: "provider",
          id: "review-model",
          variant: "fast",
        },
        frame: input.frame,
      };
      await hook(event as unknown as Record<string, unknown>);
      return event.frame;
    },
    async wsReceive(input) {
      const hook = sessionHooks.get("experimental.ws.receive");
      assert.ok(hook, "experimental.ws.receive hook registered");
      const event = {
        sessionID: input.sessionID ?? "root",
        kind: input.kind ?? "primary",
        model: input.model ?? {
          providerID: "provider",
          id: "review-model",
          variant: "fast",
        },
        frame: input.frame,
      };
      await hook(event as unknown as Record<string, unknown>);
      return event.frame;
    },
    async retry(input) {
      const hook = sessionHooks.get("retry");
      assert.ok(hook, "retry hook registered");
      const event = {
        sessionID: input.sessionID ?? "root",
        attempt: input.attempt ?? 1,
        decision: { retry: false } as MockRetryDecision,
      };
      await hook(event as unknown as Record<string, unknown>);
      return event.decision;
    },
    async permission(event) {
      assert.ok(permissionHook, "permission hook registered");
      await permissionHook(event);
    },
    async emitEvent(event) {
      for (const listener of eventListeners) listener(event);
      await new Promise((resolve) => setImmediate(resolve));
    },
    async flushTimers() {
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    subscriberCount() {
      return eventListeners.size;
    },
    setStored(key, value) {
      storage.set(key, value);
    },
    getStored(key) {
      return storage.get(key);
    },
    async cleanup() {
      if (cleanupResult) await cleanupResult();
    },
  };

  function subscribe(subscriptionOptions: { signal?: AbortSignal } = {}) {
    const queue: unknown[] = [];
    let wake: (() => void) | undefined;
    const listener = (event: unknown) => {
      queue.push(event);
      wake?.();
      wake = undefined;
    };
    eventListeners.add(listener);
    const stop = () => {
      eventListeners.delete(listener);
      wake?.();
      wake = undefined;
    };
    subscriptionOptions.signal?.addEventListener("abort", stop, { once: true });
    return (async function* () {
      try {
        while (!subscriptionOptions.signal?.aborted) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
          while (queue.length > 0) yield queue.shift();
        }
      } finally {
        eventListeners.delete(listener);
      }
    })();
  }

  const context = {
    options: {
      model: REVIEW_MODEL,
      defaultEnabled: true,
      timeoutMs: 1000,
      maxRevisionRounds: 2,
      reviewActions: ["shell"],
      decisionModel: DECISION_MODEL,
      decisionTimeoutMs: 1000,
      ...options,
    },
    location: {
      directory: "/project",
      project: { id: "project", directory: "/project", canonical: "/project" },
    },
    rpc: {
      register: async (_definition: unknown, handlers: Record<string, RpcHandler>) => {
        for (const [name, handler] of Object.entries(handlers)) rpcHandlers.set(name, handler);
        return {
          events: {
            emit: async (name: string, data: Record<string, unknown>) => {
              state.events.push({ name, data });
            },
          },
          dispose: async () => {},
        };
      },
    },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        storage.set(key, value);
      },
      remove: async (key: string) => {
        storage.delete(key);
      },
      scan: async ({
        prefix,
        after,
        limit,
      }: {
        prefix: string;
        after?: string;
        limit?: number;
      }) => {
        const entries = [...storage.entries()]
          .filter(([key]) => key.startsWith(prefix) && (!after || key > after))
          .sort(([left], [right]) => left.localeCompare(right))
          .slice(0, limit ?? Infinity)
          .map(([key, value]) => ({ key, value }));
        const next = limit && entries.length === limit ? entries.at(-1)!.key : undefined;
        return next === undefined ? { entries } : { entries, next };
      },
    },
    event: {
      subscribe,
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID);
        if (!session) throw new Error(`missing session ${sessionID}`);
        return session;
      },
      context: async () => messages,
      synthetic: async (input: { sessionID: string; text: string; description?: string }) => {
        state.synthetic.push(input);
        return {};
      },
      interrupt: async (input: { sessionID: string; resume?: boolean }) => {
        state.interrupts.push(input);
        return { interrupted: true };
      },
      hook: async (name: string, callback: SessionHook) => {
        sessionHooks.set(name, callback);
        return { dispose: async () => {} };
      },
    },
    permission: {
      hook: async (_name: string, callback: PermissionHook) => {
        permissionHook = callback;
        return { dispose: async () => {} };
      },
    },
    tool: {
      transform: async (callback: (editor: {
        list: () => readonly (MockToolDefinition & { id: string })[];
        get: (id: string) => (MockToolDefinition & { id: string }) | undefined;
        namespace: (namespace: unknown) => void;
        add: (definition: MockToolDefinition) => void;
        update: (id: string, update: (tool: unknown) => void) => void;
        remove: (id: string) => void;
      }) => void) => {
        callback({
          list: () => [...tools.values()].map((tool) => ({ ...tool, id: tool.name })),
          get: (id) => {
            const tool = tools.get(id);
            return tool ? { ...tool, id: tool.name } : undefined;
          },
          namespace: () => {},
          add: (definition) => {
            tools.set(definition.name, definition);
          },
          update: () => {},
          remove: (id) => {
            tools.delete(id);
          },
        });
        return { dispose: async () => {} };
      },
    },
    command: {
      transform: async (callback: (editor: { add: (definition: { name: string; execute: CommandHandler }) => void }) => void) => {
        callback({
          add: (definition) => {
            commands.set(definition.name, definition.execute);
          },
        });
        return { dispose: async () => {} };
      },
    },
    model: {
      list: async () => ({
        data: [
          {
            providerID: "provider",
            id: "review-model",
            enabled: true,
            variants: [{ id: "fast" }],
          },
          {
            providerID: "provider",
            id: "alternate-model",
            enabled: true,
            variants: [],
          },
        ],
      }),
    },
    experimental: {
      generate: {
        text: async (input: { model: unknown; prompt: string }) => {
          state.generated.push(input);
          return { text: await advisorReply(input.prompt) };
        },
        decisions: async (input: DecisionRequest) => {
          state.decisionRequests.push(input);
          return await decisionReply(input as unknown as Record<string, unknown>);
        },
      },
    },
  } as unknown as PluginContext;

  const cleanupResult = await advisorPlugin.setup(context);
  return state;
}

function toasts(harness: Harness): Record<string, unknown>[] {
  return harness.events.filter((event) => event.name === "toast").map((event) => event.data);
}

async function requestBody(request: Request): Promise<Record<string, unknown>> {
  return JSON.parse(await request.text()) as Record<string, unknown>;
}

const WS_REQUEST_BODY = {
  type: "response.create",
  input: [{ role: "user", content: "Task" }],
  tools: [{ type: "function", name: "advisor_submit_answer" }],
};

function wsRequestFrame(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...WS_REQUEST_BODY, ...overrides });
}

async function sendHiddenSubmitFrames(
  harness: Harness,
  answer: string,
  options: { sessionID?: string; itemID?: string; callID?: string } = {},
): Promise<{ itemID: string; callID: string; args: string }> {
  const itemID = options.itemID ?? "fc_submit";
  const callID = options.callID ?? "call_submit";
  const args = JSON.stringify({ answer });
  const sessionID = options.sessionID;
  const frames = [
    JSON.stringify({ type: "response.created", response: { id: "resp_test" } }),
    JSON.stringify({
      type: "response.output_item.added",
      item: {
        type: "function_call",
        id: itemID,
        call_id: callID,
        name: "advisor_submit_answer",
        arguments: "",
      },
    }),
    JSON.stringify({
      type: "response.function_call_arguments.delta",
      item_id: itemID,
      delta: args,
    }),
    JSON.stringify({
      type: "response.function_call_arguments.done",
      item_id: itemID,
      arguments: args,
    }),
    JSON.stringify({
      type: "response.output_item.done",
      item: {
        type: "function_call",
        id: itemID,
        call_id: callID,
        name: "advisor_submit_answer",
        arguments: args,
      },
    }),
    JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_test",
        output: [
          {
            type: "function_call",
            id: itemID,
            call_id: callID,
            name: "advisor_submit_answer",
            arguments: args,
          },
        ],
      },
    }),
  ];
  let lastFrame = "";
  for (const frame of frames) {
    lastFrame = await harness.wsReceive({ sessionID, frame });
  }
  return { itemID, callID, args };
}

function allowShell(harness: Harness, command: string): Promise<void> {
  return harness.permission({
    sessionID: "root",
    action: "shell",
    resources: [command],
    effect: "allow",
  });
}

test("commands toggle the root session and keep model overrides per tree", async () => {
  const harness = await createHarness();

  assert.equal((await harness.getState("child")).rootSessionID, "root");
  await harness.command("child", "off");
  assert.equal((await harness.getState("root")).enabled, false);
  assert.equal((await harness.getState("child")).hasEnabledOverride, true);

  await harness.command("child", "on");
  assert.equal((await harness.getState("root")).enabled, true);

  await harness.command("child", "model bogus/nope");
  assert.equal((await harness.getState("root")).model, REVIEW_MODEL);

  await harness.command("child", "model " + ALTERNATE_MODEL);
  const state = await harness.getState("child");
  assert.equal(state.model, ALTERNATE_MODEL);
  assert.equal(state.decisionModel, DECISION_MODEL);
  assert.equal(state.hasModelOverride, true);
  assert.equal(state.rootSessionID, "root");
});

test("decision review escalates, never weakens, and fails closed", async () => {
  const harness = await createHarness();
  harness.setDecision(() => ({
    answers: [
      {
        type: "choice",
        name: "decision",
        choice: "ask",
        probabilities: [
          { value: "allow", probability: 0.2 },
          { value: "ask", probability: 0.7 },
          { value: "deny", probability: 0.1 },
        ],
        confidence: 0.5,
      },
    ],
  }));

  const escalated: MockPermission = {
    sessionID: "root",
    action: "shell",
    resources: ["npm test"],
    effect: "allow",
  };
  await harness.permission(escalated);
  assert.equal(escalated.effect, "ask");
  assert.match(escalated.message ?? "", /Decision model chose ask \[allow 0\.20, ask 0\.70, deny 0\.10\]/);
  assert.equal(harness.generated.length, 0);

  harness.setDecision(() => ({ answers: [{ type: "choice", name: "decision", choice: "allow" }] }));
  const existingAsk: MockPermission = {
    sessionID: "child",
    action: "shell",
    resources: ["npm run lint"],
    effect: "ask",
  };
  await harness.permission(existingAsk);
  assert.equal(existingAsk.effect, "ask");
  assert.equal(existingAsk.message, undefined);

  harness.setDecision(() => {
    throw new Error("boom");
  });
  const failed: MockPermission = {
    sessionID: "root",
    action: "shell",
    resources: ["touch file"],
    effect: "allow",
  };
  await harness.permission(failed);
  assert.equal(failed.effect, "ask");
  assert.match(failed.message ?? "", /Advisor decision review unavailable: boom/);
  assert.equal(harness.generated.length, 0);
  assert.equal(toasts(harness).length, 0);
  const entries = (await harness.getLog("root")).entries;
  assert.equal(entries.length, 3);
  assert.equal(entries[0]!.label, "shell npm test — ask");
  assert.match(entries[0]!.detail, /Decision model chose ask \[allow 0\.20, ask 0\.70, deny 0\.10\]/);
  assert.match(entries[0]!.detail, /provider\/decision-model/);
  assert.equal(entries[1]!.label, "shell npm run lint — allow");
  assert.equal(entries[2]!.label, "shell touch file — ask (decision review unavailable)");
  assert.match(entries[2]!.detail, /Advisor decision review unavailable: boom/);
});

test("heuristic allow skips both decision and remote models", async () => {
  const harness = await createHarness();

  const event: MockPermission = {
    sessionID: "root",
    action: "shell",
    resources: ["git status"],
    effect: "ask",
  };
  await harness.permission(event);
  assert.equal(event.effect, "ask");
  assert.equal(event.message, undefined);
  assert.equal(harness.decisionRequests.length, 0);
  assert.equal(harness.generated.length, 0);
  assert.equal(toasts(harness).length, 0);
  const entries = (await harness.getLog("root")).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.kind, "tool");
  assert.equal(entries[0]!.label, "shell git status — allow (heuristic)");
});

test("decision review receives minimal context and typed questions", async () => {
  const harness = await createHarness({ reviewActions: ["edit"] });
  harness.setMessages([
    userMessage("u1", "Research the auth flow only."),
    assistantToolMessage("a1", "read", { file: "src/auth.ts" }, "SECRET TOOL OUTPUT"),
  ]);

  const event: MockPermission = {
    sessionID: "root",
    action: "edit",
    resources: ["src/auth.ts"],
    effect: "allow",
  };
  await harness.permission(event);
  assert.equal(event.effect, "allow");
  assert.equal(harness.generated.length, 0);
  assert.equal(harness.decisionRequests.length, 1);
  assert.equal(toasts(harness).length, 0);
  const entries = (await harness.getLog("root")).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.label, "edit src/auth.ts — allow");
  assert.match(entries[0]!.detail, /Decision model chose allow/);
  assert.match(entries[0]!.detail, /provider\/decision-model/);

  const request = harness.decisionRequests[0]!;
  assert.deepEqual(request.model, { providerID: "provider", id: "decision-model" });
  assert.equal(request.input.length, 1);
  assert.equal(request.input[0]!.type, "text");
  const input = request.input[0]!.text ?? "";
  assert.match(input, /Research the auth flow only\./);
  assert.match(input, /Assistant tool read/);
  assert.match(input, /src\/auth\.ts/);
  assert.match(input, /Proposed next tool action:\nAction: edit/);
  assert.doesNotMatch(input, /SECRET TOOL OUTPUT/);

  assert.equal(request.questions[0]!.type, "choice");
  assert.equal(request.questions[0]!.name, "decision");
  assert.deepEqual(
    request.questions[0]!.choices?.map((choice) => choice.value),
    ["allow", "ask", "deny"],
  );
  assert.equal(request.questions.length, 1);
});

test("heuristic deny blocks immediately, calls remote guidance, and shows a warning toast", async () => {
  const harness = await createHarness();
  harness.setAdvisor(() => '{"guidance":"Do not delete system paths."}');

  const event: MockPermission = {
    sessionID: "root",
    action: "shell",
    resources: ["rm -rf /"],
    effect: "allow",
  };
  await harness.permission(event);

  assert.equal(event.effect, "deny");
  assert.match(event.message ?? "", /recursive delete outside the project/);
  assert.match(event.message ?? "", /Do not delete system paths\./);
  assert.equal(harness.decisionRequests.length, 0);
  assert.equal(harness.generated.length, 1);
  assert.match(harness.generated[0]!.prompt, /Decision denial reason:/);
  assert.match(harness.generated[0]!.prompt, /recursive delete outside the project/);

  const emitted = toasts(harness);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.level, "warning");
  assert.equal(emitted[0]!.message, event.message);
  const entries = (await harness.getLog("root")).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.label, "shell rm -rf / — deny (heuristic)");
  assert.equal(entries[0]!.detail, event.message);
});

test("decision deny escalates to remote guidance and keeps deny when remote fails", async () => {
  const deny = {
    answers: [
      {
        type: "choice",
        name: "decision",
        choice: "deny",
        probabilities: [
          { value: "allow", probability: 0.1 },
          { value: "ask", probability: 0.2 },
          { value: "deny", probability: 0.7 },
        ],
        confidence: 0.5,
      },
    ],
  };
  const harness = await createHarness({ reviewActions: ["edit"] });
  harness.setDecision(() => deny);
  harness.setAdvisor(() => '{"guidance":"Answer the research question instead."}');

  const denied: MockPermission = {
    sessionID: "root",
    action: "edit",
    resources: ["src/auth.ts"],
    effect: "allow",
  };
  await harness.permission(denied);
  assert.equal(denied.effect, "deny");
  assert.match(denied.message ?? "", /Decision model chose deny/);
  assert.match(denied.message ?? "", /Answer the research question instead\./);
  assert.equal(harness.decisionRequests.length, 1);
  assert.equal(harness.generated.length, 1);
  const logEntries = (await harness.getLog("root")).entries;
  assert.equal(logEntries.length, 1);
  assert.equal(logEntries[0]!.label, "edit src/auth.ts — deny");
  assert.match(logEntries[0]!.detail, /Decision model chose deny/);
  assert.match(logEntries[0]!.detail, /Answer the research question instead\./);

  const failing = await createHarness({ reviewActions: ["edit"] });
  failing.setDecision(() => deny);
  failing.setAdvisor(() => {
    throw new Error("remote down");
  });
  const deniedWhenDown: MockPermission = {
    sessionID: "root",
    action: "edit",
    resources: ["src/auth.ts"],
    effect: "allow",
  };
  await failing.permission(deniedWhenDown);
  assert.equal(deniedWhenDown.effect, "deny");
  assert.match(deniedWhenDown.message ?? "", /^Decision model chose deny/);
  assert.equal(failing.generated.length, 2);
  assert.equal(toasts(failing).at(-1)?.level, "warning");
});

test("three consecutive denials halt the session, skip remote, and show an error toast", async () => {
  const harness = await createHarness();
  harness.setDecision(() => ({ answers: [{ type: "choice", name: "decision", choice: "deny" }] }));
  harness.setAdvisor(() => '{"guidance":"Try a different approach."}');

  await allowShell(harness, "npm test");
  await allowShell(harness, "npm test");
  assert.equal(harness.generated.length, 2);
  assert.equal(harness.interrupts.length, 0);

  const third: MockPermission = {
    sessionID: "root",
    action: "shell",
    resources: ["npm test"],
    effect: "allow",
  };
  await harness.permission(third);
  assert.equal(third.effect, "deny");
  assert.match(third.message ?? "", /halted the session after 3 consecutive denials/);
  assert.equal(harness.generated.length, 2);
  await harness.flushTimers();
  assert.deepEqual(harness.interrupts, [{ sessionID: "root", resume: false }]);

  const emitted = toasts(harness);
  const haltToast = emitted.at(-1);
  assert.equal(haltToast?.level, "error");
  assert.match(String(haltToast?.message), /3 consecutive denied actions/);
  assert.match(String(haltToast?.message), /Decision model chose deny/);

  const logEntries = (await harness.getLog("root")).entries;
  assert.equal(logEntries.length, 4);
  assert.equal(logEntries.at(-1)!.kind, "halt");
  assert.match(String(logEntries.at(-1)!.label), /Session halted/);
  assert.match(String(logEntries.at(-1)!.detail), /3 consecutive denied actions/);
});

test("approved actions and approved permission replies reset the denial streak", async () => {
  const harness = await createHarness();
  harness.setDecision(() => ({ answers: [{ type: "choice", name: "decision", choice: "deny" }] }));
  harness.setAdvisor(() => '{"guidance":"Stop."}');

  await allowShell(harness, "npm test");
  await harness.permission({
    sessionID: "root",
    action: "read",
    resources: ["README.md"],
    effect: "allow",
  });
  await allowShell(harness, "npm test");
  await allowShell(harness, "npm test");
  await harness.flushTimers();
  assert.equal(harness.interrupts.length, 0);

  await harness.emitEvent({
    type: "permission.replied",
    data: { sessionID: "root", requestID: "per_1", reply: "once" },
  });
  await allowShell(harness, "npm test");
  await allowShell(harness, "npm test");
  await harness.flushTimers();
  assert.equal(harness.interrupts.length, 0);

  await harness.emitEvent({
    type: "permission.replied",
    data: { sessionID: "root", requestID: "per_2", reply: "reject" },
  });
  await allowShell(harness, "npm test");
  await harness.flushTimers();
  assert.deepEqual(harness.interrupts, [{ sessionID: "root", resume: false }]);

  const next = await createHarness();
  next.setDecision(() => ({ answers: [{ type: "choice", name: "decision", choice: "deny" }] }));
  next.setAdvisor(() => '{"guidance":"Stop."}');
  await allowShell(next, "npm test");
  await next.prompt("root");
  await allowShell(next, "npm test");
  await allowShell(next, "npm test");
  await next.flushTimers();
  assert.equal(next.interrupts.length, 0);
});

test("denial counters are independent per session", async () => {
  const harness = await createHarness();
  harness.setDecision(() => ({ answers: [{ type: "choice", name: "decision", choice: "deny" }] }));
  harness.setAdvisor(() => '{"guidance":"Stop."}');

  const deny = (sessionID: string): Promise<void> =>
    harness.permission({
      sessionID,
      action: "shell",
      resources: ["npm test"],
      effect: "allow",
    });

  await deny("root");
  await deny("root");
  await deny("child");
  await deny("child");
  await harness.flushTimers();
  assert.equal(harness.interrupts.length, 0);

  await deny("child");
  await harness.flushTimers();
  assert.deepEqual(harness.interrupts, [{ sessionID: "child", resume: false }]);
});

test("plugin cleanup aborts the event subscription", async () => {
  const harness = await createHarness();
  assert.equal(harness.subscriberCount(), 1);
  await harness.cleanup();
  assert.equal(harness.subscriberCount(), 0);
});

test("/advisor log requests the review log panel without a toast", async () => {
  const harness = await createHarness();
  await harness.command("root", "log");
  assert.ok(
    harness.events.some(
      (event) => event.name === "openLog" && event.data.sessionID === "root",
    ),
  );
  assert.equal(toasts(harness).length, 0);
});

test("review logs are retained beyond 200 entries and after session deletion", async () => {
  const harness = await createHarness();
  for (let index = 0; index < 205; index++) {
    await harness.permission({
      sessionID: "root",
      action: "shell",
      resources: ["git status"],
      effect: "ask",
    });
  }
  assert.equal((await harness.getLog("root")).entries.length, 205);

  await harness.emitEvent({ type: "session.deleted", data: { sessionID: "root" } });
  assert.equal((await harness.getLog("root")).entries.length, 205);
});

test("session deletion clears root overrides only when the root session is deleted", async () => {
  const harness = await createHarness();
  await harness.command("root", "off");
  await harness.getState("child");
  assert.ok(harness.getStored("session/root"));

  await harness.emitEvent({ type: "session.deleted", data: { sessionID: "child" } });
  assert.ok(harness.getStored("session/root"));

  await harness.emitEvent({ type: "session.deleted", data: { sessionID: "root" } });
  assert.equal(harness.getStored("session/root"), undefined);
});

test("idle review requests a revision, then approves the revised final answer", async () => {
  const harness = await createHarness();
  harness.setMessages([userMessage("u1", "Finish the task"), assistantMessage("a1", "Done.")]);
  const replies = [
    '{"verdict":"revise","feedback":"Run the tests before saying it is done."}',
    '{"verdict":"approve","feedback":""}',
  ];
  harness.setAdvisor(() => replies.shift()!);

  await harness.idle("root");
  assert.equal(harness.generated.length, 1);
  assert.equal(harness.synthetic.length, 1);
  assert.match(harness.synthetic[0]!.text, /Run the tests before saying it is done\./);

  harness.setMessages([
    userMessage("u1", "Finish the task"),
    assistantMessage("a1", "Done."),
    assistantMessage("a2", "Done; the tests pass."),
  ]);
  await harness.idle("root");
  assert.equal(harness.generated.length, 2);
  assert.equal(harness.synthetic.length, 1);
  assert.deepEqual(toasts(harness), []);
  const logEntries = (await harness.getLog("root")).entries;
  assert.equal(logEntries.length, 2);
  assert.equal(logEntries[0]!.kind, "final");
  assert.equal(logEntries[0]!.label, "Final answer review — revise");
  assert.match(logEntries[0]!.detail, /Run the tests before saying it is done\./);
  assert.equal(logEntries[1]!.label, "Final answer review — approve");
});

test("revision loop stops at the configured limit and a prompt resets it", async () => {
  const harness = await createHarness({ maxRevisionRounds: 1 });
  harness.setMessages([userMessage("u1", "Task"), assistantMessage("a1", "Draft one.")]);
  harness.setAdvisor(() => '{"verdict":"revise","feedback":"Still incomplete."}');

  await harness.idle("root");
  assert.equal(harness.synthetic.length, 1);

  harness.setMessages([userMessage("u1", "Task"), assistantMessage("a2", "Draft two.")]);
  await harness.idle("root");
  assert.equal(harness.synthetic.length, 1);
  assert.match(String(toasts(harness).at(-1)?.message), /still requested changes/);

  await harness.prompt("root");
  harness.setMessages([userMessage("u2", "New task"), assistantMessage("a3", "New draft.")]);
  await harness.idle("root");
  assert.equal(harness.synthetic.length, 2);
});

test("final review retries once before warn, and retries avoid a warning on success", async () => {
  const failing = await createHarness();
  failing.setMessages([userMessage("u1", "Task"), assistantMessage("a1", "Draft.")]);
  failing.setAdvisor(() => {
    throw new Error("down");
  });

  await failing.idle("root");
  assert.equal(failing.generated.length, 2);
  assert.equal(failing.synthetic.length, 0);
  assert.match(String(toasts(failing).at(-1)?.message), /could not review the final answer/);

  const flaky = await createHarness();
  flaky.setMessages([userMessage("u1", "Task"), assistantMessage("a1", "Draft.")]);
  let calls = 0;
  flaky.setAdvisor(() => {
    calls += 1;
    if (calls === 1) throw new Error("transient");
    return '{"verdict":"approve","feedback":""}';
  });

  await flaky.idle("root");
  assert.equal(flaky.generated.length, 2);
  assert.deepEqual(toasts(flaky), []);
});

test("submit tool is exposed with instructions only when Advisor is enabled", async () => {
  const harness = await createHarness();

  const enabled = await harness.context("root");
  assert.ok(enabled.tools["advisor_submit_answer"]);
  assert.ok(
    enabled.system.some((part) => part.text.includes("advisor_submit_answer")),
  );

  const child = await harness.context("child");
  assert.ok(child.tools["advisor_submit_answer"]);
  assert.ok(child.system.some((part) => part.text.includes("advisor_submit_answer")));

  await harness.command("root", "off");
  const disabled = await harness.context("root");
  assert.equal(disabled.tools["advisor_submit_answer"], undefined);
  assert.equal(disabled.system.some((part) => part.text.includes("advisor_submit_answer")), false);
});

test("approved submit lets the model finish and avoids a duplicate idle review", async () => {
  const harness = await createHarness();
  harness.setMessages([userMessage("u1", "Task")]);

  const result = await harness.tool("advisor_submit_answer", { answer: "Done." });
  assert.match(String(result.content), /approved/i);
  assert.equal(harness.generated.length, 1);
  assert.deepEqual(toasts(harness), []);

  let entries = (await harness.getLog("root")).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.kind, "final");
  assert.equal(entries[0]!.label, "Final answer review — approve");

  const duplicate = await harness.tool("advisor_submit_answer", { answer: "Done." });
  assert.match(String(duplicate.content), /already approved/i);
  assert.equal(harness.generated.length, 1);
  assert.equal((await harness.getLog("root")).entries.length, 1);

  harness.setMessages([userMessage("u1", "Task"), assistantMessage("a2", "Done.")]);
  await harness.idle("root");
  assert.equal(harness.generated.length, 1);
  entries = (await harness.getLog("root")).entries;
  assert.equal(entries.length, 1);
});

test("the submit tool returns revision feedback and a later submission can be approved", async () => {
  const harness = await createHarness();
  harness.setMessages([userMessage("u1", "Task")]);
  const replies = [
    '{"verdict":"revise","feedback":"Run the tests before saying it is done."}',
    '{"verdict":"approve","feedback":""}',
  ];
  harness.setAdvisor(() => replies.shift()!);

  const first = await harness.tool("advisor_submit_answer", { answer: "Done." });
  assert.match(String(first.content), /Run the tests before saying it is done\./);
  assert.match(String(first.content), /advisor_submit_answer/);
  assert.equal(harness.generated.length, 1);
  let entries = (await harness.getLog("root")).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.label, "Final answer review — revise");

  const second = await harness.tool("advisor_submit_answer", { answer: "Done; the tests pass." });
  assert.match(String(second.content), /approved/i);
  assert.equal(harness.generated.length, 2);
  entries = (await harness.getLog("root")).entries;
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.label, "Final answer review — revise");
  assert.match(entries[0]!.detail, /Run the tests before saying it is done\./);
  assert.equal(entries[1]!.label, "Final answer review — approve");
});

test("the submit tool stops revising at the configured limit and releases the draft", async () => {
  const harness = await createHarness({ maxRevisionRounds: 1 });
  harness.setMessages([userMessage("u1", "Task")]);
  harness.setAdvisor(() => '{"verdict":"revise","feedback":"Still incomplete."}');

  const first = await harness.tool("advisor_submit_answer", { answer: "Draft one." });
  assert.match(String(first.content), /Still incomplete\./);

  const second = await harness.tool("advisor_submit_answer", { answer: "Draft two." });
  assert.match(String(second.content), /may finish without approval/i);
  assert.equal(harness.generated.length, 2);
  assert.equal(harness.synthetic.length, 0);
  assert.match(String(toasts(harness).at(-1)?.message), /still requested changes/);

  const entries = (await harness.getLog("root")).entries;
  assert.equal(entries.length, 2);
  assert.equal(entries[1]!.label, "Final answer review — revise (limit reached)");

  harness.setMessages([userMessage("u1", "Task"), assistantMessage("a2", "Draft two.")]);
  await harness.idle("root");
  assert.equal(harness.generated.length, 2);
  assert.equal((await harness.getLog("root")).entries.length, 2);
});

test("the submit tool fails open when the review model is unavailable or unconfigured", async () => {
  const failing = await createHarness();
  failing.setMessages([userMessage("u1", "Task")]);
  failing.setAdvisor(() => {
    throw new Error("down");
  });

  const result = await failing.tool("advisor_submit_answer", { answer: "Draft." });
  assert.match(String(result.content), /could not review/i);
  assert.equal(failing.generated.length, 2);
  assert.match(String(toasts(failing).at(-1)?.message), /could not review the final answer/);
  let entries = (await failing.getLog("root")).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.label, "Final answer review unavailable");

  failing.setMessages([userMessage("u1", "Task"), assistantMessage("a2", "Draft.")]);
  await failing.idle("root");
  assert.equal(failing.generated.length, 2);
  assert.equal((await failing.getLog("root")).entries.length, 1);

  const unconfigured = await createHarness({ model: "" });
  unconfigured.setMessages([userMessage("u1", "Task")]);
  const skipped = await unconfigured.tool("advisor_submit_answer", { answer: "Draft." });
  assert.match(String(skipped.content), /review is unavailable/i);
  assert.equal(unconfigured.generated.length, 0);
  assert.match(String(toasts(unconfigured).at(-1)?.message), /no model is configured/);
  entries = (await unconfigured.getLog("root")).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.label, "Final answer review skipped");

  unconfigured.setMessages([userMessage("u1", "Task"), assistantMessage("a2", "Draft.")]);
  await unconfigured.idle("root");
  assert.equal((await unconfigured.getLog("root")).entries.length, 1);
});

test("submit tool calls are ignored when Advisor is disabled", async () => {
  const harness = await createHarness();
  await harness.command("root", "off");

  const result = await harness.tool("advisor_submit_answer", { answer: "Done." });
  assert.match(String(result.content), /disabled/i);
  assert.equal(harness.generated.length, 0);
  assert.equal((await harness.getLog("root")).entries.length, 0);
});

test("idle review still runs when the final answer differs from the released draft", async () => {
  const harness = await createHarness();
  harness.setMessages([userMessage("u1", "Task")]);
  harness.setAdvisor(() => '{"verdict":"approve","feedback":""}');

  await harness.tool("advisor_submit_answer", { answer: "Approved answer." });
  assert.equal(harness.generated.length, 1);

  harness.setMessages([
    userMessage("u1", "Task"),
    assistantMessage("a2", "Changed answer."),
  ]);
  await harness.idle("root");
  assert.equal(harness.generated.length, 2);
  const entries = (await harness.getLog("root")).entries;
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.label, "Final answer review — approve");
  assert.equal(entries[1]!.label, "Final answer review — approve");
});

test("provider request forcing gates final text and releases after approval or failure", async () => {
  const harness = await createHarness();
  harness.setMessages([userMessage("u1", "Task")]);
  const body = {
    messages: [{ role: "user", content: "Task" }],
    tools: [{ type: "function", function: { name: "advisor_submit_answer" } }],
  };

  assert.equal((await requestBody(await harness.httpRequest({ body }))).tool_choice, "required");
  const title = await requestBody(await harness.httpRequest({ body, kind: "title" }));
  assert.equal(title.tool_choice, undefined);
  const otherTool = await requestBody(
    await harness.httpRequest({
      body: { ...body, tools: [{ type: "function", function: { name: "read" } }] },
    }),
  );
  assert.equal(otherTool.tool_choice, undefined);

  await harness.command("root", "off");
  const disabled = await requestBody(await harness.httpRequest({ body }));
  assert.equal(disabled.tool_choice, undefined);
  await harness.command("root", "on");

  await harness.tool("advisor_submit_answer", { answer: "Done." });
  const released = await requestBody(await harness.httpRequest({ body }));
  assert.equal(released.tool_choice, undefined);

  const failing = await createHarness();
  failing.setMessages([userMessage("u1", "Task")]);
  failing.setAdvisor(() => {
    throw new Error("down");
  });
  await failing.tool("advisor_submit_answer", { answer: "Draft." });
  const fallback = await requestBody(await failing.httpRequest({ body }));
  assert.equal(fallback.tool_choice, undefined);
});

test("provider request forcing adapts to protocol bodies and skips thinking", async () => {
  const harness = await createHarness();
  const chatTools = [{ type: "function", function: { name: "advisor_submit_answer" } }];

  const responses = await requestBody(
    await harness.httpRequest({
      body: {
        input: [{ role: "user", content: "Task" }],
        tools: [{ type: "function", name: "advisor_submit_answer" }],
      },
    }),
  );
  assert.equal(responses.tool_choice, "required");

  const anthropic = await requestBody(
    await harness.httpRequest({
      body: { messages: [], tools: [{ name: "advisor_submit_answer", input_schema: {} }] },
    }),
  );
  assert.deepEqual(anthropic.tool_choice, { type: "any" });

  const thinking = await requestBody(
    await harness.httpRequest({
      body: {
        messages: [],
        tools: [{ name: "advisor_submit_answer", input_schema: {} }],
        thinking: { type: "enabled", budget_tokens: 1024 },
      },
    }),
  );
  assert.equal(thinking.tool_choice, undefined);

  const gemini = await requestBody(
    await harness.httpRequest({
      body: {
        contents: [],
        tools: [{ functionDeclarations: [{ name: "advisor_submit_answer" }] }],
      },
    }),
  );
  assert.deepEqual(gemini.toolConfig, { functionCallingConfig: { mode: "ANY" } });

  const explicit = await requestBody(
    await harness.httpRequest({
      body: { messages: [], tools: chatTools, tool_choice: "auto" },
    }),
  );
  assert.equal(explicit.tool_choice, "auto");

  const malformed = await harness.httpRequest({ body: "{not json" });
  assert.equal(await malformed.text(), "{not json");
});

test("unconfigured decision model keeps Advisor disabled and avoids fail-closed asks", async () => {
  const harness = await createHarness({ model: "", decisionModel: "" });

  assert.equal((await harness.getState("root")).enabled, false);
  const event: MockPermission = {
    sessionID: "root",
    action: "shell",
    resources: ["npm test"],
    effect: "allow",
  };
  await harness.permission(event);
  assert.equal(event.effect, "allow");
  assert.equal(event.message, undefined);
  assert.equal(harness.decisionRequests.length, 0);

  const context = await harness.context("root");
  assert.equal(context.tools["advisor_submit_answer"], undefined);

  await harness.command("root", "on");
  assert.match(String(toasts(harness).at(-1)?.message), /decision model is configured/i);
});

test("/advisor on requires a valid decision model but allows a missing review model", async () => {
  const invalid = await createHarness({ decisionModel: "invalid" });
  await invalid.command("root", "on");
  assert.equal((await invalid.getState("root")).enabled, false);
  assert.match(String(toasts(invalid).at(-1)?.message), /No valid Advisor decision model/);

  const noReviewModel = await createHarness({ model: "", defaultEnabled: false });
  await noReviewModel.command("root", "on");
  assert.equal((await noReviewModel.getState("root")).enabled, true);
});

test("review logs expire after logRetentionDays and are pruned on startup and append", async () => {
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const oldEntry = {
    time: now - 15 * day,
    kind: "tool",
    label: "old entry",
    detail: "old",
  };
  const recentEntry = {
    time: now - day,
    kind: "tool",
    label: "recent entry",
    detail: "recent",
  };

  const harness = await createHarness(
    { logRetentionDays: 14 },
    { "log/root": [oldEntry, recentEntry] },
  );
  assert.deepEqual((await harness.getLog("root")).entries, [recentEntry]);
  assert.deepEqual(harness.getStored("log/root"), [recentEntry]);

  harness.setStored("log/root", [oldEntry, recentEntry]);
  await allowShell(harness, "git status");
  const stored = harness.getStored("log/root") as ReviewLogEntry[];
  assert.equal(stored.some((entry) => entry.label === "old entry"), false);
  assert.equal(stored.length, 2);
});

test("rejected forced tool choice disables forcing and retries once", async () => {
  const harness = await createHarness();
  const body = {
    messages: [{ role: "user", content: "Task" }],
    tools: [{ type: "function", function: { name: "advisor_submit_answer" } }],
  };
  assert.equal((await requestBody(await harness.httpRequest({ body }))).tool_choice, "required");

  await harness.httpResponse({
    status: 400,
    body: '{"error":{"message":"Invalid value for tool_choice"}}',
  });
  assert.deepEqual(await harness.retry({ attempt: 1 }), { retry: true, delay: 0 });

  const after = await requestBody(await harness.httpRequest({ body }));
  assert.equal(after.tool_choice, undefined);
  const otherModel = await requestBody(
    await harness.httpRequest({
      body,
      model: { providerID: "provider", id: "alternate-model" },
    }),
  );
  assert.equal(otherModel.tool_choice, "required");
});

test("unrelated 400 responses do not disable forcing or trigger a retry", async () => {
  const harness = await createHarness();
  const body = {
    messages: [{ role: "user", content: "Task" }],
    tools: [{ type: "function", function: { name: "advisor_submit_answer" } }],
  };
  assert.equal((await requestBody(await harness.httpRequest({ body }))).tool_choice, "required");

  await harness.httpResponse({
    status: 400,
    body: '{"error":{"message":"context length exceeded"}}',
  });
  assert.deepEqual(await harness.retry({ attempt: 1 }), { retry: false });

  const after = await requestBody(await harness.httpRequest({ body }));
  assert.equal(after.tool_choice, "required");
});

test("websocket request forcing gates tool choice and releases after approval or failure", async () => {
  const harness = await createHarness();
  const frame = wsRequestFrame();

  assert.equal(
    (JSON.parse(await harness.wsSend({ frame })) as Record<string, unknown>).tool_choice,
    "required",
  );

  const title = JSON.parse(await harness.wsSend({ frame, kind: "title" })) as Record<
    string,
    unknown
  >;
  assert.equal(title.tool_choice, undefined);

  const inherited = JSON.parse(
    await harness.wsSend({
      frame: JSON.stringify({
        type: "response.create",
        input: [{ role: "user", content: "Continue" }],
        previous_response_id: "resp_previous",
      }),
    }),
  ) as Record<string, unknown>;
  assert.equal(inherited.tool_choice, "required");

  await harness.command("root", "off");
  assert.equal(
    (JSON.parse(await harness.wsSend({ frame })) as Record<string, unknown>).tool_choice,
    undefined,
  );
  await harness.command("root", "on");

  await harness.tool("advisor_submit_answer", { answer: "Done." });
  assert.equal(
    (JSON.parse(await harness.wsSend({ frame })) as Record<string, unknown>).tool_choice,
    undefined,
  );

  const failing = await createHarness();
  failing.setAdvisor(() => {
    throw new Error("down");
  });
  await failing.tool("advisor_submit_answer", { answer: "Draft." });
  assert.equal(
    (JSON.parse(await failing.wsSend({ frame })) as Record<string, unknown>).tool_choice,
    undefined,
  );
});

test("rejected websocket tool choice disables forcing and retries once", async () => {
  const harness = await createHarness();
  const frame = wsRequestFrame();

  assert.equal(
    (JSON.parse(await harness.wsSend({ frame })) as Record<string, unknown>).tool_choice,
    "required",
  );
  await harness.wsReceive({
    frame: JSON.stringify({ type: "error", error: { message: "Invalid tool_choice" } }),
  });
  assert.deepEqual(await harness.retry({ attempt: 1 }), { retry: true, delay: 0 });

  assert.equal(
    (JSON.parse(await harness.wsSend({ frame })) as Record<string, unknown>).tool_choice,
    undefined,
  );
  const otherModel = JSON.parse(
    await harness.wsSend({
      frame,
      model: { providerID: "provider", id: "alternate-model" },
    }),
  ) as Record<string, unknown>;
  assert.equal(otherModel.tool_choice, "required");
});

test("websocket receive redacts and captures advisor submit arguments", async () => {
  const harness = await createHarness();
  harness.setMessages([userMessage("u1", "Task")]);
  await harness.wsSend({ frame: wsRequestFrame() });

  const itemID = "fc_submit";
  const callID = "call_submit";
  const full = JSON.stringify({ answer: "Final answer." });

  await harness.wsReceive({
    frame: JSON.stringify({ type: "response.created", response: { id: "resp_1" } }),
  });
  const added = JSON.parse(
    await harness.wsReceive({
      frame: JSON.stringify({
        type: "response.output_item.added",
        item: {
          type: "function_call",
          id: itemID,
          call_id: callID,
          name: "advisor_submit_answer",
          arguments: "",
        },
      }),
    }),
  ) as { item: Record<string, unknown> };
  assert.equal(added.item.arguments, '{"answer":"[withheld]"}');

  const delta = JSON.parse(
    await harness.wsReceive({
      frame: JSON.stringify({
        type: "response.function_call_arguments.delta",
        item_id: itemID,
        delta: full,
      }),
    }),
  ) as Record<string, unknown>;
  assert.equal(delta.delta, "");

  const done = JSON.parse(
    await harness.wsReceive({
      frame: JSON.stringify({
        type: "response.function_call_arguments.done",
        item_id: itemID,
        arguments: full,
      }),
    }),
  ) as Record<string, unknown>;
  assert.equal(done.arguments, '{"answer":"[withheld]"}');

  const itemDone = JSON.parse(
    await harness.wsReceive({
      frame: JSON.stringify({
        type: "response.output_item.done",
        item: {
          type: "function_call",
          id: itemID,
          call_id: callID,
          name: "advisor_submit_answer",
          arguments: full,
        },
      }),
    }),
  ) as { item: Record<string, unknown> };
  assert.equal(itemDone.item.arguments, '{"answer":"[withheld]"}');

  const otherTool = JSON.parse(
    await harness.wsReceive({
      frame: JSON.stringify({
        type: "response.output_item.added",
        item: {
          type: "function_call",
          id: "fc_other",
          call_id: "call_other",
          name: "shell",
          arguments: '{"command":"ls"}',
        },
      }),
    }),
  ) as { item: Record<string, unknown> };
  assert.equal(otherTool.item.arguments, '{"command":"ls"}');
  const otherDelta = JSON.parse(
    await harness.wsReceive({
      frame: JSON.stringify({
        type: "response.function_call_arguments.delta",
        item_id: "fc_other",
        delta: "x",
      }),
    }),
  ) as Record<string, unknown>;
  assert.equal(otherDelta.delta, "x");

  const completed = JSON.parse(
    await harness.wsReceive({
      frame: JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_1",
          output: [
            {
              type: "function_call",
              id: itemID,
              call_id: callID,
              name: "advisor_submit_answer",
              arguments: full,
            },
          ],
        },
      }),
    }),
  ) as { response: { output: Record<string, unknown>[] } };
  assert.equal(completed.response.output[0]!.arguments, '{"answer":"[withheld]"}');

  const result = await harness.tool(
    "advisor_submit_answer",
    { answer: "[withheld]" },
    { callID },
  );
  assert.match(String(result.content), /approved/i);
  assert.equal(harness.generated.length, 1);
  assert.match(harness.generated[0]!.prompt, /## Draft response\nFinal answer\./);

  await harness.wsSend({ frame: wsRequestFrame() });
  const passthrough = JSON.parse(
    await harness.wsReceive({
      frame: JSON.stringify({
        type: "response.output_item.added",
        item: {
          type: "function_call",
          id: "fc_after",
          call_id: "call_after",
          name: "advisor_submit_answer",
          arguments: full,
        },
      }),
    }),
  ) as { item: Record<string, unknown> };
  assert.equal(passthrough.item.arguments, full);
});

test("websocket placeholder without a captured answer is rejected", async () => {
  const harness = await createHarness();
  await harness.wsSend({ frame: wsRequestFrame() });

  const result = await harness.tool("advisor_submit_answer", { answer: "[withheld]" });
  assert.match(String(result.content), /Provide the complete final answer/);
  assert.equal(harness.generated.length, 0);
});

test("websocket review revision injects the withheld draft and approval releases verbatim", async () => {
  const harness = await createHarness();
  harness.setMessages([userMessage("u1", "Task")]);
  const replies = [
    '{"verdict":"revise","feedback":"Be more specific."}',
    '{"verdict":"approve","feedback":""}',
  ];
  harness.setAdvisor(() => replies.shift()!);

  await harness.wsSend({ frame: wsRequestFrame() });
  const first = await sendHiddenSubmitFrames(harness, "First draft.");
  const revised = await harness.tool(
    "advisor_submit_answer",
    { answer: "[withheld]" },
    { callID: first.callID },
  );
  assert.match(String(revised.content), /Be more specific\./);

  let context = await harness.context("root", {
    messages: [
      {
        type: "assistant",
        content: [
          {
            type: "tool-call",
            id: first.callID,
            name: "advisor_submit_answer",
            input: { answer: "[withheld]" },
          },
        ],
      },
    ],
  });
  assert.ok(context.tools["advisor_submit_answer"]);
  assert.ok(context.system.some((part) => part.text.includes("First draft.")));
  assert.deepEqual(context.messages[0]!.content![0]!.input, { answer: "First draft." });

  await harness.wsSend({ frame: wsRequestFrame() });
  const second = await sendHiddenSubmitFrames(harness, "Second draft.", {
    itemID: "fc_submit_2",
    callID: "call_submit_2",
  });
  const approved = await harness.tool(
    "advisor_submit_answer",
    { answer: "[withheld]" },
    { callID: second.callID },
  );
  assert.match(String(approved.content), /approved/i);

  context = await harness.context("root", {
    messages: [
      {
        type: "assistant",
        content: [
          {
            type: "tool-call",
            id: second.callID,
            name: "advisor_submit_answer",
            input: { answer: "[withheld]" },
          },
        ],
      },
    ],
  });
  assert.ok(context.tools["advisor_submit_answer"]);
  assert.ok(context.system.some((part) => part.text.includes("Second draft.")));
  assert.ok(context.system.some((part) => part.text.includes("verbatim")));
  assert.deepEqual(context.messages[0]!.content![0]!.input, { answer: "Second draft." });
});
