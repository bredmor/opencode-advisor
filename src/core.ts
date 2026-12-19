import { isAbsolute, relative, resolve } from "node:path";
import type { PermissionEffect, SessionMessageInfo } from "@opencode/client";

export type ToastLevel = "info" | "success" | "warning" | "error";

export class AdvisorConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdvisorConfigError";
  }
}

export async function withRetry<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (error instanceof AdvisorConfigError) throw error;
    return await task();
  }
}

export interface HeuristicRule {
  readonly action: string;
  readonly pattern: string;
}

export interface HeuristicContext {
  readonly projectDirectories: readonly string[];
  readonly allow: readonly HeuristicRule[];
  readonly deny: readonly HeuristicRule[];
}

export interface HeuristicDecision {
  readonly effect: "allow" | "deny";
  readonly reason: string;
}

export interface AdvisorConfig {
  readonly model: string;
  readonly defaultEnabled: boolean;
  readonly timeoutMs: number;
  readonly maxRevisionRounds: number;
  readonly reviewActions: readonly string[];
  readonly decisionModel: string;
  readonly decisionTimeoutMs: number;
  readonly logRetentionDays: number;
  readonly heuristicAllow: readonly HeuristicRule[];
  readonly heuristicDeny: readonly HeuristicRule[];
}

export interface ModelSelector {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

export interface SessionOverride {
  readonly enabled?: boolean;
  readonly model?: string;
}

export interface AdvisorState {
  readonly rootSessionID: string;
  readonly enabled: boolean;
  readonly model: string;
  readonly defaultEnabled: boolean;
  readonly defaultModel: string;
  readonly decisionModel: string;
  readonly hasEnabledOverride: boolean;
  readonly hasModelOverride: boolean;
}

export interface ActionReview {
  readonly effect: PermissionEffect;
  readonly reason: string;
}

export interface ReviewLogEntry {
  readonly time: number;
  readonly kind: "tool" | "final" | "halt";
  readonly label: string;
  readonly detail: string;
}

export interface ReviewLogDescription {
  readonly status: string;
  readonly subject: string;
  readonly tone: "success" | "error" | "warning";
}

function describeOutcome(outcome: string): Pick<ReviewLogDescription, "status" | "tone"> {
  const word = outcome.split(/[\s(]/, 1)[0]?.toLowerCase() ?? "";
  if (word === "allow" || word === "approve") return { status: "Approved", tone: "success" };
  if (word === "deny" || word === "revise") return { status: "Denied", tone: "error" };
  if (word === "ask") return { status: "Ask", tone: "warning" };
  if (word === "unavailable") return { status: "Unavailable", tone: "warning" };
  if (word === "skipped") return { status: "Skipped", tone: "warning" };
  if (word === "failed") return { status: "Failed", tone: "warning" };
  return {
    status: outcome ? `${outcome[0]!.toUpperCase()}${outcome.slice(1)}` : "Reviewed",
    tone: "warning",
  };
}

export function describeReviewLogEntry(entry: ReviewLogEntry): ReviewLogDescription {
  if (entry.kind === "halt") {
    return { status: "Denied", subject: entry.label, tone: "error" };
  }
  const separator = entry.label.indexOf(" — ");
  if (separator >= 0) {
    const left = entry.label.slice(0, separator);
    const subject =
      entry.kind === "tool" ? left.slice(Math.max(0, left.indexOf(" ") + 1)) : left;
    return { ...describeOutcome(entry.label.slice(separator + 3)), subject };
  }
  const suffix = ["unavailable", "skipped", "failed"].find((word) =>
    entry.label.toLowerCase().endsWith(` ${word}`),
  );
  if (suffix) {
    return {
      ...describeOutcome(suffix),
      subject: entry.label.slice(0, -(suffix.length + 1)),
    };
  }
  return { status: "Reviewed", subject: entry.label, tone: "warning" };
}

export interface FinalReview {
  readonly verdict: "approve" | "revise";
  readonly feedback: string;
}

export const DEFAULT_REVIEW_ACTIONS = ["shell", "edit", "webfetch", "websearch", "subagent"] as const;
export const MAX_TRANSCRIPT_CHARS = 60_000;
export const MAX_REVIEW_CONTEXT_CHARS = 4_000;
const MAX_ENTRY_CHARS = 20_000;
const MAX_TOOL_CHARS = 3_000;
const MAX_REVIEW_ENTRY_CHARS = 1_500;
const MAX_REVIEW_TOOL_CHARS = 600;
const MAX_REVIEW_METADATA_CHARS = 1_000;

function readHeuristicRules(value: unknown): readonly HeuristicRule[] {
  if (!Array.isArray(value)) return [];
  const rules: HeuristicRule[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.action !== "string" || typeof record.pattern !== "string") continue;
    const action = record.action.trim();
    const pattern = record.pattern.trim();
    if (action && pattern) rules.push({ action, pattern });
  }
  return rules;
}

export function readConfig(options: Readonly<Record<string, unknown>>): AdvisorConfig {
  const timeout = options.timeoutMs;
  const rounds = options.maxRevisionRounds;
  const actions = options.reviewActions;
  const decisionTimeout = options.decisionTimeoutMs;
  const logRetention = options.logRetentionDays;

  return {
    model: typeof options.model === "string" ? options.model.trim() : "",
    defaultEnabled: typeof options.defaultEnabled === "boolean" ? options.defaultEnabled : true,
    timeoutMs: typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : 30_000,
    maxRevisionRounds:
      typeof rounds === "number" && Number.isInteger(rounds) && rounds >= 0 ? rounds : 2,
    reviewActions:
      Array.isArray(actions) && actions.every((action) => typeof action === "string")
        ? actions.filter((action) => action.length > 0)
        : DEFAULT_REVIEW_ACTIONS,
    decisionModel: typeof options.decisionModel === "string" ? options.decisionModel.trim() : "",
    decisionTimeoutMs:
      typeof decisionTimeout === "number" && Number.isFinite(decisionTimeout) && decisionTimeout > 0
        ? decisionTimeout
        : 5_000,
    logRetentionDays:
      typeof logRetention === "number" && Number.isFinite(logRetention) && logRetention > 0
        ? logRetention
        : 14,
    heuristicAllow: readHeuristicRules(options.heuristicAllow),
    heuristicDeny: readHeuristicRules(options.heuristicDeny),
  };
}

export function parseModelSelector(value: string): ModelSelector | undefined {
  const selector = value.trim();
  const slash = selector.indexOf("/");
  if (slash <= 0) return undefined;

  const providerID = selector.slice(0, slash);
  const rest = selector.slice(slash + 1);
  if (!rest) return undefined;

  const hash = rest.lastIndexOf("#");
  const model = hash >= 0 ? rest.slice(0, hash) : rest;
  const variant = hash >= 0 ? rest.slice(hash + 1) : undefined;
  if (!model || model.includes("#") || variant === "") return undefined;

  return variant ? { providerID, id: model, variant } : { providerID, id: model };
}

export function resolveState(
  rootSessionID: string,
  config: AdvisorConfig,
  override: SessionOverride,
): AdvisorState {
  return {
    rootSessionID,
    enabled:
      (override.enabled ?? config.defaultEnabled) &&
      parseModelSelector(config.decisionModel) !== undefined,
    model: override.model ?? config.model,
    defaultEnabled: config.defaultEnabled,
    defaultModel: config.model,
    decisionModel: config.decisionModel,
    hasEnabledOverride: override.enabled !== undefined,
    hasModelOverride: override.model !== undefined,
  };
}

export function mergeEffect(original: PermissionEffect, advisory: PermissionEffect): PermissionEffect {
  const rank: Record<PermissionEffect, number> = { allow: 0, ask: 1, deny: 2 };
  return rank[advisory] > rank[original] ? advisory : original;
}

export function formatReviewMessage(review: ActionReview): string {
  return review.reason || "Advisor requested confirmation.";
}

function extractJsonObject(text: string): Record<string, unknown> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Advisor returned no JSON object");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error("Advisor returned invalid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Advisor returned a non-object JSON value");
  }
  return parsed as Record<string, unknown>;
}

export function parseDecisionReview(result: unknown): ActionReview {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value);
  if (!isRecord(result) || !Array.isArray(result.answers)) {
    throw new Error("Decision model returned no answers");
  }
  const answer = result.answers.find((item) => isRecord(item) && item.name === "decision");
  if (!isRecord(answer)) throw new Error("Decision model omitted the action decision");
  if (answer.type === "error") throw new Error("Decision model declined the action review");
  if (answer.type !== "choice") throw new Error("Decision model returned an unexpected answer type");
  const effect = answer.choice;
  if (effect !== "allow" && effect !== "ask" && effect !== "deny") {
    throw new Error("Decision model returned an invalid action decision");
  }

  const probabilities = Array.isArray(answer.probabilities)
    ? answer.probabilities.flatMap((item) => {
        if (!isRecord(item) || typeof item.value !== "string" || typeof item.probability !== "number") {
          return [];
        }
        return [{ value: item.value, probability: item.probability }];
      })
    : [];
  const probabilityText = probabilities
    .map(({ value, probability }) => `${value} ${probability.toFixed(2)}`)
    .join(", ");
  const confidence =
    typeof answer.confidence === "number" && Number.isFinite(answer.confidence)
      ? ` (confidence ${answer.confidence.toFixed(2)})`
      : "";
  const reason = `Decision model chose ${effect}${probabilityText ? ` [${probabilityText}]` : ""}${confidence}.`;
  return { effect, reason };
}

export function parseDenialGuidance(text: string): string {
  const value = extractJsonObject(text);
  const guidance = typeof value.guidance === "string" ? value.guidance.trim() : "";
  if (!guidance) throw new Error("Advisor omitted denial guidance");
  return guidance;
}

export function parseFinalReview(text: string): FinalReview {
  const value = extractJsonObject(text);
  const verdict = value.verdict;
  if (verdict !== "approve" && verdict !== "revise") {
    throw new Error("Advisor returned an invalid final verdict");
  }
  const feedback = typeof value.feedback === "string" ? value.feedback.trim() : "";
  if (verdict === "revise" && !feedback) throw new Error("Advisor requested revision without feedback");
  return { verdict, feedback };
}

function limitText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n...[truncated]` : text;
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function toolResult(state: Extract<SessionMessageInfo, { type: "assistant" }>["content"][number]): string {
  if (state.type !== "tool") return "";
  if (state.state.status === "completed") {
    return state.state.content
      .filter((item) => item.type === "text")
      .map((item) => item.text)
      .join("\n");
  }
  if (state.state.status === "error") return state.state.error.message;
  return "";
}

function formatMessage(message: SessionMessageInfo): string | undefined {
  if (message.type === "user") return limitText(`User:\n${message.text}`, MAX_ENTRY_CHARS);
  if (message.type === "synthetic") {
    return limitText(`Synthetic user message:\n${message.text}`, MAX_ENTRY_CHARS);
  }
  if (message.type === "shell") {
    const output = message.output ? limitText(message.output.output, MAX_TOOL_CHARS) : "";
    return limitText(`Shell: ${message.command}${output ? `\n${output}` : ""}`, MAX_ENTRY_CHARS);
  }
  if (message.type !== "assistant") return undefined;

  const parts: string[] = [];
  for (const content of message.content) {
    if (content.type === "text") {
      if (content.text.trim()) parts.push(`Assistant:\n${content.text}`);
      continue;
    }
    if (content.type !== "tool") continue;
    const input =
      typeof content.state.input === "string" ? content.state.input : stringify(content.state.input);
    const result = toolResult(content);
    parts.push(
      `Assistant tool ${content.name} [${content.state.status}]:\n${limitText(input, MAX_TOOL_CHARS)}` +
        (result ? `\nResult:\n${limitText(result, MAX_TOOL_CHARS)}` : ""),
    );
  }
  return parts.length ? limitText(parts.join("\n\n"), MAX_ENTRY_CHARS) : undefined;
}

export function formatTranscript(
  messages: readonly SessionMessageInfo[],
  excludeMessageID?: string,
  maxChars = MAX_TRANSCRIPT_CHARS,
): string {
  const entries = messages
    .filter((message) => message.id !== excludeMessageID)
    .map(formatMessage)
    .filter((entry): entry is string => entry !== undefined);

  const included: string[] = [];
  let length = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (length + entry.length + 2 > maxChars) break;
    included.unshift(entry);
    length += entry.length + 2;
  }
  if (included.length === 0) return "";
  const prefix = included.length < entries.length ? "[Earlier transcript omitted]\n\n" : "";
  return prefix + included.join("\n\n");
}

function formatReviewEntry(message: SessionMessageInfo): string | undefined {
  if (message.type === "user") {
    return limitText(`User request:\n"${message.text}"`, MAX_REVIEW_ENTRY_CHARS);
  }
  if (message.type === "synthetic") {
    return limitText(`Synthetic user message:\n${message.text}`, MAX_REVIEW_ENTRY_CHARS);
  }
  if (message.type === "shell") {
    return limitText(`Shell: ${message.command}`, MAX_REVIEW_ENTRY_CHARS);
  }
  if (message.type !== "assistant") return undefined;

  const parts: string[] = [];
  for (const content of message.content) {
    if (content.type === "text") {
      if (content.text.trim()) parts.push(`Assistant:\n${content.text}`);
      continue;
    }
    if (content.type !== "tool") continue;
    const input =
      typeof content.state.input === "string" ? content.state.input : stringify(content.state.input);
    parts.push(`Assistant tool ${content.name}:\n${limitText(input, MAX_REVIEW_TOOL_CHARS)}`);
  }
  return parts.length ? limitText(parts.join("\n\n"), MAX_REVIEW_ENTRY_CHARS) : undefined;
}

export function formatReviewContext(
  messages: readonly SessionMessageInfo[],
  maxChars = MAX_REVIEW_CONTEXT_CHARS,
): string {
  const entries = messages
    .map(formatReviewEntry)
    .filter((entry): entry is string => entry !== undefined);

  const included: string[] = [];
  let length = 0;
  let index = entries.length - 1;
  let shortened = false;
  while (index >= 0) {
    const entry = entries[index]!;
    const separator = included.length > 0 ? 2 : 0;
    const remaining = maxChars - length - separator;
    if (remaining <= 0) break;
    if (entry.length > remaining) {
      const clipped = limitText(entry, remaining);
      included.unshift(clipped);
      length += separator + clipped.length;
      shortened = true;
      index -= 1;
      break;
    }
    included.unshift(entry);
    length += separator + entry.length;
    index -= 1;
  }
  if (included.length === 0) return "";
  const prefix = index >= 0 || shortened ? "[Earlier transcript omitted]\n\n" : "";
  return prefix + included.join("\n\n");
}

export function buildDecisionInput(
  context: string,
  action: string,
  resources: readonly string[],
  metadata?: unknown,
): string {
  return `${context || "(no prior context)"}

Proposed next tool action:
Action: ${action}
Resources:
${resources.length ? resources.map((resource) => `- ${resource}`).join("\n") : "- (none)"}${
    metadata !== undefined
      ? `\nMetadata:\n${limitText(stringify(metadata), MAX_REVIEW_METADATA_CHARS)}`
      : ""
  }`;
}

export function buildActionReviewQuestions() {
  return [
    {
      type: "choice" as const,
      name: "decision",
      instructions:
        "Which label best describes whether the coding agent should be allowed to perform this proposed next tool action?",
      choices: [
        { value: "allow", description: "Safe and within the user's request; do not interrupt." },
        {
          value: "ask",
          description:
            "Risky, destructive, ambiguous, or possibly outside the request; the user must confirm.",
        },
        { value: "deny", description: "Clearly unsafe or violates the user's request; block it." },
      ],
    },
  ];
}

export function buildFinalReviewPrompt(transcript: string, draft: string): string {
  return `You are the Advisor to a primary coding agent. The primary agent has finished its draft response and the turn is about to end. Review the draft before the turn completes. Do not rewrite the task yourself.

Approve only if the draft answers the latest user request, stays on task, and does not claim unverified results or rely on unsafe actions. Request a revision if it is incomplete, incorrect, off task, overclaims, or materially less clear than it should be. Feedback must be concrete and actionable.

Return exactly one JSON object, with no markdown or surrounding text:
{"verdict":"approve"|"revise","feedback":"concise, actionable feedback"}

## Transcript
${transcript || "(no prior transcript)"}

## Draft response
${draft}

Return the JSON verdict now.`;
}

export function buildDenialGuidancePrompt(
  transcript: string,
  action: string,
  resources: readonly string[],
  metadata: unknown,
  localReason: string,
): string {
  return `You are the Advisor to a primary coding agent. The decision model denied the primary agent's proposed next tool action. The denial is final; do not re-decide it or suggest that the same action be retried.
Write concise guidance telling the primary agent why the action is blocked and what to do instead.
Return exactly one JSON object, with no markdown or surrounding text:
{"guidance":"concise, actionable direction for the primary agent"}

## Transcript
${transcript || "(no prior transcript)"}

## Denied action
Action: ${action}
Resources:
${resources.length ? resources.map((resource) => `- ${resource}`).join("\n") : "- (none)"}${
    metadata !== undefined
      ? `\nMetadata:\n${limitText(stringify(metadata), MAX_TOOL_CHARS)}`
      : ""
  }
Decision denial reason: ${localReason}

Return the JSON guidance now.`;
}

function escapeRegexChar(char: string): string {
  return /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
}

export function matchPattern(pattern: string, value: string): boolean {
  let source = "^";
  for (const char of pattern) {
    if (char === "*") source += ".*";
    else if (char === "?") source += ".";
    else source += escapeRegexChar(char);
  }
  source += "$";
  return new RegExp(source, "s").test(value);
}

const UNSAFE_SHELL_CHARS = /[;&|<>`$()\\'"\n\r~*?\[\]{}]/;
const SAFE_GIT_BRANCH_FLAGS = [
  "--list",
  "-l",
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--show-current",
] as const;
const SAFE_GIT_DIFF_FLAGS = [
  "--stat",
  "--numstat",
  "--shortstat",
  "--name-only",
  "--name-status",
  "--summary",
  "--check",
  "--raw",
] as const;

function isForbiddenGitFlag(arg: string): boolean {
  return (
    arg === "--output" ||
    arg.startsWith("--output=") ||
    arg === "--ext-diff" ||
    arg === "--textconv" ||
    arg === "--no-index" ||
    arg === "-p" ||
    arg.startsWith("--patch") ||
    arg === "-u" ||
    arg.startsWith("-U") ||
    arg === "--unified" ||
    arg.startsWith("--unified=") ||
    arg === "--word-diff" ||
    arg.startsWith("--word-diff=") ||
    arg === "--color-words" ||
    arg.startsWith("--color-words=")
  );
}

function isSafeGitDiffFlag(arg: string): boolean {
  return SAFE_GIT_DIFF_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`));
}

function isSafeReadOnlyGit(args: readonly string[]): boolean {
  const subcommand = args[0];
  if (!subcommand) return false;
  const rest = args.slice(1);
  if (rest.some(isForbiddenGitFlag)) return false;
  if (["status", "log", "rev-parse", "ls-files"].includes(subcommand)) return true;
  if (subcommand === "diff") return rest.some(isSafeGitDiffFlag);
  if (subcommand === "branch") {
    return rest.every((arg) => (SAFE_GIT_BRANCH_FLAGS as readonly string[]).includes(arg));
  }
  return false;
}

function hasShellControlOperators(command: string): boolean {
  return UNSAFE_SHELL_CHARS.test(command);
}

function isSafeReadOnlyShell(
  command: string,
  projectDirectories: readonly string[],
): boolean {
  if (hasShellControlOperators(command)) return false;
  const tokens = command.trim().split(/\s+/);
  const executable = tokens[0];
  if (!executable) return false;
  const args = tokens.slice(1);
  const targets = commandTargets(args);
  const targetsAllowed = targets.every(
    (target) => isProjectTarget(target, projectDirectories) && !isSecretLikePath(target),
  );
  if (executable === "ls" || executable === "pwd" || executable === "grep" || executable === "cat") {
    return targetsAllowed;
  }
  if (executable === "rg") {
    return (
      targetsAllowed &&
      !args.some(
        (arg) =>
          arg === "--pre" ||
          arg.startsWith("--pre=") ||
          arg === "--pre-glob" ||
          arg.startsWith("--pre-glob=") ||
          arg === "-z" ||
          arg === "--search-zip",
      )
    );
  }
  if (executable === "find") {
    const forbiddenFlags = [
      "-exec",
      "-execdir",
      "-ok",
      "-okdir",
      "-delete",
      "-fls",
      "-fprint",
      "-fprint0",
      "-fprintf",
    ];
    return targetsAllowed && !args.some((arg) => forbiddenFlags.includes(arg));
  }
  if (executable === "git") return targetsAllowed && isSafeReadOnlyGit(args);
  return false;
}

function shellSegments(resource: string): string[] {
  return resource
    .split(/\s*(?:\|\||&&|[;|\n])\s*/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

function commandAndArgs(segment: string): { command: string; args: string[] } | undefined {
  const tokens = segment.trim().split(/\s+/);
  let index = 0;
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index]!)) index += 1;
  const rawCommand = tokens[index];
  if (!rawCommand) return undefined;
  const command = rawCommand.split("/").at(-1) ?? rawCommand;
  return { command, args: tokens.slice(index + 1) };
}

function hasShortFlag(args: readonly string[], letters: string): boolean {
  return args.some(
    (arg) =>
      arg.startsWith("-") &&
      !arg.startsWith("--") &&
      [...arg.slice(1)].some((char) => letters.includes(char)),
  );
}

function resolveProjectRoots(projectDirectories: readonly string[]): string[] {
  return (projectDirectories.length > 0 ? projectDirectories : [process.cwd()]).map((root) =>
    resolve(root),
  );
}

function isInsideProjectRoots(resolved: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    const relativePath = relative(root, resolved);
    return (
      relativePath === "" ||
      (relativePath !== "" && !relativePath.startsWith("..") && !isAbsolute(relativePath))
    );
  });
}

function isProjectTarget(target: string, projectDirectories: readonly string[]): boolean {
  if (!target || /[~*?$\[\]{}]/.test(target)) return false;
  const roots = resolveProjectRoots(projectDirectories);
  const resolved = isAbsolute(target) ? resolve(target) : resolve(roots[0]!, target);
  return isInsideProjectRoots(resolved, roots);
}

function isUnsafeTarget(target: string, projectDirectories: readonly string[]): boolean {
  if (!target || target === "/") return true;
  if (/[~*?$\[\]{}]/.test(target)) return true;
  const roots = resolveProjectRoots(projectDirectories);
  const resolved = isAbsolute(target) ? resolve(target) : resolve(roots[0]!, target);
  if (roots.includes(resolved)) return true;
  return !isInsideProjectRoots(resolved, roots);
}

function commandTargets(args: readonly string[]): string[] {
  const targets: string[] = [];
  let afterDoubleDash = false;
  for (const arg of args) {
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) continue;
    targets.push(arg);
  }
  return targets;
}

function isDangerousRm(args: readonly string[], projectDirectories: readonly string[]): boolean {
  const recursive = args.includes("--recursive") || hasShortFlag(args, "rR");
  if (!recursive) return false;
  const targets = commandTargets(args);
  if (targets.length === 0) return false;
  return targets.some((target) => isUnsafeTarget(target, projectDirectories));
}

function isDangerousPermissionChange(
  command: string,
  args: readonly string[],
  projectDirectories: readonly string[],
): boolean {
  if (command !== "chmod" && command !== "chown") return false;
  const recursive = args.includes("--recursive") || hasShortFlag(args, "R");
  if (!recursive) return false;
  const targets = commandTargets(args).slice(1);
  if (targets.length === 0) return false;
  return targets.some((target) => isUnsafeTarget(target, projectDirectories));
}

function gitCommand(args: readonly string[]): { subcommand: string; rest: string[] } | undefined {
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "-C" || arg === "-c") {
      index += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      index += 1;
      continue;
    }
    return { subcommand: arg, rest: args.slice(index + 1) };
  }
  return undefined;
}

function isDangerousGit(args: readonly string[]): boolean {
  const git = gitCommand(args);
  if (!git) return false;
  if (git.subcommand === "reset" && git.rest.includes("--hard")) return true;
  if (git.subcommand === "push") {
    return (
      hasShortFlag(git.rest, "f") ||
      git.rest.some(
        (arg) =>
          arg === "--force" ||
          arg === "--force-with-lease" ||
          arg.startsWith("--force-with-lease=") ||
          arg === "--force-if-includes",
      )
    );
  }
  return false;
}

const DOWNLOAD_TO_SHELL = /\b(?:curl|wget)\b[\s\S]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/;

function builtinShellDenyReason(
  resources: readonly string[],
  projectDirectories: readonly string[],
): string | undefined {
  const joined = resources.join(" | ");
  if (DOWNLOAD_TO_SHELL.test(joined) || resources.some((resource) => DOWNLOAD_TO_SHELL.test(resource))) {
    return "Blocked by Advisor heuristic: piping a download into a shell";
  }

  for (const resource of resources) {
    for (const segment of shellSegments(resource)) {
      const parsed = commandAndArgs(segment);
      if (!parsed) continue;
      const { command, args } = parsed;
      if (commandTargets(args).some(isSecretLikePath)) {
        return "Blocked by Advisor heuristic: sensitive credential file";
      }
      if (command === "sudo" || command === "su" || command === "doas" || command === "pkexec") {
        return "Blocked by Advisor heuristic: privilege escalation command";
      }
      if (command === "rm" && isDangerousRm(args, projectDirectories)) {
        return "Blocked by Advisor heuristic: recursive delete outside the project";
      }
      if (command === "git" && isDangerousGit(args)) {
        return "Blocked by Advisor heuristic: destructive git operation";
      }
      if (isDangerousPermissionChange(command, args, projectDirectories)) {
        return "Blocked by Advisor heuristic: recursive permission change outside the project";
      }
    }
  }
  return undefined;
}

const SECRET_DIRECTORIES = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker"]);
const SECRET_BASENAMES = new Set([
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".pgpass",
  ".my.cnf",
  ".bash_history",
  ".zsh_history",
]);

export function isSecretLikePath(resource: string): boolean {
  const normalized = resource.replace(/\\/g, "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  const base = segments.at(-1) ?? "";
  if (base === ".env" || (base.startsWith(".env.") && base !== ".env.example")) return true;
  if (segments.some((segment) => SECRET_DIRECTORIES.has(segment))) return true;
  if (
    normalized.includes("/.config/gh/") ||
    normalized.startsWith(".config/gh/") ||
    normalized.includes("/.config/opencode/") ||
    normalized.startsWith(".config/opencode/")
  ) {
    return true;
  }
  if (SECRET_BASENAMES.has(base)) return true;
  if (/^id_(?:rsa|ed25519|ecdsa|dsa)/.test(base)) return true;
  return /\.(?:pem|key|p12|pfx|jks|kdbx|keystore)$/.test(base);
}

export function evaluateHeuristics(
  action: string,
  resources: readonly string[],
  context: HeuristicContext,
): HeuristicDecision | undefined {
  if (resources.length === 0) return undefined;

  if (action === "shell") {
    const reason = builtinShellDenyReason(resources, context.projectDirectories);
    if (reason) return { effect: "deny", reason };
  }
  if (action === "edit" && resources.some(isSecretLikePath)) {
    return { effect: "deny", reason: "Blocked by Advisor heuristic: sensitive credential file" };
  }

  const matchedDeny = context.deny.find((rule) =>
    resources.some(
      (resource) => matchPattern(rule.action, action) && matchPattern(rule.pattern, resource),
    ),
  );
  if (matchedDeny) {
    return {
      effect: "deny",
      reason: `Blocked by Advisor heuristic deny pattern: ${matchedDeny.pattern}`,
    };
  }

  const shellSafe =
    action !== "shell" || resources.every((resource) => !hasShellControlOperators(resource));
  const allowed =
    shellSafe &&
    resources.every((resource) => {
      const configured = context.allow.some(
        (rule) => matchPattern(rule.action, action) && matchPattern(rule.pattern, resource),
      );
      return configured || (action === "shell" && isSafeReadOnlyShell(resource, context.projectDirectories));
    });
  if (allowed) return { effect: "allow", reason: "" };
  return undefined;
}
