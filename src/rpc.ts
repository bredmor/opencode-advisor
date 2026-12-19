import { Rpc } from "@opencode/plugin/rpc";
import type { AdvisorState, ReviewLogEntry, ToastLevel } from "./core.ts";

type SchemaType<T> = T extends string
  ? "string"
  : T extends number
    ? "number"
    : T extends boolean
      ? "boolean"
      : never;
type SchemaProperty<T> = { readonly type: SchemaType<T>; readonly [key: string]: unknown };
type SchemaProperties<T> = { readonly [K in keyof T]: SchemaProperty<T[K]> };
type MissingKeys<Union, List extends readonly unknown[]> = Exclude<Union, List[number]>;
type AssertNoMissing<Union, List extends readonly unknown[]> = [
  MissingKeys<Union, List>,
] extends [never]
  ? true
  : never;

const advisorStateRequired = [
  "rootSessionID",
  "enabled",
  "model",
  "defaultEnabled",
  "defaultModel",
  "decisionModel",
  "hasEnabledOverride",
  "hasModelOverride",
] as const;

const advisorState = {
  type: "object",
  properties: {
    rootSessionID: { type: "string" },
    enabled: { type: "boolean" },
    model: { type: "string" },
    defaultEnabled: { type: "boolean" },
    defaultModel: { type: "string" },
    decisionModel: { type: "string" },
    hasEnabledOverride: { type: "boolean" },
    hasModelOverride: { type: "boolean" },
  },
  required: advisorStateRequired,
  additionalProperties: false,
} as const satisfies {
  readonly type: "object";
  readonly properties: SchemaProperties<AdvisorState>;
  readonly required: readonly (keyof AdvisorState)[];
  readonly additionalProperties: false;
};

const logKinds = ["tool", "final", "halt"] as const satisfies readonly ReviewLogEntry["kind"][];
const toastLevels = ["info", "success", "warning", "error"] as const satisfies readonly ToastLevel[];
const reviewLogEntryRequired = ["time", "kind", "label", "detail"] as const;

const reviewLogEntry = {
  type: "object",
  properties: {
    time: { type: "number" },
    kind: { type: "string", enum: logKinds },
    label: { type: "string" },
    detail: { type: "string" },
  },
  required: reviewLogEntryRequired,
  additionalProperties: false,
} as const satisfies {
  readonly type: "object";
  readonly properties: SchemaProperties<ReviewLogEntry>;
  readonly required: readonly (keyof ReviewLogEntry)[];
  readonly additionalProperties: false;
};

const _rpcSchemaChecks: [
  AssertNoMissing<keyof AdvisorState, typeof advisorStateRequired>,
  AssertNoMissing<keyof ReviewLogEntry, typeof reviewLogEntryRequired>,
  AssertNoMissing<ReviewLogEntry["kind"], typeof logKinds>,
  AssertNoMissing<ToastLevel, typeof toastLevels>,
] = [true, true, true, true];

const sessionInput = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
  },
  required: ["sessionID"],
  additionalProperties: false,
} as const;

const rootEvent = {
  type: "object",
  properties: {
    rootSessionID: { type: "string" },
  },
  required: ["rootSessionID"],
  additionalProperties: false,
} as const;

export const AdvisorRpc = Rpc.define({
  id: "opencode-advisor",
  methods: {
    getState: {
      input: sessionInput,
      output: advisorState,
    },
    getLog: {
      input: sessionInput,
      output: {
        type: "object",
        properties: {
          entries: {
            type: "array",
            items: reviewLogEntry,
          },
        },
        required: ["entries"],
        additionalProperties: false,
      },
    },
  },
  events: {
    changed: {
      schema: rootEvent,
    },
    log: {
      schema: rootEvent,
    },
    openLog: {
      schema: sessionInput,
    },
    toast: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          message: { type: "string" },
          level: { type: "string", enum: toastLevels },
        },
        required: ["sessionID", "message", "level"],
        additionalProperties: false,
      },
    },
  },
});
