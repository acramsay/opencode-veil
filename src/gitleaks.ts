export type Finding = {
  rule: string
  match: string
}

export async function checkBinary(binary = "gitleaks"): Promise<boolean> {
  try {
    const proc = Bun.spawn([binary, "version"], { stdout: "ignore", stderr: "ignore" })
    return (await proc.exited) === 0
  } catch {
    return false
  }
}

// Findings are spliced out via `match` (not line/col) because multi-line
// matches have imprecise end columns in gitleaks' report.
export async function scanText(text: string, binary = "gitleaks"): Promise<Finding[]> {
  const args = [binary, "stdin", "--no-banner", "-l", "fatal", "-f", "json", "-r", "-"]
  const proc = Bun.spawn(args, { stdin: "pipe", stdout: "pipe", stderr: "ignore" })
  proc.stdin.write(text)
  proc.stdin.end()
  const code = await proc.exited
  if (code !== 0 && code !== 1) throw new Error(`gitleaks exited with code ${code}`)
  const out = (await new Response(proc.stdout).text()).trim()
  const found = (JSON.parse(out || "[]")) as Array<{ RuleID: string; Match: string }>
  return found.map((f) => ({ rule: f.RuleID, match: f.Match }))
}

export function redactText(text: string, findings: Finding[]): string {
  let out = text
  for (const f of findings) {
    out = out.split(f.match).join(`[REDACTED:${f.rule}]`)
  }
  return out
}

export type ExcerptPart = { rule: string; before: string; secret: string; after: string }

// One structured excerpt per finding: the matched span plus a `radius`-char
// window each side, whitespace-collapsed and trimmed. A finding whose `match`
// is absent is skipped; duplicate matches yield duplicate entries. Output is in
// document order (match index, then rule) because gitleaks returns findings in
// nondeterministic Go-map order.
export function excerptParts(text: string, findings: Finding[], radius = 40): ExcerptPart[] {
  const parts: { index: number; part: ExcerptPart }[] = []
  const collapse = (value: string): string => value.replace(/\s+/g, " ").trim()
  for (const f of findings) {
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
