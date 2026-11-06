# Decisions refining the spec

Decided with Sri on 2026-11-06 before the M0–M2 build. `docs/SPEC.md` is kept as written; where this file
is more specific, this file wins.

| Topic | Decision | Why |
|---|---|---|
| Scope of first build | M0–M2, read-only. No send code. | Smallest useful slice with no outbound risk. |
| allman | Pin v0.7.1 (sha256 in `src/adapters/linkedin/allman.ts`), fetched into `vendor/`, installed beside the binary. The system allman is left alone. Store `~/.allman`, absolute `--store`. | Spec §4; the Mac had 0.3.2, which predates flags the spec relies on. |
| Code signing | Local self-signed "Switchboard Dev" identity (`scripts/make-dev-cert.sh`). | Ad-hoc signatures change every build, which resets Full Disk Access. A Developer ID replaces this for M5. |
| Real-data verification | Claude checks counts, ids and pass/fail only; Sri runs checks that show message content. | AI House data-loss rule; no real data in tests. |
| `find_person` and the People Graph | The harness calls `get_person` on the AI House MCP and passes the handles in; the daemon holds no firm credential and makes no firm network call. | Keeps each install's network calls to allman and the harness only. |
| `needs_reply` groups | 1:1 first; groups included, flagged `is_group`, with `inbound_since_my_last`. | Nothing hidden; the agent judges whether a group message was addressed to you. |
| M0 elicitation spike | Claude Code and Desktop only now (recorded from the `client_connected` audit event). Dot and Grok Bot in M4. | They can't reach the daemon until the M4 tunnels exist. |
| Tabernacle readers | Logic rewritten in TypeScript with a "ported from" note; no Tabernacle data or state copied. | Spec §3, §4. |
| Backfill | 12 months on every channel; no pruning afterwards. | Search depth versus size of the local copy of private messages. |
| Streamable HTTP on loopback | Deferred to M4. M0–M2 serve MCP over the unix socket only. | Only remote clients need it. |
| CI | Ubuntu runners, fixtures only. | macOS minutes cost 10× on a private org repo; the readers are plain SQLite. |
| Local client identity | Socket is 0600, but every process running as the user can open it, so `--client` is a label, not authentication. | Correction to the spec's "protected per-client credentials" for local shims (§4.1, §6). Matters from M3 on. |
