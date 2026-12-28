import type { SessionMessageInfo } from "@opencode/client";
import { Plugin } from "@opencode/plugin";
import {
  AdvisorConfigError,
  buildActionReviewQuestions,
  buildDecisionInput,
  buildDenialGuidancePrompt,
  buildFinalReviewPrompt,
  evaluateHeuristics,
  formatReviewContext,
  formatReviewMessage,
  formatTranscript,
  mergeEffect,
  parseDecisionReview,
  parseDenialGuidance,
  parseFinalReview,
  parseModelSelector,
  readConfig,
  resolveState,
  type ActionReview,
  type AdvisorConfig,
  type AdvisorState,
  type FinalReview,
  type ReviewLogEntry,
  type SessionOverride,
  type ToastLevel,
  withRetry,
} from "./core.ts";
import { AdvisorRpc } from "./rpc.ts";

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];
type StorageValue = Parameters<PluginContext["storage"]["set"]>[1];

interface ResolvedSession {
  readonly rootSessionID: string;
  readonly state: AdvisorState;
}

interface TurnState {
  rounds: number;
  lastReviewed?: string;
  releasedDraft?: string;
  approvedDraft?: string;
  previousDraft?: string;
  forceApplied?: boolean;
  forceRejected?: boolean;
  wsGate?: boolean;
  wsHasSubmitTool?: boolean;
}

interface SubmitItemState {
  callID?: string;
  raw: string;
}

const SUBMIT_TOOL_NAME = "advisor_submit_answer";
const WITHHELD_ANSWER = "[withheld]";
const WITHHELD_SUBMIT_ARGS = JSON.stringify({ answer: WITHHELD_ANSWER });
const SUBMIT_TOOL_DESCRIPTION =
  "Submit the complete final answer for Advisor review before finishing the turn. Write the complete final answer in the answer field and call this only when it is ready.";
const SUBMIT_TOOL_INSTRUCTIONS = `Advisor mode is active for this session. You may write brief progress commentary as normal assistant text while working. Do not provide your final answer as normal assistant text. When you are ready to give the final answer, call the "${SUBMIT_TOOL_NAME}" tool and put the complete final answer in its answer field. Never repeat the final answer in commentary text. If the tool returns revision feedback, revise your answer and call "${SUBMIT_TOOL_NAME}" again with the complete revised answer. If the tool approves your answer, your next message must contain only the approved answer text, verbatim. If the tool says Advisor review is unavailable or the revision limit was reached, finish with your best final answer.`;

interface DenialRecord {
  readonly action: string;
  readonly resources: readonly string[];
  readonly message: string;
}

interface DenialState {
  count: number;
  recent: DenialRecord[];
}

const MAX_CONSECUTIVE_DENIALS = 3;
const MAX_DENIAL_SUMMARY_CHARS = 240;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function formatError(error: unknown): string {
  return truncate(error instanceof Error ? error.message : String(error), 300);
}

function normalizeDraft(text: string): string {
  return text.trim();
}

function modelKey(model: { providerID: string; id: string; variant?: string }): string {
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`;
}

function toolsContainSubmitTool(tools: unknown): boolean {
  if (!Array.isArray(tools)) return false;
  return tools.some((tool) => {
    if (!isRecord(tool)) return false;
    if (tool.name === SUBMIT_TOOL_NAME) return true;
    if (isRecord(tool.function) && tool.function.name === SUBMIT_TOOL_NAME) return true;
    if (Array.isArray(tool.functionDeclarations)) {
      return tool.functionDeclarations.some(
        (entry) => isRecord(entry) && entry.name === SUBMIT_TOOL_NAME,
      );
    }
    return false;
  });
}

function containsSubmitTool(body: unknown): boolean {
  if (!isRecord(body)) return false;
  if (toolsContainSubmitTool(body.tools)) return true;
  if (!Array.isArray(body.input)) return false;
  return body.input.some(
    (item) =>
      isRecord(item) && item.type === "additional_tools" && toolsContainSubmitTool(item.tools),
  );
}

function forceToolChoice(
  body: unknown,
  assumeSubmitTool = false,
): Record<string, unknown> | undefined {
  if (!isRecord(body) || (!assumeSubmitTool && !containsSubmitTool(body))) return undefined;
  if (body.tool_choice !== undefined || body.toolConfig !== undefined) return undefined;

  if (Array.isArray(body.contents)) {
    return { ...body, toolConfig: { functionCallingConfig: { mode: "ANY" } } };
  }
  const anthropicTools =
    Array.isArray(body.tools) &&
    body.tools.some((tool) => isRecord(tool) && isRecord(tool.input_schema));
  if (anthropicTools) {
    const thinking = body.thinking;
    if (isRecord(thinking) && thinking.type !== "disabled") return undefined;
    return { ...body, tool_choice: { type: "any" } };
  }
  if (Array.isArray(body.messages) || body.input !== undefined) {
    return { ...body, tool_choice: "required" };
  }
  return undefined;
}

const TOOL_CHOICE_ERROR = /tool[_\s-]?(?:choice|config)|function[_\s-]?calling/i;

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isSubmitToolItem(item: unknown): item is Record<string, unknown> {
  return isRecord(item) && item.type === "function_call" && item.name === SUBMIT_TOOL_NAME;
}

function parseCapturedAnswer(raw: string): string | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (isRecord(value) && typeof value.answer === "string") return value.answer;
  } catch {
    // Partial or malformed tool arguments.
  }
  return undefined;
}

function isToolChoiceErrorEvent(event: Record<string, unknown>): boolean {
  if (event.type !== "error" && event.type !== "response.failed") return false;
  try {
    return TOOL_CHOICE_ERROR.test(JSON.stringify(event));
  } catch {
    return false;
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Advisor timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function lastAssistantDraft(
  messages: readonly SessionMessageInfo[],
): { id: string; text: string } | undefined {
  const message = [...messages].reverse().find((item) => item.type === "assistant");
  if (!message || message.type !== "assistant") return undefined;
  const text = message.content
    .filter((content) => content.type === "text")
    .map((content) => content.text)
    .join("\n")
    .trim();
  return text ? { id: message.id, text } : undefined;
}

function statusMessage(state: AdvisorState): string {
  const decision = state.decisionModel || "not configured";
  const model = state.model || "not configured";
  const source = state.hasModelOverride ? "session override" : "configured default";
  return `Advisor is ${state.enabled ? "ON" : "OFF"} for this session tree.\nDecision model: ${decision}\nReview model: ${model} (${source})`;
}

function formatDecisionNotice(
  action: string,
  resources: readonly string[],
  review: ActionReview,
  model: string,
): string {
  const target = resources.length ? resources.join(", ") : "(none)";
  return `Reviewed ${action} ${truncate(target, 120)}: ${review.reason} · ${model}`;
}

function reviewLabel(action: string, resources: readonly string[], outcome: string): string {
  const target = resources.length ? resources.join(", ") : "(none)";
  return `${action} ${truncate(target, 120)} — ${outcome}`;
}

export default Plugin.define({
  id: "opencode-advisor",
  async setup(ctx) {
    const config: AdvisorConfig = readConfig(ctx.options);
    const turns = new Map<string, TurnState>();
    const denials = new Map<string, DenialState>();
    const sessionRoots = new Map<string, string>();
    const unsupportedForceModels = new Set<string>();
    const submitItemStates = new Map<string, SubmitItemState>();
    const submitCaptures = new Map<string, string>();
    const latestSubmitCapture = new Map<string, string>();
    const submittedAnswers = new Map<string, string>();
    const projectDirectories = [
      ...new Set(
        [ctx.location.directory, ctx.location.project.directory, ctx.location.project.canonical].filter(
          (directory) => directory.length > 0,
        ),
      ),
    ];

    const rpcRegistration = await ctx.rpc.register(AdvisorRpc, {
      getState: async (input) => {
        const value = input as { sessionID?: unknown };
        if (typeof value?.sessionID !== "string") throw new Error("sessionID is required");
        return (await resolveSession(value.sessionID)).state;
      },
      getLog: async (input) => {
        const value = input as { sessionID?: unknown };
        if (typeof value?.sessionID !== "string") throw new Error("sessionID is required");
        const rootSessionID = await resolveRoot(value.sessionID);
        return { entries: await readLog(rootSessionID) };
      },
    });

    async function toast(sessionID: string, message: string, level: ToastLevel): Promise<void> {
      try {
        await rpcRegistration.events.emit("toast", { sessionID, message, level });
      } catch (error) {
        console.warn(`opencode-advisor: failed to emit toast: ${formatError(error)}`);
      }
    }

    const logQueues = new Map<string, Promise<void>>();
    const logRetentionMs = config.logRetentionDays * 24 * 60 * 60 * 1000;

    function logKey(rootSessionID: string): string {
      return `log/${rootSessionID}`;
    }

    function parseLogEntries(value: unknown): ReviewLogEntry[] {
      if (!Array.isArray(value)) return [];
      return value.flatMap((item) => {
        if (!isRecord(item)) return [];
        if (
          typeof item.time !== "number" ||
          typeof item.label !== "string" ||
          typeof item.detail !== "string"
        ) {
          return [];
        }
        if (item.kind !== "tool" && item.kind !== "final" && item.kind !== "halt") return [];
        return [{ time: item.time, kind: item.kind, label: item.label, detail: item.detail }];
      });
    }

    function retainLogEntries(
      entries: readonly ReviewLogEntry[],
      now = Date.now(),
    ): ReviewLogEntry[] {
      const cutoff = now - logRetentionMs;
      return entries.filter((entry) => entry.time >= cutoff);
    }

    async function readLog(rootSessionID: string): Promise<ReviewLogEntry[]> {
      const value = await ctx.storage.get(logKey(rootSessionID));
      return retainLogEntries(parseLogEntries(value));
    }

    async function prunePersistedLogs(): Promise<void> {
      let after: string | undefined;
      do {
        const page = await ctx.storage.scan({
          prefix: "log/",
          ...(after ? { after } : {}),
        });
        for (const item of page.entries) {
          const entries = parseLogEntries(item.value);
          const kept = retainLogEntries(entries);
          if (kept.length === entries.length) continue;
          if (kept.length === 0) {
            await ctx.storage.remove(item.key);
          } else {
            await ctx.storage.set(item.key, kept as unknown as StorageValue);
          }
        }
        after = page.next;
      } while (after);
    }

    await prunePersistedLogs().catch((error) => {
      console.warn(`opencode-advisor: failed to prune review logs: ${formatError(error)}`);
    });

    async function appendLog(
      rootSessionID: string,
      kind: ReviewLogEntry["kind"],
      label: string,
      detail: string,
    ): Promise<void> {
      const run = async (): Promise<void> => {
        try {
          const entry: ReviewLogEntry = {
            time: Date.now(),
            kind,
            label: truncate(label, 300),
            detail: truncate(detail, 4000),
          };
          const entries = [...(await readLog(rootSessionID)), entry];
          await ctx.storage.set(logKey(rootSessionID), entries as unknown as StorageValue);
        } catch (error) {
          console.warn(`opencode-advisor: failed to persist review log: ${formatError(error)}`);
          return;
        }
        try {
          await rpcRegistration.events.emit("log", { rootSessionID });
        } catch (error) {
          console.warn(`opencode-advisor: failed to emit log update: ${formatError(error)}`);
        }
      };
      const previous = logQueues.get(rootSessionID) ?? Promise.resolve();
      const next = previous.then(run);
      logQueues.set(rootSessionID, next);
      await next;
      if (logQueues.get(rootSessionID) === next) logQueues.delete(rootSessionID);
    }

    async function emitChanged(rootSessionID: string): Promise<void> {
      try {
        await rpcRegistration.events.emit("changed", { rootSessionID });
      } catch (error) {
        console.warn(`opencode-advisor: failed to emit state change: ${formatError(error)}`);
      }
    }

    function turnState(sessionID: string): TurnState {
      let state = turns.get(sessionID);
      if (!state) {
        state = { rounds: 0 };
        turns.set(sessionID, state);
      }
      return state;
    }

    function submitScopeKey(sessionID: string, id: string): string {
      return `${sessionID}:${id}`;
    }

    function clearSubmitItemStates(sessionID: string): void {
      const prefix = `${sessionID}:`;
      for (const key of submitItemStates.keys()) {
        if (key.startsWith(prefix)) submitItemStates.delete(key);
      }
    }

    function clearSubmitState(sessionID: string): void {
      latestSubmitCapture.delete(sessionID);
      const prefix = `${sessionID}:`;
      for (const map of [submitItemStates, submitCaptures]) {
        for (const key of map.keys()) {
          if (key.startsWith(prefix)) map.delete(key);
        }
      }
    }

    function syncSubmitCapture(sessionID: string, state: SubmitItemState): void {
      if (state.callID) {
        submitCaptures.set(submitScopeKey(sessionID, state.callID), state.raw);
      }
      if (state.raw) latestSubmitCapture.set(sessionID, state.raw);
    }

    function recordSubmitItem(
      sessionID: string,
      item: Record<string, unknown>,
      raw: string | undefined,
    ): SubmitItemState {
      const itemID = typeof item.id === "string" ? item.id : undefined;
      const callID = typeof item.call_id === "string" ? item.call_id : undefined;
      const key = itemID ? submitScopeKey(sessionID, itemID) : undefined;
      const state = (key ? submitItemStates.get(key) : undefined) ?? { raw: "" };
      if (callID) state.callID = callID;
      if (raw !== undefined) state.raw = raw;
      if (itemID) submitItemStates.set(submitScopeKey(sessionID, itemID), state);
      syncSubmitCapture(sessionID, state);
      return state;
    }

    function rewriteSubmitArguments(
      parsed: Record<string, unknown>,
      sessionID: string,
    ): boolean {
      const type = parsed.type;
      if (type === "response.output_item.added" || type === "response.output_item.done") {
        const item = parsed.item;
        if (!isRecord(item) || item.type !== "function_call" || item.name !== SUBMIT_TOOL_NAME) {
          return false;
        }
        const raw = typeof item.arguments === "string" ? item.arguments : undefined;
        recordSubmitItem(sessionID, item, raw);
        item.arguments = WITHHELD_SUBMIT_ARGS;
        return true;
      }
      if (type === "response.function_call_arguments.delta") {
        const itemID = typeof parsed.item_id === "string" ? parsed.item_id : undefined;
        const state = itemID
          ? submitItemStates.get(submitScopeKey(sessionID, itemID))
          : undefined;
        if (!state || typeof parsed.delta !== "string") return false;
        state.raw += parsed.delta;
        syncSubmitCapture(sessionID, state);
        parsed.delta = "";
        return true;
      }
      if (type === "response.function_call_arguments.done") {
        const itemID = typeof parsed.item_id === "string" ? parsed.item_id : undefined;
        const state = itemID
          ? submitItemStates.get(submitScopeKey(sessionID, itemID))
          : undefined;
        if (!state) return false;
        if (typeof parsed.arguments === "string") state.raw = parsed.arguments;
        syncSubmitCapture(sessionID, state);
        parsed.arguments = WITHHELD_SUBMIT_ARGS;
        return true;
      }
      if (type === "response.completed" || type === "response.incomplete") {
        const response = parsed.response;
        if (!isRecord(response) || !Array.isArray(response.output)) return false;
        let changed = false;
        for (const item of response.output) {
          if (!isSubmitToolItem(item)) continue;
          const raw = typeof item.arguments === "string" ? item.arguments : undefined;
          recordSubmitItem(sessionID, item, raw);
          item.arguments = WITHHELD_SUBMIT_ARGS;
          changed = true;
        }
        return changed;
      }
      return false;
    }

    function takeSubmitCapture(sessionID: string, callID?: string): string | undefined {
      let raw: string | undefined;
      if (callID) {
        const key = submitScopeKey(sessionID, callID);
        raw = submitCaptures.get(key);
        if (raw !== undefined) submitCaptures.delete(key);
      }
      if (raw === undefined && turns.get(sessionID)?.wsGate) {
        raw = latestSubmitCapture.get(sessionID);
      }
      if (raw !== undefined && latestSubmitCapture.get(sessionID) === raw) {
        latestSubmitCapture.delete(sessionID);
      }
      return raw;
    }

    function isWithheldToolInput(input: unknown): boolean {
      return isRecord(input) && input.answer === WITHHELD_ANSWER;
    }

    function restoreSubmitInputs(sessionID: string, messages: readonly unknown[]): void {
      for (const message of messages) {
        if (!isRecord(message) || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
          if (
            !isRecord(part) ||
            part.type !== "tool-call" ||
            part.name !== SUBMIT_TOOL_NAME ||
            !isWithheldToolInput(part.input) ||
            typeof part.id !== "string"
          ) {
            continue;
          }
          const answer = submittedAnswers.get(submitScopeKey(sessionID, part.id));
          if (answer !== undefined) part.input = { answer };
        }
      }
    }

    function clearSubmittedAnswers(sessionID: string): void {
      const prefix = `${sessionID}:`;
      for (const key of submittedAnswers.keys()) {
        if (key.startsWith(prefix)) submittedAnswers.delete(key);
      }
    }

    function resetDenials(sessionID: string): void {
      denials.delete(sessionID);
    }

    function recordDenial(
      sessionID: string,
      action: string,
      resources: readonly string[],
      message: string,
    ): DenialState {
      const current = denials.get(sessionID) ?? { count: 0, recent: [] };
      current.count += 1;
      current.recent = [...current.recent, { action, resources, message }].slice(
        -MAX_CONSECUTIVE_DENIALS,
      );
      denials.set(sessionID, current);
      return current;
    }

    function formatDenialSummary(state: DenialState): string {
      const lines = state.recent.map((record, index) => {
        const resources = record.resources.length ? record.resources.join(", ") : "(none)";
        return `${index + 1}. ${record.action}: ${truncate(resources, 120)} — ${truncate(
          record.message,
          MAX_DENIAL_SUMMARY_CHARS,
        )}`;
      });
      return `Advisor halted this session after ${MAX_CONSECUTIVE_DENIALS} consecutive denied actions with no approved action in between.\n\n${lines.join(
        "\n",
      )}`;
    }

    async function haltSession(sessionID: string, state: DenialState): Promise<void> {
      await toast(sessionID, formatDenialSummary(state), "error");
      setTimeout(() => {
        void ctx.session.interrupt({ sessionID, resume: false }).catch((error) => {
          console.warn(`opencode-advisor: failed to interrupt session: ${formatError(error)}`);
        });
      }, 0);
    }

    async function resolveRoot(sessionID: string): Promise<string> {
      const visited = new Set<string>();
      let current = sessionID;
      for (;;) {
        if (visited.has(current)) throw new Error("Session parent cycle detected");
        visited.add(current);
        const session = await ctx.session.get({ sessionID: current });
        if (!session.parentID) {
          for (const id of visited) sessionRoots.set(id, current);
          return current;
        }
        current = session.parentID;
      }
    }

    async function loadOverride(rootSessionID: string): Promise<SessionOverride> {
      const value = await ctx.storage.get(`session/${rootSessionID}`);
      if (!isRecord(value)) return {};
      return {
        ...(typeof value.enabled === "boolean" ? { enabled: value.enabled } : {}),
        ...(typeof value.model === "string" && value.model ? { model: value.model } : {}),
      };
    }

    async function saveOverride(
      rootSessionID: string,
      patch: { enabled?: boolean; model?: string },
    ): Promise<void> {
      const key = `session/${rootSessionID}`;
      const next = { ...(await loadOverride(rootSessionID)), ...patch };
      if (Object.keys(next).length === 0) {
        await ctx.storage.remove(key);
        return;
      }
      await ctx.storage.set(key, next as StorageValue);
    }

    async function resolveSession(sessionID: string): Promise<ResolvedSession> {
      const rootSessionID = await resolveRoot(sessionID);
      return {
        rootSessionID,
        state: resolveState(rootSessionID, config, await loadOverride(rootSessionID)),
      };
    }

    async function callAdvisor(prompt: string, model: string): Promise<string> {
      if (!model) throw new AdvisorConfigError("No Advisor model is configured");
      const selector = parseModelSelector(model);
      if (!selector) throw new AdvisorConfigError(`Invalid Advisor model selector: ${model}`);
      const result = await withTimeout(
        ctx.experimental.generate.text({ model: selector, prompt }),
        config.timeoutMs,
      );
      return result.text;
    }

    async function reviewActionWithModel(
      sessionID: string,
      action: string,
      resources: readonly string[],
      metadata?: unknown,
    ): Promise<ActionReview> {
      if (!config.decisionModel) throw new AdvisorConfigError("No Advisor decision model is configured");
      const selector = parseModelSelector(config.decisionModel);
      if (!selector) {
        throw new AdvisorConfigError(`Invalid Advisor decision model selector: ${config.decisionModel}`);
      }
      const messages = await ctx.session.context({ sessionID });
      const result = await withTimeout(
        ctx.experimental.generate.decisions({
          model: selector,
          input: [
            {
              type: "text",
              text: buildDecisionInput(formatReviewContext(messages), action, resources, metadata),
            },
          ],
          questions: buildActionReviewQuestions(),
        }),
        config.decisionTimeoutMs,
      );
      return parseDecisionReview(result);
    }

    async function requestDenialGuidance(
      sessionID: string,
      model: string,
      action: string,
      resources: readonly string[],
      metadata: unknown,
      localReason: string,
    ): Promise<string> {
      const messages = await ctx.session.context({ sessionID });
      const prompt = buildDenialGuidancePrompt(
        formatTranscript(messages),
        action,
        resources,
        metadata,
        localReason,
      );
      return withRetry(async () => parseDenialGuidance(await callAdvisor(prompt, model)));
    }

    async function reviewFinal(
      messages: readonly SessionMessageInfo[],
      model: string,
      draft: string,
      excludeMessageID: string,
    ): Promise<FinalReview> {
      const prompt = buildFinalReviewPrompt(formatTranscript(messages, excludeMessageID), draft);
      return withRetry(async () => parseFinalReview(await callAdvisor(prompt, model)));
    }

    async function validateModel(selector: string): Promise<{ selector: string } | { error: string }> {
      const parsed = parseModelSelector(selector);
      if (!parsed) return { error: "Use a model selector in provider/model#variant form." };
      const { data } = await ctx.model.list();
      const model = data.find(
        (item) => item.providerID === parsed.providerID && item.id === parsed.id && item.enabled,
      );
      if (!model) return { error: `Model is not available: ${parsed.providerID}/${parsed.id}` };
      if (parsed.variant && !model.variants.some((variant) => variant.id === parsed.variant)) {
        return { error: `Unknown variant for ${parsed.providerID}/${parsed.id}: ${parsed.variant}` };
      }
      return { selector: selector.trim() };
    }

    async function submitFinalAnswer(
      rawInput: unknown,
      sessionID: string,
      messageID: string,
      callID?: string,
    ): Promise<{ content: string }> {
      const value = isRecord(rawInput) ? rawInput : {};
      const capturedRaw = takeSubmitCapture(sessionID, callID);
      const capturedAnswer =
        capturedRaw !== undefined ? parseCapturedAnswer(capturedRaw) : undefined;
      const inputAnswer = typeof value.answer === "string" ? value.answer : "";
      const answer =
        capturedAnswer ?? (inputAnswer === WITHHELD_ANSWER ? "" : inputAnswer);
      if (!answer.trim()) {
        return { content: 'Provide the complete final answer in the "answer" field.' };
      }
      if (callID) submittedAnswers.set(submitScopeKey(sessionID, callID), answer);

      let session: ResolvedSession;
      try {
        session = await resolveSession(sessionID);
      } catch (error) {
        await toast(sessionID, `Advisor could not resolve this session: ${formatError(error)}`, "warning");
        return { content: "Advisor could not resolve this session, so the answer was not reviewed. Finish with your answer." };
      }
      if (!session.state.enabled) {
        return { content: "Advisor is disabled for this session. Provide your final answer normally." };
      }

      const turn = turnState(sessionID);
      if (
        turn.approvedDraft !== undefined &&
        normalizeDraft(turn.approvedDraft) === normalizeDraft(answer)
      ) {
        turn.previousDraft = undefined;
        turn.releasedDraft = answer;
        return {
          content: "Advisor already approved this answer. Send it as your final message, verbatim, with no extra commentary.",
        };
      }

      if (!session.state.model) {
        await toast(
          sessionID,
          "Advisor is enabled but no model is configured; the final answer was not reviewed.",
          "warning",
        );
        await appendLog(
          session.rootSessionID,
          "final",
          "Final answer review skipped",
          "Advisor is enabled but no model is configured; the final answer was not reviewed.",
        );
        turn.previousDraft = undefined;
        turn.releasedDraft = answer;
        return { content: "Advisor review is unavailable because no model is configured. Finish with your answer." };
      }

      let messages: readonly SessionMessageInfo[];
      try {
        messages = await ctx.session.context({ sessionID });
      } catch (error) {
        await toast(sessionID, `Advisor could not read the transcript: ${formatError(error)}`, "warning");
        await appendLog(
          session.rootSessionID,
          "final",
          "Final answer review unavailable",
          `Could not read the transcript: ${formatError(error)}`,
        );
        turn.previousDraft = undefined;
        turn.releasedDraft = answer;
        return { content: "Advisor could not read the transcript, so the answer was not reviewed. Finish with your answer." };
      }

      let review: FinalReview;
      try {
        review = await reviewFinal(messages, session.state.model, answer, messageID);
      } catch (error) {
        await toast(
          sessionID,
          `Advisor could not review the final answer: ${formatError(error)}. The turn was allowed to finish.`,
          "warning",
        );
        await appendLog(
          session.rootSessionID,
          "final",
          "Final answer review unavailable",
          `Could not review the final answer: ${formatError(error)}`,
        );
        turn.previousDraft = undefined;
        turn.releasedDraft = answer;
        return { content: "Advisor could not review this answer, so the turn may finish. Finish with your answer." };
      }

      if (review.verdict === "approve") {
        turn.approvedDraft = answer;
        turn.previousDraft = undefined;
        turn.releasedDraft = answer;
        await appendLog(
          session.rootSessionID,
          "final",
          "Final answer review — approve",
          `Model: ${session.state.model}`,
        );
        return {
          content:
            "Advisor approved this answer. Send the approved answer as your final message, verbatim, with no extra commentary.",
        };
      }

      if (turn.rounds >= config.maxRevisionRounds) {
        turn.previousDraft = undefined;
        turn.releasedDraft = answer;
        await toast(
          sessionID,
          `Advisor still requested changes after ${config.maxRevisionRounds} revision round(s). The turn finished without approval.`,
          "warning",
        );
        await appendLog(
          session.rootSessionID,
          "final",
          "Final answer review — revise (limit reached)",
          `${review.feedback}\n\nStill requested changes after ${config.maxRevisionRounds} revision round(s); the turn finished without approval.`,
        );
        return {
          content: `Advisor still requested changes after ${config.maxRevisionRounds} revision round(s). The turn may finish without approval; finish with your current answer.`,
        };
      }

      turn.releasedDraft = undefined;
      turn.previousDraft = answer;
      turn.rounds += 1;
      await appendLog(
        session.rootSessionID,
        "final",
        "Final answer review — revise",
        `${review.feedback}\nModel: ${session.state.model}`,
      );
      return {
        content: `Advisor review requested changes before this turn can finish:\n\n${review.feedback}\n\nRevise your answer to address this feedback, then call ${SUBMIT_TOOL_NAME} again with the complete revised answer. Do not output the final answer as normal text.`,
      };
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: SUBMIT_TOOL_NAME,
        description: SUBMIT_TOOL_DESCRIPTION,
        input: {
          type: "object",
          properties: {
            answer: {
              type: "string",
              description: "The complete final answer to show to the user.",
            },
          },
          required: ["answer"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) =>
          await submitFinalAnswer(input, context.sessionID, context.messageID, context.id),
      });
    });

    await ctx.session.hook("context", async (event) => {
      restoreSubmitInputs(event.sessionID, event.messages);
      let session: ResolvedSession;
      try {
        session = await resolveSession(event.sessionID);
      } catch {
        delete event.tools[SUBMIT_TOOL_NAME];
        return;
      }
      if (!session.state.enabled) {
        delete event.tools[SUBMIT_TOOL_NAME];
        return;
      }
      const turn = turns.get(event.sessionID);
      if (turn?.releasedDraft !== undefined) {
        event.system.push({
          type: "text",
          text: `The turn may finish now. Send the following final answer verbatim as your only message, with no extra commentary and no tool calls:\n\n${turn.releasedDraft}`,
        });
        return;
      }
      if (event.tools[SUBMIT_TOOL_NAME]) {
        event.system.push({ type: "text", text: SUBMIT_TOOL_INSTRUCTIONS });
        if (turn?.previousDraft !== undefined) {
          event.system.push({
            type: "text",
            text: `Your previous final-answer draft was withheld from the transcript:\n\n${turn.previousDraft}\n\nApply the Advisor feedback and call ${SUBMIT_TOOL_NAME} again with the complete revised answer in its answer field.`,
          });
          turn.previousDraft = undefined;
        }
      }
    });

    await ctx.session.hook("http.request", async (event) => {
      if (event.kind !== "primary") return;
      const existing = turns.get(event.sessionID);
      if (existing) {
        existing.forceApplied = false;
        existing.forceRejected = false;
      }

      let session: ResolvedSession;
      try {
        session = await resolveSession(event.sessionID);
      } catch {
        return;
      }
      if (!session.state.enabled) return;
      const turn = turnState(event.sessionID);
      if (turn.releasedDraft !== undefined) return;
      if (unsupportedForceModels.has(modelKey(event.model))) return;

      let body: unknown;
      try {
        body = JSON.parse(await event.request.clone().text());
      } catch {
        return;
      }
      const forced = forceToolChoice(body);
      if (!forced) return;

      const headers = new Headers(event.request.headers);
      headers.delete("content-length");
      event.request = new Request(event.request.url, {
        method: event.request.method,
        headers,
        body: JSON.stringify(forced),
        signal: event.request.signal,
      });
      turn.forceApplied = true;
    });

    await ctx.session.hook("http.response", async (event) => {
      if (event.kind !== "primary") return;
      const turn = turns.get(event.sessionID);
      if (!turn?.forceApplied) return;
      turn.forceApplied = false;
      if (event.response.status !== 400 && event.response.status !== 422) return;

      let body = "";
      try {
        body = await event.response.clone().text();
      } catch {
        return;
      }
      if (!TOOL_CHOICE_ERROR.test(body)) return;
      unsupportedForceModels.add(modelKey(event.model));
      turn.forceRejected = true;
    });

    await ctx.session.hook("experimental.ws.send", async (event) => {
      if (event.kind !== "primary") return;
      const existing = turns.get(event.sessionID);
      if (existing) {
        existing.forceApplied = false;
        existing.forceRejected = false;
      }
      const frame = parseJsonRecord(event.frame);
      if (!frame) {
        const current = turns.get(event.sessionID);
        if (current) current.wsGate = false;
        return;
      }

      let session: ResolvedSession;
      try {
        session = await resolveSession(event.sessionID);
      } catch {
        const current = turns.get(event.sessionID);
        if (current) current.wsGate = false;
        return;
      }
      const turn = turnState(event.sessionID);
      if (!session.state.enabled) {
        turn.wsGate = false;
        return;
      }
      turn.wsGate = turn.releasedDraft === undefined;
      if (!turn.wsGate) return;

      const directSubmit = containsSubmitTool(frame);
      const inheritedSubmit =
        !directSubmit &&
        frame.previous_response_id !== undefined &&
        turn.wsHasSubmitTool === true;
      turn.wsHasSubmitTool = directSubmit || inheritedSubmit;
      if (unsupportedForceModels.has(modelKey(event.model))) return;

      const forced = forceToolChoice(frame, inheritedSubmit);
      if (!forced) return;
      event.frame = JSON.stringify(forced);
      turn.forceApplied = true;
    });

    await ctx.session.hook("experimental.ws.receive", async (event) => {
      if (event.kind !== "primary") return;
      const parsed = parseJsonRecord(event.frame);
      if (!parsed) return;
      const turn = turns.get(event.sessionID);

      if (turn?.forceApplied && isToolChoiceErrorEvent(parsed)) {
        unsupportedForceModels.add(modelKey(event.model));
        turn.forceRejected = true;
        turn.forceApplied = false;
      }

      if (parsed.type === "response.created") {
        clearSubmitItemStates(event.sessionID);
        latestSubmitCapture.delete(event.sessionID);
      }
      if (!turn?.wsGate) return;
      if (rewriteSubmitArguments(parsed, event.sessionID)) {
        event.frame = JSON.stringify(parsed);
      }
    });

    await ctx.session.hook("retry", (event) => {
      const turn = turns.get(event.sessionID);
      if (!turn?.forceRejected) return;
      turn.forceRejected = false;
      event.decision = { retry: true, delay: 0 };
    });

    await ctx.session.hook("prompt", (event) => {
      turns.delete(event.sessionID);
      resetDenials(event.sessionID);
      clearSubmitState(event.sessionID);
    });

    await ctx.session.hook("experimental.idle", async (event) => {
      if (event.background.length > 0) return;
      const sessionID = event.sessionID;
      let session: ResolvedSession;
      try {
        session = await resolveSession(sessionID);
      } catch (error) {
        await toast(sessionID, `Advisor could not resolve this session: ${formatError(error)}`, "warning");
        return;
      }
      if (!session.state.enabled) return;

      let messages: readonly SessionMessageInfo[];
      try {
        messages = await ctx.session.context({ sessionID });
      } catch (error) {
        await toast(sessionID, `Advisor could not read the transcript: ${formatError(error)}`, "warning");
        await appendLog(
          session.rootSessionID,
          "final",
          "Final answer review unavailable",
          `Could not read the transcript: ${formatError(error)}`,
        );
        return;
      }
      const draft = lastAssistantDraft(messages);
      if (!draft) return;

      const turn = turnState(sessionID);
      if (turn.releasedDraft !== undefined) {
        const matches = normalizeDraft(turn.releasedDraft) === normalizeDraft(draft.text);
        turn.releasedDraft = undefined;
        if (matches) {
          turn.lastReviewed = draft.id;
          return;
        }
        turn.approvedDraft = undefined;
      }
      if (turn.lastReviewed === draft.id) return;
      turn.lastReviewed = draft.id;

      if (!session.state.model) {
        await toast(sessionID, "Advisor is enabled but no model is configured; the final answer was not reviewed.", "warning");
        await appendLog(
          session.rootSessionID,
          "final",
          "Final answer review skipped",
          "Advisor is enabled but no model is configured; the final answer was not reviewed.",
        );
        return;
      }

      let review: FinalReview;
      try {
        review = await reviewFinal(messages, session.state.model, draft.text, draft.id);
      } catch (error) {
        await toast(sessionID, `Advisor could not review the final answer: ${formatError(error)}. The turn was allowed to finish.`, "warning");
        await appendLog(
          session.rootSessionID,
          "final",
          "Final answer review unavailable",
          `Could not review the final answer: ${formatError(error)}`,
        );
        return;
      }
      if (review.verdict === "approve") {
        await appendLog(
          session.rootSessionID,
          "final",
          "Final answer review — approve",
          `Model: ${session.state.model}`,
        );
        return;
      }

      if (turn.rounds >= config.maxRevisionRounds) {
        await toast(
          sessionID,
          `Advisor still requested changes after ${config.maxRevisionRounds} revision round(s). The turn finished without approval.`,
          "warning",
        );
        await appendLog(
          session.rootSessionID,
          "final",
          "Final answer review — revise (limit reached)",
          `${review.feedback}\n\nStill requested changes after ${config.maxRevisionRounds} revision round(s); the turn finished without approval.`,
        );
        return;
      }

      await appendLog(
        session.rootSessionID,
        "final",
        "Final answer review — revise",
        `${review.feedback}\nModel: ${session.state.model}`,
      );
      turn.rounds += 1;
      try {
        await ctx.session.synthetic({
          sessionID,
          description: "Advisor review",
          text: `Advisor review requested changes before this turn can finish:\n\n${review.feedback}\n\nRevise your answer to address this feedback, then finish.`,
        });
      } catch (error) {
        await toast(sessionID, `Advisor could not request a revision: ${formatError(error)}`, "warning");
        await appendLog(
          session.rootSessionID,
          "final",
          "Final answer revision request failed",
          formatError(error),
        );
      }
    });

    await ctx.permission.hook("evaluate", async (event) => {
      const sessionID = event.sessionID;
      const reviewed = config.reviewActions.includes(event.action);

      if (!reviewed) {
        if (event.effect === "allow") resetDenials(sessionID);
        return;
      }

      let session: ResolvedSession;
      try {
        session = await resolveSession(sessionID);
      } catch (error) {
        event.effect = mergeEffect(event.effect, "ask");
        event.message = `Advisor could not resolve this session: ${formatError(error)}`;
        return;
      }
      if (!session.state.enabled) {
        if (event.effect === "allow") resetDenials(sessionID);
        return;
      }

      const heuristic = evaluateHeuristics(event.action, event.resources, {
        projectDirectories,
        allow: config.heuristicAllow,
        deny: config.heuristicDeny,
      });

      let denial: { reason: string; source: "heuristic" | "decision"; notice?: string } | undefined;
      if (heuristic?.effect === "deny") {
        denial = { reason: heuristic.reason, source: "heuristic" };
      } else if (heuristic?.effect === "allow") {
        if (event.effect === "allow") resetDenials(sessionID);
        await appendLog(
          session.rootSessionID,
          "tool",
          reviewLabel(event.action, event.resources, "allow (heuristic)"),
          "Allowed by Advisor heuristic.",
        );
        return;
      } else {
        let review: ActionReview;
        try {
          review = await reviewActionWithModel(
            sessionID,
            event.action,
            event.resources,
            event.metadata,
          );
        } catch (error) {
          event.effect = mergeEffect(event.effect, "ask");
          event.message = `Advisor decision review unavailable: ${formatError(error)}`;
          await appendLog(
            session.rootSessionID,
            "tool",
            reviewLabel(event.action, event.resources, "ask (decision review unavailable)"),
            event.message,
          );
          return;
        }
        const notice = formatDecisionNotice(
          event.action,
          event.resources,
          review,
          config.decisionModel,
        );
        if (review.effect === "allow") {
          if (event.effect === "allow") resetDenials(sessionID);
          await appendLog(
            session.rootSessionID,
            "tool",
            reviewLabel(event.action, event.resources, "allow"),
            notice,
          );
          return;
        }
        if (review.effect === "ask") {
          event.effect = mergeEffect(event.effect, "ask");
          event.message = formatReviewMessage(review);
          await appendLog(
            session.rootSessionID,
            "tool",
            reviewLabel(event.action, event.resources, "ask"),
            notice,
          );
          return;
        }
        denial = { reason: review.reason, source: "decision", notice };
      }

      const streak = recordDenial(
        sessionID,
        event.action,
        event.resources,
        denial.notice ?? denial.reason,
      );
      event.effect = mergeEffect(event.effect, "deny");
      const denyLabel = denial.source === "heuristic" ? "deny (heuristic)" : "deny";

      if (streak.count >= MAX_CONSECUTIVE_DENIALS) {
        event.message = `${denial.reason}\n\nAdvisor halted the session after ${MAX_CONSECUTIVE_DENIALS} consecutive denials with no approved action in between.`;
        await appendLog(
          session.rootSessionID,
          "tool",
          reviewLabel(event.action, event.resources, `${denyLabel} (halt threshold)`),
          event.message,
        );
        await appendLog(
          session.rootSessionID,
          "halt",
          "Session halted after 3 consecutive denials",
          formatDenialSummary(streak),
        );
        await haltSession(sessionID, streak);
        return;
      }

      let message = denial.reason;
      let toastMessage = denial.notice ?? denial.reason;
      if (session.state.model) {
        try {
          const guidance = await requestDenialGuidance(
            sessionID,
            session.state.model,
            event.action,
            event.resources,
            event.metadata,
            denial.reason,
          );
          message = `${denial.reason}\n\n${guidance}`;
          toastMessage = denial.notice ? `${denial.notice}\n\n${guidance}` : message;
        } catch (error) {
          console.warn(`opencode-advisor: denial guidance unavailable: ${formatError(error)}`);
        }
      }
      event.message = message;
      await appendLog(
        session.rootSessionID,
        "tool",
        reviewLabel(event.action, event.resources, denyLabel),
        toastMessage,
      );
      await toast(sessionID, toastMessage, "warning");
    });

    await ctx.command.transform((editor) => {
      editor.add({
        name: "advisor",
        description: "Show or change the Advisor for this session tree",
        execute: async (input) => {
          try {
            const raw = input.prompt.text.trim().replace(/^\/advisor\b/i, "").trim();
            const tokens = raw ? raw.split(/\s+/) : [];
            const verb = tokens[0]?.toLowerCase() ?? "";
            const session = await resolveSession(input.sessionID);

            if (!verb) {
              await toast(input.sessionID, statusMessage(session.state), "info");
              return;
            }
            if (verb === "log") {
              try {
                await rpcRegistration.events.emit("openLog", { sessionID: input.sessionID });
              } catch (error) {
                console.warn(`opencode-advisor: failed to open log: ${formatError(error)}`);
              }
              return;
            }
            if (verb === "on" || verb === "off") {
              const enabled = verb === "on";
              if (enabled && !parseModelSelector(session.state.decisionModel)) {
                await toast(
                  input.sessionID,
                  "No valid Advisor decision model is configured. Set decisionModel in the plugin options first.",
                  "error",
                );
                return;
              }
              await saveOverride(session.rootSessionID, { enabled });
              await emitChanged(session.rootSessionID);
              const next = await resolveSession(input.sessionID);
              await toast(input.sessionID, statusMessage(next.state), enabled ? "success" : "info");
              return;
            }
            if (verb === "model") {
              const selector = tokens.slice(1).join(" ");
              if (!selector) {
                await toast(input.sessionID, "Usage: /advisor model <provider/model#variant>", "error");
                return;
              }
              const validation = await validateModel(selector);
              if ("error" in validation) {
                await toast(input.sessionID, validation.error, "error");
                return;
              }
              await saveOverride(session.rootSessionID, { model: validation.selector });
              await emitChanged(session.rootSessionID);
              const next = await resolveSession(input.sessionID);
              await toast(input.sessionID, statusMessage(next.state), "success");
              return;
            }
            await toast(
              input.sessionID,
              "Usage: /advisor [on|off|model <provider/model#variant>|log]",
              "error",
            );
          } catch (error) {
            await toast(input.sessionID, `Advisor command failed: ${formatError(error)}`, "error");
          }
        },
      });
    });

    const eventController = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["permission.replied", "session.deleted"],
          signal: eventController.signal,
        })) {
          if (event.type === "permission.replied") {
            if (event.data.reply === "once" || event.data.reply === "always") {
              resetDenials(event.data.sessionID);
            }
          } else if (event.type === "session.deleted") {
            const deletedID = event.data.sessionID;
            const root = sessionRoots.get(deletedID) ?? deletedID;
            const isRootDeletion = root === deletedID;
            const removed = new Set<string>([deletedID]);
            if (isRootDeletion) {
              for (const [id, mappedRoot] of sessionRoots) {
                if (mappedRoot === root) removed.add(id);
              }
            }
            for (const id of removed) {
              denials.delete(id);
              turns.delete(id);
              clearSubmitState(id);
              clearSubmittedAnswers(id);
              sessionRoots.delete(id);
            }
            if (isRootDeletion) {
              try {
                await ctx.storage.remove(`session/${root}`);
              } catch (error) {
                console.warn(
                  `opencode-advisor: failed to clear session override: ${formatError(error)}`,
                );
              }
            }
          }
        }
      } catch (error) {
        if (!eventController.signal.aborted) {
          console.warn(`opencode-advisor: event subscription failed: ${formatError(error)}`);
        }
      }
    })();

    return () => {
      eventController.abort();
    };
  },
});
