import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkBinary } from "./gitleaks"
import { Veil, redactionsFor, registerVeil, statsFor } from "./rpc"
import { openDb, recordRedaction } from "./store"

const BINARY = process.env.VEIL_TEST_BINARY ?? "gitleaks"
const binaryOk = await checkBinary(BINARY)

const tempDb = () => join(mkdtempSync(join(tmpdir(), "veil-rpc-")), "veil.db")

const event = (overrides: Partial<Parameters<typeof recordRedaction>[1]> = {}) => ({
  rootID: "root",
  sessionID: "root",
  locator: "m1",
  partID: "p1",
  kind: "text" as const,
  secrets: 1,
  rules: ["github-pat"],
  ...overrides,
})

describe("statsFor", () => {
  test("sums the root's redactions and passes health through", () => {
    const dbPath = tempDb()
    recordRedaction(openDb(dbPath), event({ secrets: 2 }))
    recordRedaction(openDb(dbPath), event({ secrets: 3, partID: "p2" }))
    expect(statsFor(openDb(dbPath), true, "root")).toEqual({ healthy: true, redactions: 5 })
  })

  test("passes healthy through unchanged", () => {
    expect(statsFor(openDb(tempDb()), false, "root")).toEqual({ healthy: false, redactions: 0 })
  })

  test("returns zero for an unknown root", () => {
    expect(statsFor(openDb(tempDb()), true, "absent").redactions).toBe(0)
  })
})

describe("redactionsFor", () => {
  test("returns the root's rows newest first", () => {
    const db = openDb(tempDb())
    recordRedaction(db, event({ locator: "a" }))
    recordRedaction(db, event({ locator: "b" }))
    expect(redactionsFor(db, "root").map((r) => r.locator)).toEqual(["b", "a"])
  })

  test("honours the limit", () => {
    const db = openDb(tempDb())
    recordRedaction(db, event({ locator: "a" }))
    recordRedaction(db, event({ locator: "b" }))
    expect(redactionsFor(db, "root", 1).map((r) => r.locator)).toEqual(["b"])
  })

  test("returns rows in the RPC output shape with rules as an array", () => {
    const db = openDb(tempDb())
    recordRedaction(db, event({ locator: "m1", partID: "p1", rules: ["aws-key", "slack-token"] }))
    expect(redactionsFor(db, "root")).toEqual([
      {
        id: 1,
        ts: expect.any(Number),
        sessionID: "root",
        locator: "m1",
        partID: "p1",
        kind: "text",
        secrets: 1,
        rules: ["aws-key", "slack-token"],
      },
    ])
  })

  test("keeps a null locator through listRedactions and the RPC output schema", () => {
    const db = openDb(tempDb())
    db.query(
      `INSERT INTO veil_events (ts, root_id, session_id, locator, part_id, kind, secrets, rules)
       VALUES (1, 'root', 'root', NULL, NULL, 'tool', 1, '["github-pat"]')`,
    ).run()
    const rows = redactionsFor(db, "root")
    expect(rows).toEqual([
      {
        id: 1,
        ts: 1,
        sessionID: "root",
        locator: null,
        partID: null,
        kind: "tool",
        secrets: 1,
        rules: ["github-pat"],
      },
    ])
    expect(Veil.methods.redactions.output.safeParse(rows).success).toBe(true)
  })

  test("excludes rows from a different root", () => {
    const db = openDb(tempDb())
    recordRedaction(db, event({ locator: "a" }))
    recordRedaction(db, event({ rootID: "other", sessionID: "other", locator: "c" }))
    expect(redactionsFor(db, "root").map((r) => r.locator)).toEqual(["a"])
  })
})

// Captures the handlers registerVeil passes to the host, mirroring the stub
// ctx in plugin.test.ts, so the handler can be driven without a real server.
const register = async () => {
  let captured: Record<string, unknown> = {}
  const ctx = {
    rpc: {
      register: async (_def: unknown, handlers: Record<string, unknown>) => {
        captured = handlers
        return { events: { emit: async () => {} }, dispose: async () => {} }
      },
    },
  }
  await registerVeil(ctx as never, openDb(tempDb()), true)
  return captured
}

describe("excerpt", () => {
  test("is declared with a string input and structured-parts output", () => {
    expect(Veil.methods.excerpt.input.safeParse({ text: "x" }).success).toBe(true)
    expect(Veil.methods.excerpt.input.safeParse({ nope: 1 }).success).toBe(false)
    expect(
      Veil.methods.excerpt.output.safeParse([
        { rule: "r", before: "a", secret: "s", after: "b" },
      ]).success,
    ).toBe(true)
    expect(Veil.methods.excerpt.output.safeParse(["[REDACTED:r]"]).success).toBe(false)
  })

  if (!binaryOk) {
    test.skip("handler returns structured parts (SKIPPED: gitleaks not on PATH)", () => {})
  } else {
    test("handler returns structured excerpt parts for a detected secret", async () => {
      const handlers = await register()
      // Built from parts so no secret-shaped literal sits in the source.
      const secret = ["glpat", "0123456789abcdefghij"].join("-")
      const excerpt = handlers.excerpt as (
        input: { text: string },
      ) => Promise<Array<{ rule: string; before: string; secret: string; after: string }>>
      const parts = await excerpt({ text: `token ${secret} end` })
      expect(parts.length).toBeGreaterThan(0)
      const part = parts.find((entry) => entry.rule === "gitlab-pat")
      expect(part?.secret).toBe(secret)
      expect(part?.before).toContain("token")
      expect(part?.after).toContain("end")
    })
  }
})
