import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { countRedactions, deleteSessionEvents, listRedactions, openDb, recordRedaction } from "./store"

const tempDb = () => join(mkdtempSync(join(tmpdir(), "veil-store-")), "veil.db")

// Seeds a veil_events table with the given locator column name, to exercise the
// openDb migration.
const rawDb = (path: string, column: "message_id" | "locator") => {
  const db = new Database(path, { create: true })
  db.run(
    `CREATE TABLE veil_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      root_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      ${column} TEXT,
      part_id TEXT,
      kind TEXT NOT NULL,
      secrets INTEGER NOT NULL,
      rules TEXT NOT NULL
    )`,
  )
  db.run(
    `INSERT INTO veil_events (ts, root_id, session_id, ${column}, part_id, kind, secrets, rules)
     VALUES (1, 'root', 'root', 'msg_1', 'p', 'text', 1, '["github-pat"]')`,
  )
  db.close()
}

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

describe("store", () => {
  test("records a redaction and counts it under its root", () => {
    const db = openDb(tempDb())
    recordRedaction(db, event())
    expect(countRedactions(db, "root")).toBe(1)
  })

  test("sums secrets across rows for a root", () => {
    const db = openDb(tempDb())
    recordRedaction(db, event({ secrets: 2 }))
    recordRedaction(db, event({ secrets: 3, partID: "p2" }))
    recordRedaction(db, event({ rootID: "other", sessionID: "other", secrets: 9 }))
    expect(countRedactions(db, "root")).toBe(5)
    expect(countRedactions(db, "other")).toBe(9)
    expect(countRedactions(db, "absent")).toBe(0)
  })

  test("deletes every row of a deleted root, including child contributions", () => {
    const db = openDb(tempDb())
    recordRedaction(db, event({ sessionID: "root" }))
    recordRedaction(db, event({ sessionID: "child" }))
    recordRedaction(db, event({ rootID: "keep", sessionID: "keep" }))
    deleteSessionEvents(db, "root")
    expect(countRedactions(db, "root")).toBe(0)
    expect(countRedactions(db, "keep")).toBe(1)
  })

  test("deletes a child's rows by session id without touching the root's own", () => {
    const db = openDb(tempDb())
    recordRedaction(db, event({ sessionID: "root" }))
    recordRedaction(db, event({ sessionID: "child" }))
    deleteSessionEvents(db, "child")
    const remaining = db
      .query<{ session_id: string }, []>("SELECT session_id FROM veil_events")
      .all()
    expect(remaining.map((r) => r.session_id)).toEqual(["root"])
  })

  test("reuses one handle per resolved path", () => {
    const path = tempDb()
    expect(openDb(path)).toBe(openDb(path))
    expect(openDb(path)).not.toBe(openDb(tempDb()))
  })

  test("renames an old message_id column to locator, preserving rows", () => {
    const path = tempDb()
    rawDb(path, "message_id")
    const db = openDb(path)
    const columns = db
      .query<{ name: string }, []>("PRAGMA table_info(veil_events)")
      .all()
      .map((c) => c.name)
    expect(columns).toContain("locator")
    expect(columns).not.toContain("message_id")
    expect(listRedactions(db, "root")).toEqual([
      {
        id: 1,
        ts: 1,
        sessionID: "root",
        locator: "msg_1",
        partID: "p",
        kind: "text",
        secrets: 1,
        rules: ["github-pat"],
      },
    ])
  })

  test("leaves a table that already has locator unchanged", () => {
    const path = tempDb()
    rawDb(path, "locator")
    const db = openDb(path)
    const columns = db
      .query<{ name: string }, []>("PRAGMA table_info(veil_events)")
      .all()
      .map((c) => c.name)
    expect(columns).toContain("locator")
    expect(listRedactions(db, "root")).toHaveLength(1)
  })

  test("lists a root's redactions newest first with parsed rules", () => {
    const db = openDb(tempDb())
    recordRedaction(db, event({ locator: "a", rules: ["github-pat"] }))
    recordRedaction(db, event({ locator: "b", rules: ["aws-key", "slack-token"] }))
    recordRedaction(db, event({ rootID: "other", sessionID: "other", locator: "c" }))
    const rows = listRedactions(db, "root")
    expect(rows.map((r) => r.locator)).toEqual(["b", "a"])
    expect(rows[0].rules).toEqual(["aws-key", "slack-token"])
    expect(rows[0].kind).toBe("text")
    expect(rows[0].partID).toBe("p1")
  })

  test("honours the limit and returns an empty list for an unknown root", () => {
    const db = openDb(tempDb())
    recordRedaction(db, event({ locator: "a" }))
    recordRedaction(db, event({ locator: "b" }))
    expect(listRedactions(db, "root", 1).map((r) => r.locator)).toEqual(["b"])
    expect(listRedactions(db, "absent")).toEqual([])
  })
})
