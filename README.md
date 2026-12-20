# opencode-veil

[opencode](https://opencode.ai) plugin that redacts secrets before they reach the upstream LLM.
On each turn opencode hands the plugin the full outgoing message array through
`ctx.session.hook("context", …)`. veil scans each user text part (including the synthetic parts
opencode injects for `@`-mention file references) and each completed tool output, and splices
matches out as `[REDACTED:<rule-id>]`.

Tool outputs are the primary leak vector. `cat .env`, `gh auth token`, PEM files; much of what
the model sees arrives through completed tool parts, not typing. Tool inputs, error outputs, and
anything still pending or running stay untouched. Those states carry no output text to scrub yet,
and inputs are yours.

`@`-mentioning a file is an equally direct vector: opencode resolves the reference by injecting
the file's contents into the user message as synthetic text parts and sends them to the model.
Those parts are scanned like typed text. Only `ignored` parts (which never reach the model) are
skipped.

Assistant text parts are never scanned. They are the model's own prior output.

Nothing ever blocks a prompt. Any scanner error is logged and the text passes through unchanged.

Detection is fully local. [betterleaks](https://github.com/betterleaks/betterleaks) runs
in-process through its Node SDK (`@betterleaks/sdk`): no temp files, no network, no subprocess, no
generative model involved. If the native addon is unavailable (an unsupported platform), the plugin
disables itself and logs a warning to opencode.

## Install

The scanner ships as an npm dependency (`@betterleaks/sdk`) with a prebuilt native addon; there is
nothing to install separately. Requires macOS or glibc Linux; Windows is not supported. The sidebar
shows whether the engine is available as a health dot and the current session's redaction count;
see [Sidebar indicator](#sidebar-indicator).

Add the package to opencode.json:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@acramsay/opencode-veil"]
}
```

opencode installs the package with Bun at startup. The plugin registers the `context`,
`compaction`, `generate`, and `title` session hooks, so every model request kind is covered.

## Local development

`opencode.json` at the repo root loads the plugin from source through `./src/dev` and disables the
published package with `-veil`, so only this checkout runs. v2 resolves local plugin entries as
directories, which is why `./src/dev` works and a bare `@acramsay/opencode-veil@file:.` spec fails
with `Plugin entrypoint not found`. Run opencode from this directory to pick it up.

## Redaction log

Every redaction inserts one row into a local SQLite database at `~/.cache/veil/veil.db`, table
`veil_events`. A row records the timestamp, the root session id and the exact session id, the
locator (a message id for text spans, a tool-call id for tool spans) and part id, the span kind
(`text` or `tool`), the number of secrets redacted, and the rule ids. The secret value is never
stored, only which rules matched.

Only spans the scanner actually redacted are persisted. Clean spans and fail-open errors go to the
opencode log instead. Rows are scoped to the root session, so a subagent's redactions roll up to
the session you're looking at, and are deleted when their session is deleted.

## Sidebar indicator

The TUI sidebar shows a two-row block:

```
Veil ●                    Open Log
 Redactions                     3
```

Row 1 is the `Veil` label with a health dot and the `Open Log` button, which opens the
[redaction log modal](#redaction-log-modal). The dot is green when the engine is available and red
when it is missing or the plugin is unreachable. Row 2 shows the `Redactions` label and how many secrets
veil has redacted in the current session, read from the redaction log so it survives a server
restart. The block always renders, showing a red dot and `0` before the first response.

## Redaction log modal

Open the log from the `Open Log` button, the `<leader>v` keybind (the default leader is `ctrl+x`),
or the command palette entry "Veil: redaction log". Rebind it with `keybinds["veil.redactions"]` in
`opencode.json`.

The modal lists one row per redaction for the active root session and its subagent children: time
(relative), kind, matched rule(s), session name, and secret count.

- `j` / `k` (or `↓` / `↑`) move the selection, wrapping at the ends
- `space` expands the selected row into one excerpt window per secret, masked as `[REDACTED:<rule>]`
- `r` reveals the raw secret in the selected expanded row; `space` resets it to masked
- `shift+j` / `shift+k` scroll the modal
- `return` opens the session that produced the selected redaction
- `q` / `esc` close

Excerpts are resolved from opencode's persisted session history when the modal opens; Veil stores
no copy of the text. A row whose source text can no longer be resolved renders without an excerpt.

## Known behavior

- Redaction mutates only the outgoing request. The stored session and persisted history keep
  the raw text. This plugin does not rewrite history.
- Scan results are cached by content hash and re-applied on every model call, so a repeated
  span costs a hash lookup rather than another scan.
- Assistant text, reasoning, system parts, media/file parts, and tool inputs pass through
  unscrubbed. Tool inputs are model-authored and redacting them would corrupt legitimate
  writes, so they stay untouched by design.
- `@`-mention file injection is scanned, but the stored session still keeps the raw file text;
  redaction applies to the outgoing prompt only.
- betterleaks decodes base64, hex, and percent-wrapped secrets before matching (decode depth 5).
  veil redacts the encoded span as it appears in the text.
- betterleaks' default ruleset deliberately allowlists example keys (`AKIA...EXAMPLE`) and
  entropy-filters low-variance strings. `fixtures.json` records shapes that reliably do and don't
  match.
- JWTs are redacted by betterleaks' `jwt` rule. They are secrets, not hard negatives.
- The modal's excerpts come from the persisted session, which keeps raw text, so `r` can display
  a raw secret on screen. Excerpts are masked by default.

## Development

```
bun install
bun run typecheck
bun run test              # unit: scanner, target collection, betterleaks fixtures
bun run test:integration  # spawns opencode2 against a local provider stub
bun run build:tui         # precompile the TUI entry from src/tui.tsx
```

The published TUI entry is a precompiled copy of `src/tui.tsx`, a workaround for opencode not
running the Solid JSX transform on TSX from `node_modules`. Run `bun run build:tui` after editing
`src/tui.tsx`; `prepublishOnly` regenerates it on release.

Unit tests are co-located in `src/*.test.ts`. The betterleaks suite runs in-process against the
installed native addon and skips with a hint when the addon is unavailable; the scanner and
collector suites use injected fakes and need nothing external. `fixtures.json` contains synthetic
secrets that betterleaks must match, so GitHub may raise secret-scanning alerts on this repo. Those
are expected false positives.

Integration tests (`test/integration.test.ts`) spawn a real `opencode2 run --standalone` in a
throwaway project. A local OpenAI-compatible stub stands in for the provider, so there is no
provider key and no network: the test asserts the captured outbound request body contains the
redaction and never the raw secret. It is local/opt-in — CI runs unit tests only — and skips with
a hint when `opencode2` is not on PATH. Set `VEIL_TEST_OPENCODE` to use a different binary.

## Future work

- **Media/file content** is not scanned. v2 `media` content parts and `file` entries inside
  `tool-result` content can carry secrets (data URIs, referenced files). They pass through
  unscrubbed today.
- **Assistant text and reasoning** are trusted as model output and not scanned. They can only
  carry a secret that leaked through some other vector.

## Releases

Trunk-based: work merges to `main` and semantic-release runs in CI on every push to `main`.
Conventional commits drive the bumps (`feat` minor, `fix` patch, breaking changes major); each
release publishes to npm, updates `package.json` and `CHANGELOG.md`, and creates a GitHub release.
Never push a `v*` tag by hand, and never publish from a local machine.

MIT license.
