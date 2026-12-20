// The published `./tui` entry is a precompiled copy of this file (scripts/build-tui.ts),
// a workaround for anomalyco/opencode#39986. This TSX is the source of truth and the dev fallback.
import { Plugin } from "@opencode/plugin/tui"
import type { KeyEvent, RGBA, Renderable, ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js"
import type { ExcerptPart } from "./betterleaks"
import { Veil } from "./rpc"
import type { RedactionRow, Stats } from "./store"
import { toolStateText } from "./targets"

const pad = (value: string, width: number): string =>
  value.length > width ? `${value.slice(0, Math.max(0, width - 1))}…` : value.padEnd(width)

const relativeTime = (ts: number): string => {
  const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

// Column widths are shared so the table header and the data rows cannot drift.
const COL_TIME = 5
const COL_KIND = 4
const COL_RULES = 20
const COL_SESSION = 30
const COL_SECRETS = 7

// Expanded excerpt layout: the marker is a fixed first column and the excerpt a
// flexible second, so the renderer wraps the excerpt inside its own column and
// continuation lines align under it.
const EXPAND_MARKER = "-> "

// Whitespace outside each vertical bar of the expanded block, so the bars sit
// inset from the modal's left/right edges.
const EXPAND_INSET = 4

// Footer legend: three centered columns, each a list of [label, key] pairs. Keys
// are padded per column to the longest label so they line up within the column.
const FOOTER_COLUMNS: ReadonlyArray<ReadonlyArray<readonly [string, string]>> = [
  [
    ["Move", "j/k"],
    ["Scroll", "⇧ + j/k"],
  ],
  [
    ["Expand Details", "space"],
    ["Reveal Secrets", "r"],
  ],
  [
    ["Close Log", "q, esc"],
    ["Open Session", "↵"],
  ],
]

const footerLine = (label: string, key: string, maxLabelLen: number): string =>
  `${(label + ":").padEnd(maxLabelLen + 1)} ${key}`

const columns = (
  time: string,
  kind: string,
  rules: string,
  session: string,
  secrets: string,
): string =>
  [
    pad(time, COL_TIME),
    pad(kind, COL_KIND),
    pad(rules, COL_RULES),
    pad(session, COL_SESSION),
    pad(secrets, COL_SECRETS),
  ].join("  ")

// The 2-char prefix aligns with the row marker (`▶ ` / `  `).
const TABLE_HEADER = `  ${columns("Time", "Kind", "Rule", "Session", "Secrets")}`

export default Plugin.define({
  id: "veil-tui",
  setup(context) {
    const rpc = context.client.rpc(Veil)

    // The public Data type exposes only list/get/sync/invalidate, but the runtime
    // store also has the pagination helpers the TUI uses. A session's first sync
    // fetches only the newest page, so a row whose tool result is older would
    // never resolve; drain the remaining pages before the modal reads history.
    const messages = context.data.session.message as typeof context.data.session.message & {
      more(sessionID: string): boolean
      loadMore(sessionID: string, options?: { all?: boolean }): Promise<void>
    }

    // The RPC route resolves to the server's default location unless the call
    // names one, so a project-local install would otherwise miss its own
    // registration. Prefer the session's location, then the TUI's.
    const locationFor = (sessionID: string) =>
      context.data.session.get(sessionID)?.location ?? context.location

    const RedactionModal = (props: { sessionID: string }) => {
      const dimensions = useTerminalDimensions()
      const [rows, setRows] = createSignal<RedactionRow[]>([])
      const [selected, setSelected] = createSignal(0)
      const [loading, setLoading] = createSignal(false)
      const [lines, setLines] = createSignal<Record<number, ExcerptPart[]>>({})
      const [expanded, setExpanded] = createSignal<Set<number>>(new Set())
      const [revealed, setRevealed] = createSignal<Set<number>>(new Set())
      let scroll: ScrollBoxRenderable | undefined
      // Each row and its expanded excerpt block share one group box, keyed by row
      // id, so the selection effect scrolls the pair as a single unit.
      const groupRefs = new Map<number, Renderable>()

      const close = () => context.ui.dialog.clear()

      const jump = (sessionID: string) => {
        close()
        context.ui.router.navigate({ type: "session", sessionID })
      }

      const sessionName = (sessionID: string): string => {
        if (sessionID === props.sessionID) return "Root"
        return context.data.session.get(sessionID)?.title || sessionID.slice(0, 8)
      }

      // Resolve the row's raw text from the client message cache, which may not
      // hold the child session at all; a lookup that throws degrades to "no text".
      const resolveText = (row: RedactionRow): string | undefined => {
        if (!row.locator) return undefined
        if (row.kind === "text") {
          try {
            const message = context.data.session.message.get(row.sessionID, row.locator)
            return message?.type === "user" ? message.text : undefined
          } catch {
            return undefined
          }
        }
        try {
          for (const message of context.data.session.message.list(row.sessionID)) {
            if (message.type !== "assistant") continue
            for (const part of message.content) {
              if (part.type !== "tool" || part.id !== row.locator) continue
              return toolStateText(part.state)
            }
          }
          return undefined
        } catch {
          return undefined
        }
      }

      const line = (row: RedactionRow): string =>
        columns(
          relativeTime(row.ts),
          row.kind,
          row.rules.join(",") || "-",
          sessionName(row.sessionID),
          String(row.secrets),
        )

      // Expanded rows read persisted history the modal does not otherwise load.
      // Sync sessions with no cached messages and drain their remaining pages,
      // holding a loading state. Re-runnable: a later call resyncs only what is
      // still missing. Fail-soft: only the fetch may clear the rows.
      const load = async () => {
        let result: RedactionRow[]
        const location = locationFor(props.sessionID)
        try {
          result = await rpc.redactions({ sessionID: props.sessionID }, { location })
        } catch {
          setRows([])
          setLoading(false)
          return
        }
        setRows(result)
        setSelected(0)
        try {
          const sessions = [...new Set(result.map((row) => row.sessionID))]
          setLoading(true)
          await Promise.allSettled(
            sessions.map(async (sessionID) => {
              try {
                if (messages.list(sessionID).length === 0) await messages.sync(sessionID)
                // sync loads only the newest page; older tool results would
                // otherwise resolve to nothing, so pull the rest in.
                if (messages.more(sessionID)) await messages.loadMore(sessionID, { all: true })
              } catch {
                // a missing child session degrades to "no text"
              }
            }),
          )
          setLoading(false)
        } catch {
          setLoading(false)
        }
      }
      void load()

      // Bring the selected row into view. The row and its expanded block are one
      // group, so scrolling the group keeps both visible: `nearest` moves the
      // least and does nothing when the group already fits, while a group too
      // tall for the viewport pins its top (the row) to the top and lets the
      // block fill below. Re-runs on reveal and excerpt arrival because both
      // change the block height. Geometry is read after layout.
      createEffect(() => {
        const row = rows()[selected()]
        const isExpanded = row !== undefined && expanded().has(row.id)
        // Track the signals that resize the block so a re-render re-runs this.
        void lines()
        void revealed()
        if (!row || !scroll) return
        const box = scroll
        box.afterLayout(() => {
          const group = groupRefs.get(row.id)
          if (!group) return
          if (isExpanded && group.height > box.height) {
            box.scrollChildIntoView(group, { align: "start" })
            return
          }
          box.scrollChildIntoView(group, { align: "nearest" })
        })
      })

      useKeyboard((event: KeyEvent) => {
        const name = event.name
        if (name === "escape" || name === "q") {
          event.preventDefault()
          event.stopPropagation()
          close()
          return
        }
        if (name === "return" || name === "enter") {
          event.preventDefault()
          event.stopPropagation()
          const row = rows()[selected()]
          if (row) jump(row.sessionID)
          return
        }
        if (name === "j" && event.shift && !event.ctrl && !event.meta) {
          event.preventDefault()
          event.stopPropagation()
          scroll?.scrollBy(1)
          return
        }
        if (name === "k" && event.shift && !event.ctrl && !event.meta) {
          event.preventDefault()
          event.stopPropagation()
          scroll?.scrollBy(-1)
          return
        }
        if ((name === "j" || name === "down") && !event.shift && !event.ctrl && !event.meta) {
          event.preventDefault()
          event.stopPropagation()
          const n = rows().length
          if (n > 0) setSelected((index) => (index + 1) % n)
          return
        }
        if ((name === "k" || name === "up") && !event.shift && !event.ctrl && !event.meta) {
          event.preventDefault()
          event.stopPropagation()
          const n = rows().length
          if (n > 0) setSelected((index) => (index - 1 + n) % n)
          return
        }
        if (name === "space") {
          event.preventDefault()
          event.stopPropagation()
          const row = rows()[selected()]
          if (!row) return
          if (expanded().has(row.id)) {
            setExpanded((prev) => {
              const next = new Set(prev)
              next.delete(row.id)
              return next
            })
            setRevealed((prev) => {
              const next = new Set(prev)
              next.delete(row.id)
              return next
            })
            return
          }
          setExpanded((prev) => new Set(prev).add(row.id))
          // Force the freshly expanded row masked, regardless of prior state.
          setRevealed((prev) => {
            const next = new Set(prev)
            next.delete(row.id)
            return next
          })
          // Drop parts cached from a prior expand so the row shows the loading
          // placeholder until its excerpt resolves; a stale render would flash them.
          setLines((prev) => {
            const next = { ...prev }
            delete next[row.id]
            return next
          })
          const text = resolveText(row)
          if (!text) {
            setLines((prev) => ({ ...prev, [row.id]: [] }))
            return
          }
          void rpc
            .excerpt({ text }, { location: locationFor(props.sessionID) })
            .then((result) => setLines((prev) => ({ ...prev, [row.id]: result })))
            .catch(() => setLines((prev) => ({ ...prev, [row.id]: [] })))
          return
        }
        if (name === "r" && !event.ctrl && !event.meta) {
          event.preventDefault()
          event.stopPropagation()
          const row = rows()[selected()]
          if (!row || !expanded().has(row.id)) return
          setRevealed((prev) => {
            const next = new Set(prev)
            if (next.has(row.id)) next.delete(row.id)
            else next.add(row.id)
            return next
          })
          return
        }
      })

      // border.base is the separator color; text.feedback.error.base marks the
      // secret span (masked or revealed).
      const SEP = context.theme.border.base
      const HIGHLIGHT = context.theme.text.feedback.error.base

      return (
        // Cap at 60% of the terminal height. paddingX/paddingBottom leave one
        // border row below the footer; only the scrollbox shrinks, so the header,
        // separators, table, and footer stay on adjacent rows.
        <box
          flexDirection="column"
          width="100%"
          height={Math.floor(dimensions().height * 0.6)}
          paddingX={1}
          paddingBottom={1}
          alignItems="center"
        >
          <box width="100%" height={1} alignItems="center" flexShrink={0}>
            <text fg={context.theme.text.base}>
              <b>Veil Redaction Log</b>
            </text>
          </box>
          <box width="100%" height={1} border={["bottom"]} borderColor={SEP} flexShrink={0} />
          <Show when={!loading() && rows().length > 0}>
            <box width="100%" flexShrink={0}>
              <text fg={context.theme.text.muted}>{TABLE_HEADER}</text>
            </box>
          </Show>
          <scrollbox
            ref={(el) => (scroll = el)}
            flexGrow={1}
            width="100%"
            scrollY
            contentOptions={{ alignItems: "center" }}
          >
            <Show when={loading()}>
              <text fg={context.theme.text.muted}>Loading session history…</text>
            </Show>
            <Show when={!loading() && rows().length === 0}>
              <text fg={context.theme.text.muted}>No Redactions Recorded</text>
            </Show>
            <For each={rows()}>
              {(row, index) => (
                <box
                  ref={(el) => groupRefs.set(row.id, el)}
                  flexDirection="column"
                  width="100%"
                >
                  <box
                    id={String(row.id)}
                    flexDirection="row"
                    width="100%"
                    onMouseUp={() => setSelected(index())}
                  >
                    <text
                      fg={
                        index() === selected()
                          ? context.theme.text.base
                          : context.theme.text.muted
                      }
                    >
                      {`${index() === selected() ? "▶ " : "  "}${line(row)}`}
                    </text>
                  </box>
                  <Show when={expanded().has(row.id)}>
                    <box width="100%" paddingX={EXPAND_INSET}>
                      <box
                        flexDirection="column"
                        width="100%"
                        paddingX={1}
                        border={["left", "right"]}
                        borderColor={SEP}
                      >
                        <Show
                          when={lines()[row.id]}
                          fallback={<text fg={context.theme.text.muted}>{EXPAND_MARKER + "…"}</text>}
                        >
                          {(rowParts) => (
                            <Show
                              when={rowParts().length > 0}
                              fallback={
                                <text fg={context.theme.text.muted}>
                                  {EXPAND_MARKER + "(no excerpt available)"}
                                </text>
                              }
                            >
                              <For each={rowParts()}>
                                {(part) => (
                                  <box flexDirection="row" width="100%">
                                    <text fg={context.theme.text.muted} flexShrink={0}>
                                      {EXPAND_MARKER}
                                    </text>
                                    <box flexGrow={1} flexShrink={1} flexBasis={0}>
                                      <text wrapMode="char">
                                        <span {...{ style: { fg: context.theme.text.muted } }}>
                                          {part.before}
                                        </span>
                                        <span {...{ style: { fg: HIGHLIGHT } }}>
                                          {revealed().has(row.id)
                                            ? part.secret
                                            : `[REDACTED:${part.rule}]`}
                                        </span>
                                        <span {...{ style: { fg: context.theme.text.muted } }}>
                                          {part.after}
                                        </span>
                                      </text>
                                    </box>
                                  </box>
                                )}
                              </For>
                            </Show>
                          )}
                        </Show>
                      </box>
                    </box>
                  </Show>
                </box>
              )}
            </For>
          </scrollbox>
          <box width="100%" height={1} border={["bottom"]} borderColor={SEP} flexShrink={0} />
          <box flexDirection="row" width="100%" justifyContent="center" gap={6} flexShrink={0}>
            <For each={FOOTER_COLUMNS}>
              {(column) => {
                const maxLabelLen = Math.max(...column.map(([label]) => label.length))
                return (
                  <box flexDirection="column">
                    <For each={column}>
                      {([label, key]) => (
                        <text fg={context.theme.text.muted}>{footerLine(label, key, maxLabelLen)}</text>
                      )}
                    </For>
                  </box>
                )
              }}
            </For>
          </box>
        </box>
      )
    }

    // Registered at setup so the command stays globally reachable: a layer
    // created inside Sidebar only exists while that sidebar is mounted, which is
    // why the palette never listed it. The active session is resolved at invoke time.
    const openModal = (root: string) => {
      context.ui.dialog.show(() => <RedactionModal sessionID={root} />)
      context.renderer.clearSelection?.()
      context.ui.dialog.set({ size: "large", centered: true })
    }

    // Prefer the routed session, then the active tab: the command can fire from
    // any screen, not just one with a sidebar.
    const activeRoot = (): string | null => {
      const route = context.ui.router.current()
      const sessionID =
        route.type === "session"
          ? route.sessionID
          : context.ui.tabs.list().find((entry) => entry.active)?.sessionID
      if (!sessionID) return null
      try {
        return context.data.session.root(sessionID)
      } catch {
        return null
      }
    }

    // Ships as leader + v (the default leader is ctrl+x); rebind via
    // keybinds["veil.redactions"].
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "veil.redactions",
          title: "Veil: redaction log",
          group: "Veil",
          bind: "<leader>v",
          palette: true,
          run: () => {
            const root = activeRoot()
            if (root !== null) openModal(root)
          },
        },
      ],
    }))

    const Sidebar = (props: { sessionID: string }) => {
      const [stats, setStats] = createSignal<Stats | null>(null)
      const [failed, setFailed] = createSignal(false)

      // The sidebar can outlive its session during teardown, so a missing root
      // reads as no data instead of throwing.
      const rootID = (): string | null => {
        try {
          return context.data.session.root(props.sessionID)
        } catch {
          return null
        }
      }

      const location = () => locationFor(props.sessionID)

      const refresh = async () => {
        const root = rootID()
        if (root === null) return
        try {
          setStats(await rpc.stats({ sessionID: root }, { location: location() }))
          setFailed(false)
        } catch {
          setFailed(true)
        }
      }

      createEffect(() => {
        void refresh()
      })

      const unsubscribe = rpc.events.on("scan", (event) => {
        if (event.data.sessionID !== rootID()) return
        setStats((prev) => ({ healthy: prev?.healthy ?? false, redactions: event.data.redactions }))
        setFailed(false)
      })
      onCleanup(unsubscribe)

      const open = () => {
        const root = rootID()
        if (root === null) return
        openModal(root)
      }

      const healthColor = (): RGBA =>
        !failed() && stats()?.healthy === true
          ? context.theme.text.feedback.success.base
          : context.theme.text.feedback.error.base

      const redactions = () => stats()?.redactions ?? 0

      // @opentui/solid reads span colors from style.fg; a bare fg prop is ignored
      // and SpanProps omits the field.
      // Only the Open Log chip opens the log, so the rest of the sidebar stays
      // selectable. background.action.primary.base is transparent, so the chip
      // uses raised.max with a dimmed, non-bold text.muted label.
      return (
        <box flexDirection="column" width="100%">
          <box flexDirection="row" width="100%" justifyContent="space-between">
            <text>
              <span {...{ style: { fg: context.theme.text.base } }}>Veil </span>
              <span {...{ style: { fg: healthColor() } }}>●</span>
            </text>
            <box
              focusable={false}
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={context.theme.background.raised.max}
              onMouseUp={() => open()}
            >
              <text style={{ fg: context.theme.text.muted }}>Open Log</text>
            </box>
          </box>
          <box flexDirection="row" width="100%" justifyContent="space-between">
            <box paddingLeft={1}>
              <text style={{ fg: context.theme.text.muted }}>Redactions</text>
            </box>
            <text style={{ fg: context.theme.text.muted }}>{String(redactions())}</text>
          </box>
        </box>
      )
    }

    context.ui.slot({
      append: "sidebar.content",
      render: ({ sessionID }) => <Sidebar sessionID={sessionID} />,
    })
  },
})
