import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { redactionsFor, statsFor } from "./rpc"
import { openDb, recordRedaction } from "./store"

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

  test("excludes rows from a different root", () => {
    const db = openDb(tempDb())
    recordRedaction(db, event({ locator: "a" }))
    recordRedaction(db, event({ rootID: "other", sessionID: "other", locator: "c" }))
    expect(redactionsFor(db, "root").map((r) => r.locator)).toEqual(["a"])
  })
})
