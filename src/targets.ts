import type { Message } from "@opencode/ai"
import type { ScanTarget } from "./scan"

// Minimal mutable views over the v2 message schema. The SDK types are readonly,
// but the hook hands us a mutable draft, so we cast once and write through.
type TextPart = { type: "text"; text: string }
type ContentEntry = { type: string; text?: string }
type ToolResult = { type: string; value: unknown }
type ToolResultPart = { type: "tool-result"; id: string; result: ToolResult }
type Part = TextPart | ToolResultPart | { type: string }

// Picks scannable spans out of a v2 model request: user text parts and tool
// results. User-authored text and tool output are the leak vectors; assistant
// text, reasoning, system, media, and tool inputs stay untouched. Redaction
// mutates the outgoing request only, never persisted history.
export function collectTargets(messages: Array<Message>, sessionID: string): ScanTarget[] {
  const out: ScanTarget[] = []
  messages.forEach((message, mi) => {
    const content = message.content as unknown as Part[]
    content.forEach((part, pi) => {
      if (message.role === "user" && part.type === "text") {
        const text = part as TextPart
        const locator = message.id ?? `message-${mi}`
        push(out, { partID: `${locator}:${pi}`, locator, sessionID, kind: "text", get: () => text.text, set: (v) => { text.text = v } })
      } else if (part.type === "tool-result") {
        const toolResult = part as ToolResultPart
        collectResult(out, toolResult.id, sessionID, toolResult.result)
      }
    })
  })
  return out
}

function collectResult(
  out: ScanTarget[],
  locator: string,
  sessionID: string,
  result: ToolResult,
): void {
  if (result.type === "content") {
    const entries = (result.value ?? []) as ContentEntry[]
    entries.forEach((entry, ei) => {
      if (entry.type !== "text" || typeof entry.text !== "string") return
      push(out, {
        partID: `${locator}:${ei}`,
        locator,
        sessionID,
        kind: "tool",
        get: () => entry.text as string,
        set: (v) => { entry.text = v },
      })
    })
    return
  }
  // text / error / json: scan every string leaf of the value.
  if (typeof result.value === "string") {
    push(out, {
      partID: `${locator}:0`,
      locator,
      sessionID,
      kind: "tool",
      get: () => result.value as string,
      set: (v) => { result.value = v },
    })
    return
  }
  let leaf = 0
  walkStrings(result.value, (get, set) =>
    push(out, { partID: `${locator}:${leaf++}`, locator, sessionID, kind: "tool", get, set }),
  )
}

// Client-side mirror of the spans collectResult scans. A persisted tool state
// carries result text in `content` (text entries) and, for non-content results,
// in `metadata` (the client has no `result` union). Precedence mirrors
// collectResult: if `content` has a text entry, only those are used; otherwise
// the metadata string leaves stand in for the value the server would walk.
// `input` is excluded because the server scans results, not inputs. Returns the
// spans joined in order, or undefined when the state holds no result text. Takes
// `unknown` because the SDK tool-state union's streaming member shares no field
// with this shape.
export function toolStateText(state: unknown): string | undefined {
  const { content, metadata } = (state ?? {}) as {
    content?: Array<{ type: string; text?: string }>
    metadata?: unknown
  }
  const parts: string[] = []
  for (const entry of content ?? []) {
    if (entry.type === "text" && typeof entry.text === "string" && entry.text.length > 0) {
      parts.push(entry.text)
    }
  }
  if (parts.length > 0) return parts.join("\n")
  walkStrings(metadata, (get) => {
    const text = get()
    if (text.length > 0) parts.push(text)
  })
  return parts.length > 0 ? parts.join("\n") : undefined
}

function walkStrings(
  value: unknown,
  emit: (get: () => string, set: (v: string) => void) => void,
): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) walkSlot(value, i, emit)
  } else if (value && typeof value === "object") {
    for (const key of Object.keys(value)) walkSlot(value as Record<string, unknown>, key, emit)
  }
}

function walkSlot(
  container: unknown,
  key: string | number,
  emit: (get: () => string, set: (v: string) => void) => void,
): void {
  const record = container as Record<string | number, unknown>
  const value = record[key]
  if (typeof value === "string") {
    emit(() => record[key] as string, (v) => { record[key] = v })
  } else if (value && typeof value === "object") {
    walkStrings(value, emit)
  }
}

function push(out: ScanTarget[], target: ScanTarget): void {
  if (target.get().length > 0) out.push(target)
}
