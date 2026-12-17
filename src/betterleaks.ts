import { createScanner, type Finding as SdkFinding, type Scanner } from "@betterleaks/sdk"

export type Finding = {
  rule: string
  match: string
}

// betterleaks decodes base64/hex/percent-wrapped secrets before matching; 5 is
// the depth the CLI defaults to. The SDK default is 0, so it must be set here.
const DECODE_DEPTH = 5
const MAX_INPUT_BYTES = 64 << 20

// Rule compilation is expensive and scans run off the JS thread, so one scanner
// serves every span. Created lazily: the SDK's native addon is loaded on first
// use, so an unsupported platform (a missing addon) fails here rather than at
// import, keeping the plugin itself loadable.
let scanner: Promise<Scanner> | undefined

function getScanner(): Promise<Scanner> {
  scanner ??= createScanner({ maxDecodeDepth: DECODE_DEPTH, maxInputBytes: MAX_INPUT_BYTES })
  return scanner
}

// Probes the engine so setup can disable the plugin (pass-through) when the
// native addon is unavailable.
export async function checkHealth(): Promise<boolean> {
  try {
    await getScanner()
    return true
  } catch {
    return false
  }
}

// The literal span to splice out. An ordinary finding carries the extracted
// value verbatim in the text. A decoded finding (base64/hex/percent) carries the
// decoded value, which is absent from the source, so recover the encoded span
// from the reported one-based UTF-8 byte columns instead.
function literal(finding: SdkFinding, text: string): string {
  const value = finding.match.value
  if (value && text.includes(value)) return value
  const { start_column: start, end_column: end } = finding.location
  if (start !== undefined && end !== undefined && end > start) {
    const span = Buffer.from(text, "utf8").subarray(start - 1, end).toString("utf8")
    if (span) return span
  }
  return value
}

export async function scanText(text: string): Promise<Finding[]> {
  const result = await (await getScanner()).scanText(text)
  return result.findings.map((f) => ({ rule: f.rule_id, match: literal(f, text) }))
}

export function redactText(text: string, findings: Finding[]): string {
  let out = text
  for (const f of findings) {
    if (!f.match) continue
    out = out.split(f.match).join(`[REDACTED:${f.rule}]`)
  }
  return out
}

export type ExcerptPart = { rule: string; before: string; secret: string; after: string }

// One structured excerpt per finding: the matched span plus a `radius`-char
// window each side, whitespace-collapsed and trimmed. A finding whose `match`
// is absent is skipped; duplicate matches yield duplicate entries. Output is in
// document order (match index, then rule).
export function excerptParts(text: string, findings: Finding[], radius = 40): ExcerptPart[] {
  const parts: { index: number; part: ExcerptPart }[] = []
  const collapse = (value: string): string => value.replace(/\s+/g, " ").trim()
  for (const f of findings) {
    if (!f.match) continue
    const index = text.indexOf(f.match)
    if (index < 0) continue
    const start = Math.max(0, index - radius)
    const end = Math.min(text.length, index + f.match.length + radius)
    let before = collapse(text.slice(start, index))
    let after = collapse(text.slice(index + f.match.length, end))
    if (start > 0) before = `…${before}`
    if (end < text.length) after = `${after}…`
    parts.push({ index, part: { rule: f.rule, before, secret: f.match, after } })
  }
  parts.sort((a, b) => a.index - b.index || (a.part.rule < b.part.rule ? -1 : a.part.rule > b.part.rule ? 1 : 0))
  return parts.map((p) => p.part)
}
