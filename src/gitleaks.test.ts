import { describe, expect, test } from "bun:test"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { checkBinary, excerptParts, redactText, scanText, type Finding } from "./gitleaks"

// Runs the local gitleaks binary, so no opencode server is needed. Skips with a
// hint when gitleaks is missing, mirroring the shield-bash binary-check pattern.
const BINARY = process.env.VEIL_TEST_BINARY ?? "gitleaks"
const LATENCY_BUDGET_P95_MS = 500 // stdin spawn measured ~15ms cold

type Fixture = { name: string; text: string; expect: string[] }
const here = dirname(fileURLToPath(import.meta.url))
const fixtures = (await Bun.file(join(here, "..", "test", "fixtures.json")).json()) as Fixture[]

const binaryOk = await checkBinary(BINARY)

describe("excerptParts", () => {
  const finding = (rule: string, match: string): Finding => ({ rule, match })

  test("splits the window into before, secret, and after", () => {
    expect(excerptParts("before secret after", [finding("github-pat", "secret")])).toEqual([
      { rule: "github-pat", before: "before", secret: "secret", after: "after" },
    ])
  })

  test("collapses whitespace and trims each side", () => {
    expect(excerptParts("a\n\n  secret\t\tb  ", [finding("r", "secret")])).toEqual([
      { rule: "r", before: "a", secret: "secret", after: "b" },
    ])
  })

  test("adds a leading ellipsis when the window is truncated at the start", () => {
    const text = `${"x".repeat(100)}secret tail`
    const [part] = excerptParts(text, [finding("r", "secret")], 10)
    expect(part.before.startsWith("…")).toBe(true)
    expect(part.before).toContain("x")
    expect(part.secret).toBe("secret")
  })

  test("adds a trailing ellipsis when the window is truncated at the end", () => {
    const text = `head secret${"y".repeat(100)}`
    const [part] = excerptParts(text, [finding("r", "secret")], 10)
    expect(part.after.endsWith("…")).toBe(true)
    expect(part.after).toContain("y")
  })

  test("adds no ellipsis when the whole text fits in the window", () => {
    expect(excerptParts("a secret b", [finding("r", "secret")], 40)).toEqual([
      { rule: "r", before: "a", secret: "secret", after: "b" },
    ])
  })

  test("returns one entry per finding and skips a match absent from the text", () => {
    expect(
      excerptParts("one secret and two token", [
        finding("a", "secret"),
        finding("b", "token"),
        finding("c", "missing"),
      ]),
    ).toEqual([
      { rule: "a", before: "one", secret: "secret", after: "and two token" },
      { rule: "b", before: "one secret and two", secret: "token", after: "" },
    ])
  })

  test("orders parts by position in the text regardless of finding order", () => {
    expect(
      excerptParts("one secret and two token", [finding("b", "token"), finding("a", "secret")]),
    ).toEqual([
      { rule: "a", before: "one", secret: "secret", after: "and two token" },
      { rule: "b", before: "one secret and two", secret: "token", after: "" },
    ])
  })

  test("breaks ties at the same position by rule", () => {
    expect(
      excerptParts("a secret b", [finding("z-rule", "secret"), finding("a-rule", "secret")]),
    ).toEqual([
      { rule: "a-rule", before: "a", secret: "secret", after: "b" },
      { rule: "z-rule", before: "a", secret: "secret", after: "b" },
    ])
  })
})

describe("gitleaks pipeline", () => {
  describe("fixtures", () => {
    for (const fx of fixtures) {
      if (!binaryOk) {
        test.skip(`redact ${fx.name} (SKIPPED: gitleaks not on PATH; brew install gitleaks)`, () => {})
        continue
      }
      test(`redact ${fx.name}`, async () => {
        const findings: Finding[] = await scanText(fx.text, BINARY)
        const rules = [...new Set(findings.map((f) => f.rule))]
        expect(rules.sort()).toEqual([...fx.expect].sort())
        const redacted = redactText(fx.text, findings)
        for (const f of findings) {
          expect(redacted).toContain(`[REDACTED:${f.rule}]`)
          expect(redacted).not.toContain(f.match)
        }
      })
    }
  })

  // Disabled: this p95 is the slowest of ~10 cold gitleaks subprocess spawns, so it
  // measures process startup, not Veil. That cost varies ~10x between a dev box
  // (~40ms) and a shared CI runner (~440ms), so no absolute budget is both
  // meaningful and stable. Revisit after upgrading to betterleaks when the
  // scanner can run in-process.
  describe.skip("latency", () => {
    if (!binaryOk) {
      test.skip("p95 under budget (SKIPPED: gitleaks not on PATH)", () => {})
    } else {
      test("p95 under budget across fixtures", async () => {
        const timings: number[] = []
        // Longest first to exercise worst-case text sizes.
        const ordered = [...fixtures].sort((a, b) => b.text.length - a.text.length)
        for (const fx of ordered) {
          const start = Date.now()
          await scanText(fx.text, BINARY)
          timings.push(Date.now() - start)
        }
        timings.sort((a, b) => a - b)
        const p95 = timings[Math.max(0, Math.ceil(timings.length * 0.95) - 1)]
        expect(p95).toBeLessThan(LATENCY_BUDGET_P95_MS)
      })
    }
  })
})
