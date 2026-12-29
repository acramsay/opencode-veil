import type { Database } from "bun:sqlite"
import type { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import { excerptParts, scanText } from "./betterleaks"
import { countRedactions, listRedactions, type RedactionRow, type Stats } from "./store"

export const Veil = Rpc.define({
  id: "veil",
  methods: {
    stats: {
      input: z.object({ sessionID: z.string() }),
      output: z.object({ healthy: z.boolean(), redactions: z.number() }),
    },
    redactions: {
      input: z.object({ sessionID: z.string(), limit: z.number().optional() }),
      output: z.array(
        z.object({
          id: z.number(),
          ts: z.number(),
          sessionID: z.string(),
          locator: z.string().nullable(),
          partID: z.string().nullable(),
          kind: z.enum(["text", "tool"]),
          secrets: z.number(),
          rules: z.array(z.string()),
        }),
      ),
    },
    excerpt: {
      input: z.object({ text: z.string() }),
      output: z.array(
        z.object({ rule: z.string(), before: z.string(), secret: z.string(), after: z.string() }),
      ),
    },
  },
  events: {
    scan: { schema: z.object({ sessionID: z.string(), redactions: z.number() }) },
  },
})

export type ScanEvent = { sessionID: string; redactions: number }

export type VeilRpc = {
  events: { emit: (name: "scan", data: ScanEvent) => Promise<void> }
  dispose: () => Promise<void>
}

// Reads from the shared DB, not an instance's memory, so it stays correct no
// matter which per-location instance handles the call.
export function statsFor(db: Database, healthy: boolean, sessionID: string): Stats {
  return { healthy, redactions: countRedactions(db, sessionID) }
}

export function redactionsFor(db: Database, sessionID: string, limit?: number): RedactionRow[] {
  return listRedactions(db, sessionID, limit)
}

// `setup` runs once per location, and each location loads its own module
// instance, so this registers unconditionally. The host accepts the same id from
// several locations, and each location disposes only its own registration.
export function registerVeil(
  ctx: Plugin.Context,
  db: Database,
  healthy: boolean,
): Promise<VeilRpc> {
  return ctx.rpc.register(Veil, {
    stats: async ({ sessionID }) => statsFor(db, healthy, sessionID),
    redactions: async ({ sessionID, limit }) => redactionsFor(db, sessionID, limit),
    excerpt: async ({ text }) => {
      try {
        return excerptParts(text, await scanText(text))
      } catch {
        return []
      }
    },
  })
}
