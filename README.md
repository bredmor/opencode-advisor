# opencode-advisor

Advisor is an OpenCode V2 server/TUI plugin that reviews the primary agent's tool use and final answers.

## Functionality

### Assisted Tool Permissions
When advisor is enabled, for any agent set to `allow`, the plugin uses heuristics falling back to your configured 
`decisionModel` to auto approve, deny or kick back to `ask` based on the outcome.

**Heuristics** attempt to cover privilege escalation, destructive shell commands, unsafe recursive targets, force-push/reset, 
and secret-like edit or shell targets. You can also edit the `heuristicAllow` and `heuristicDeny` items in the plugin config
to customize this.

The **Decision Model** is used to contextually evaluate tool uses that drop beyond this point given recent messages and tool use context.

#### Escalation Policy
- `allow` leaves the existing permission effect unchanged (and will never turn an `ask` into an `allow`).
- `ask` raises the effect to `ask` with the decision summary.
- `deny` raises the effect to `deny`. The configured `model` is then asked for denial guidance. 
- 
If denial guidance fails, the denial stands and gets returned with the original denial reason.

On 3 consecutive denials (with no approved tool uses in between them) or a new prompt the session is halted to prevent the model from escalating
into destructive workarounds.

Decision model errors, timeouts, or refusals fail closed to `ask` (`Advisor decision review unavailable: …`) with no remote fallback.

#### Visibility
- Toasts are used for denials and final-answer review warnings/errors.
- All reviews are persisted via plugin storage in a log attached to the session tree.
- The TUI sidebar shows an Advisor panel with the heading, per-session `On`/`Off` state, the configured decision model (`Tools:`), the final-review model (`Review:`), and a clickable `/advisor log` link.
- `/advisor log` opens the TUI log history panel. Entries are collapsed to a clickable timestamped status/subject row. Click to show the full label and details.
- Denied tool calls use the denial/guidance message as the `Tool.Error` text.

### Final Review
When Advisor is enabled, the primary agent is instructed to submit its final answer through the `advisor_submit_answer` 
tool instead of normal assistant text. If the tool does not get an `answer` field filled out, it is rejected before being
reviewed.

The **Review Model** reviews the submitted draft with the configured `model`, using the transcript excluding the draft 
being reviewed.

#### Review Policy
- `approve` stores the approved draft, logs the approval, and tells the model to send the approved answer verbatim. Re-submitting an already approved answer returns without another model call.
- `revise` logs the feedback and tells the model to revise and call `advisor_submit_answer` again. Revision rounds are capped by `maxRevisionRounds` (default `2`).
- When tool submissions hit the revision limit, the draft is released, a warning toast is shown, the limit is logged, and the model is told it may finish without approval.
- If `model` is missing, or the transcript or review fails, Advisor warns, logs skipped/unavailable, and lets the turn finish.
- On release, the next request receives the released draft with an instruction to send it verbatim, and its tools are removed so the turn finishes as text.

#### Fallback
The `experimental.idle` hook reviews normal assistant text when the model bypasses the submit tool or changes an approved answer.

- On `approve` it logs the approval.
- On `revise` it logs the feedback and sends a user message asking for changes until `maxRevisionRounds` is reached, then warns and logs.

#### Visibility
- Approval and revision outcomes are persisted in the same per session log as tool reviews.
- Final review warnings show warning toasts; normal approvals and revisions do not.

## Installation

### Requirements
- OpenCode 2.6.3-compatible plugin API. 
- Local development scripts/CLI commands require Node.js >=22.18.

Install from GitHub with the OpenCode CLI:

```sh
opencode plugin add github:bredmor/opencode-advisor
```

Or clone this repository and configure its directory in `opencode.json(c)` following the Configuration section below.

## Configuration

Plugin options in `opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      // Use the entry written by `opencode plugin add`, or a local directory path.
      "package": "./opencode-advisor",
      "options": {
        "model": "openrouter/google/gemini-4-hydrogen#google-ai-studio-flex",
        "decisionModel": "openrouter/typesafe/jev-1.14",
        "defaultEnabled": true,
        "timeoutMs": 30000,
        "maxRevisionRounds": 2,
        "reviewActions": ["shell", "edit", "webfetch", "websearch", "subagent"],
        "decisionTimeoutMs": 5000,
        "logRetentionDays": 14
        // optional:
        // "heuristicAllow": [{ "action": "shell", "pattern": "npm test*" }],
        // "heuristicDeny": [{ "action": "shell", "pattern": "npm publish*" }]
      }
    }
  ]
}
```

- `model` is required for denial guidance and final-answer review. Suggested Advisor model: `openrouter/google/gemini-4-hydrogen#google-ai-studio-flex`.
- `decisionModel` is a selector for the Jev-style decision step and must be a valid selector for Advisor to enable itself. Suggested decision model: `openrouter/typesafe/jev-1.14`. 
- `logRetentionDays` sets how long review-log entries are kept (default `14` days). Entries older than the retention window are pruned when the plugin starts and when logs are appended.
- Denial guidance and final-answer review both will retry once on failures (other than config issues). Because each attempt is bounded by `timeoutMs`, worst-case latency can approach `2 × timeoutMs` (60 seconds max by default).
- `/advisor [on|off|model provider/model#variant|log]` manages per-session-tree state and opens the review log panel.

## Data and privacy

- The decision step sends minimal context (recent user/assistant messages, assistant tool names/inputs, and the pending action/resources/metadata) to `decisionModel`.
- Denial guidance and final answer review send the transcript, up to `MAX_TRANSCRIPT_CHARS` (60,000 characters) including tool results, final review draft, plus denial metadata to `model`.
- Review logs are stored in OpenCode's plugin storage and may contain commands, file paths, model feedback, and denial guidance.

## Commands and checks

```bash
npm run check
npm run typecheck
npm test
npm run logs
```

`npm run logs` lists all persisted Advisor logs and their storage location (logical key `log/<rootSessionID>`) from the opencode SQLite KV store, newest first.

## Known limitations

- Forced tool choice only works with supported request formats, matched by request shape rather than provider name:
  - Anthropic Messages (`tools[].input_schema`, with thinking disabled)
  - Gemini (`contents` with `functionDeclarations`)
  - OpenAI Chat Completions (`messages` with `tools[].function`)
  - OpenAI Responses (`input` with `tools[].name`, including WebSocket `response.create` frames)
  If unsupported, Advisor uses instructions only, so the model can still emit final text - the review will then occur afterward and display the revised final answer, if a revision is needed.

- Decision quality depends on the configured `decisionModel` and `model`. You should test models against your own workload.
