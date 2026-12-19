import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { Plugin } from "@opencode/plugin/tui";
import { describeReviewLogEntry, type AdvisorState, type ReviewLogEntry } from "./core.ts";
import { AdvisorRpc } from "./rpc.ts";

type ToastVariant = "info" | "success" | "warning" | "error";

function toastVariant(value: unknown): ToastVariant {
  return value === "success" || value === "warning" || value === "error" ? value : "info";
}

function shortModel(selector: string): string {
  const providerEnd = selector.indexOf("/");
  const rest = providerEnd >= 0 ? selector.slice(providerEnd + 1) : selector;
  const variantStart = rest.lastIndexOf("#");
  return variantStart >= 0 ? rest.slice(0, variantStart) : rest;
}

export default Plugin.define({
  id: "opencode-advisor-tui",
  setup(context) {
    const rpc = context.client.rpc(AdvisorRpc);
    const [revision, setRevision] = createSignal(0);

    const unsubscribeChanged = rpc.events.on("changed", () => {
      setRevision((value) => value + 1);
    });
    const unsubscribeLog = rpc.events.on("log", () => {
      setRevision((value) => value + 1);
    });
    const unsubscribeOpenLog = rpc.events.on("openLog", () => {
      context.ui.panel.open("opencode-advisor.log");
    });
    const unsubscribeToast = rpc.events.on("toast", (event) => {
      const data = event.data as Record<string, unknown>;
      if (typeof data.message !== "string") return;
      context.ui.toast.show({
        title: "Advisor",
        message: data.message,
        variant: toastVariant(data.level),
        ...(typeof data.sessionID === "string" ? { sessionID: data.sessionID } : {}),
      });
    });

    function AdvisorBadge(props: { sessionID: string }) {
      const [state, setState] = createSignal<AdvisorState>();

      createEffect(() => {
        const sessionID = props.sessionID;
        revision();
        if (!sessionID) {
          setState(undefined);
          return;
        }
        let active = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const load = () => {
          void rpc.getState({ sessionID }).then(
            (value) => {
              if (active) setState(value as AdvisorState);
            },
            () => {
              if (!active) return;
              setState(undefined);
              timer = setTimeout(load, 1500);
            },
          );
        };
        onCleanup(() => {
          active = false;
          if (timer) clearTimeout(timer);
        });
        load();
      });

      return (
        <Show when={state()} keyed>
          {(value: AdvisorState) => {
            const tools = value.decisionModel ? shortModel(value.decisionModel) : "not configured";
            const review = value.model ? shortModel(value.model) : "not configured";
            return (
              <box flexDirection="column">
                <text>
                  <b style={{ fg: context.theme.text.base }}>Advisor</b>
                </text>
                <text
                  fg={
                    value.enabled
                      ? context.theme.text.feedback.success.base
                      : context.theme.text.muted
                  }
                >
                  {value.enabled ? "On" : "Off"}
                </text>
                <text fg={context.theme.text.muted}>Tools: {tools}</text>
                <text fg={context.theme.text.muted}>Review: {review}</text>
                <box flexDirection="row" justifyContent="flex-end">
                  <text
                    fg={context.theme.text.muted}
                    onMouseDown={(event) => {
                      if (event.button !== 0) return;
                      event.stopPropagation();
                      context.ui.panel.open("opencode-advisor.log");
                    }}
                  >
                    <u>/advisor log</u>
                  </text>
                </box>
              </box>
            );
          }}
        </Show>
      );
    }

    function AdvisorLogPanel(props: { sessionID: string; focused: boolean; onClose: () => void }) {
      const [entries, setEntries] = createSignal<readonly ReviewLogEntry[]>();
      const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set());

      function toggle(key: string): void {
        setExpanded((current) => {
          const next = new Set(current);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        });
      }

      function toneColor(tone: "success" | "error" | "warning") {
        if (tone === "success") return context.theme.text.feedback.success.base;
        if (tone === "error") return context.theme.text.feedback.error.base;
        return context.theme.text.feedback.warning.base;
      }

      createEffect(() => {
        const sessionID = props.sessionID;
        revision();
        if (!sessionID) {
          setEntries(undefined);
          return;
        }
        let active = true;
        void rpc.getLog({ sessionID }).then(
          (value) => {
            if (active) setEntries((value as { entries?: ReviewLogEntry[] }).entries ?? []);
          },
          () => {
            if (active) setEntries([]);
          },
        );
        onCleanup(() => {
          active = false;
        });
      });

      return (
        <box flexDirection="column" flexGrow={1}>
          <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
            <text fg={context.theme.text.muted}>Advisor review log</text>
            <text
              fg={context.theme.text.muted}
              onMouseDown={(event) => {
                if (event.button !== 0) return;
                event.stopPropagation();
                props.onClose();
              }}
            >
              [x] Close
            </text>
          </box>
          <Show
            when={entries()}
            keyed
            fallback={<text fg={context.theme.text.muted}>Loading Advisor log...</text>}
          >
            {(list: readonly ReviewLogEntry[]) => {
              if (list.length === 0) {
                return <text fg={context.theme.text.muted}>No Advisor reviews logged yet.</text>;
              }
              return (
                <scrollbox
                  flexGrow={1}
                  focused={props.focused}
                  stickyScroll={true}
                  stickyStart="bottom"
                >
                  <For each={list}>
                    {(entry) => {
                      const summary = describeReviewLogEntry(entry);
                      const key = `${entry.time}:${entry.kind}:${entry.label}`;
                      const isExpanded = () => expanded().has(key);
                      const time = new Date(entry.time).toLocaleTimeString();
                      return (
                        <box flexDirection="column" marginBottom={1}>
                          <text
                            fg={toneColor(summary.tone)}
                            onMouseDown={(event) => {
                              if (event.button !== 0) return;
                              event.stopPropagation();
                              toggle(key);
                            }}
                          >{`${isExpanded() ? "-" : "+"} [${time}] ${summary.status}`}<span style={{ fg: context.theme.text.base, bg: context.theme.background.raised.high }}>{` ${summary.subject} `}</span></text>
                          <Show when={isExpanded()}>
                            <text fg={context.theme.text.muted}>{`  ${entry.label}`}</text>
                            <text>{`  ${entry.detail.split("\n").join("\n  ")}`}</text>
                          </Show>
                        </box>
                      );
                    }}
                  </For>
                </scrollbox>
              );
            }}
          </Show>
        </box>
      );
    }

    const unsubscribeSlot = context.ui.slot({
      append: "sidebar.content",
      render: (input) => <AdvisorBadge sessionID={input.sessionID} />,
    });
    const unsubscribePanelSlot = context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === "opencode-advisor.log"}>
          <AdvisorLogPanel
            sessionID={panel.sessionID}
            focused={panel.focused}
            onClose={() => panel.close()}
          />
        </Show>
      ),
    });

    return () => {
      unsubscribeChanged();
      unsubscribeLog();
      unsubscribeOpenLog();
      unsubscribeToast();
      unsubscribeSlot();
      unsubscribePanelSlot();
    };
  },
});
