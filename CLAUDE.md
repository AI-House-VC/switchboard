# Switchboard

Local, per-user MCP connector that lets a person's AI harnesses read (and, from M3, send) their LinkedIn,
iMessage and WhatsApp conversations. Spec: `docs/SPEC.md` (committed as written; decisions that refine it
are in `docs/DECISIONS.md`). Terms: `docs/GLOSSARY.md`.

## Commands
- `./check`: typecheck (tsc), lint (biome), tests (bun test). Must pass before anything is done.
- `./scripts/build.sh`: compile `dist/switchboard` and sign it ("Switchboard Dev" identity if present).
- `./scripts/fetch-allman.sh`: download the pinned allman into `vendor/` and verify the sha256 pin.
- `./scripts/make-dev-cert.sh`: one-time, creates the local code-signing identity so FDA survives rebuilds.
- `dist/switchboard install | doctor | daemon | mcp --client <label>`.

## Rules
- **Never open a live Apple/WhatsApp database.** Read only from temp copies (`withTempCopies`).
- **All LinkedIn network I/O goes through the pinned allman binary**, argv arrays only, absolute
  `--store` (and `--account` when configured). Never read `COOKIES.json`. Never auto-upgrade allman:
  bump `ALLMAN_VERSION` and the sha256 pin together.
- **Tests never reach the real allman or LinkedIn.** Point `SWITCHBOARD_ALLMAN` at `scripts/fake-allman.sh`.
- **Synthetic data only** in fixtures, tests, logs, commits and docs (555-01xx numbers, example.com).
- **Logs hold no content.** The audit log records tool, client, redacted arg shapes and sizes. Doctor and
  install print counts only. When verifying against real data, report counts/ids, never message text.
- Every body leaving the index is wrapped `{ untrusted_text }`; tool descriptions say it's third-party data.
- `index.db` is a rebuildable cache. Durable send state (outbox, drafts, approvals) goes in a separate
  `outbox.db` (M3) and must never be lost by an index rebuild.
- Sending (M3): one policy-checked path, `send_message`; `send_draft` wraps it. AI House profile is
  `confirm` with exact, in-session human approval; `autonomous` is unavailable there. No send code exists
  before M3.
- Client labels (`--client`) are audit/policy names, not proof of identity: any local process running as
  the user can open the 0600 socket. Remote clients (M4) get distinct bearer tokens.

## Layout
`src/adapters/{linkedin,imessage,whatsapp,contacts}` readers · `src/index` schema + queries ·
`src/mcp` tools + stdio shim · `src/daemon` switchboardd · `src/cli` install/doctor ·
`tests/fixtures` synthetic world builders.
