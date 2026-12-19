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
  forceApplied?: boolean;
  forceRejected?: boolean;
}

const SUBMIT_TOOL_NAME = "advisor_submit_answer";
const SUBMIT_TOOL_DESCRIPTION =
  "Submit the complete final answer for Advisor review before finishing the turn. Call this only when the final answer is ready.";
const SUBMIT_TOOL_INSTRUCTIONS = `Advisor mode is active for this session. Do not provide your final answer as normal assistant text. When you are ready to give the final answer, call the "${SUBMIT_TOOL_NAME}" tool with the complete final answer text. Intermediate progress updates while using other tools are fine, but the final answer must be submitted through the tool. If the tool returns revision feedback, revise your answer and call "${SUBMIT_TOOL_NAME}" again with the complete revised answer. If the tool approves your answer, your next message must contain only the approved answer text, verbatim. If the tool says Advisor review is unavailable or the revision limit was reached, finish with your best final answer.`;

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

function containsSubmitTool(tools: unknown): boolean {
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

function forceToolChoice(body: unknown): Record<string, unknown> | undefined {
  if (!isRecord(body) || !containsSubmitTool(body.tools)) return undefined;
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
    ): Promise<{ content: string }> {
      const value = isRecord(rawInput) ? rawInput : {};
      const answer = typeof value.answer === "string" ? value.answer : "";
      if (!answer.trim()) {
        return { content: 'Provide the complete final answer in the "answer" field.' };
      }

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
        turn.releasedDraft = answer;
        return { content: "Advisor could not review this answer, so the turn may finish. Finish with your answer." };
      }

      if (review.verdict === "approve") {
        turn.approvedDraft = answer;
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
        execute: async (input, context) =>
          await submitFinalAnswer(input, context.sessionID, context.messageID),
      });
    });

    await ctx.session.hook("context", async (event) => {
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
      if (event.tools[SUBMIT_TOOL_NAME]) {
        event.system.push({ type: "text", text: SUBMIT_TOOL_INSTRUCTIONS });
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

    await ctx.session.hook("retry", (event) => {
      const turn = turns.get(event.sessionID);
      if (!turn?.forceRejected) return;
      turn.forceRejected = false;
      event.decision = { retry: true, delay: 0 };
    });

    await ctx.session.hook("prompt", (event) => {
      turns.delete(event.sessionID);
      resetDenials(event.sessionID);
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
