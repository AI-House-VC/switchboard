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
| `needs_reply` unknown and automated senders | Buckets in order `one_to_one`, `group`, `unknown_sender`; `limit` per bucket, with totals in `counts`. `unknown_sender` = iMessage/WhatsApp 1:1 from someone not in Contacts you've never replied to. Short codes (<8 digits) and alphanumeric senders dropped. LinkedIn strangers stay in `one_to_one`. | On Sri's Mac 25 of 47 waiting iMessage threads were unknown never-replied senders (mostly automated), and a single limit cut every group off. A new founder on an unsaved number still appears, last. |
| M0 elicitation spike | Claude Code and Desktop only now (recorded from the `client_connected` audit event). Dot and Grok Bot in M4. | They can't reach the daemon until the M4 tunnels exist. |
| Tabernacle readers | Logic rewritten in TypeScript with a "ported from" note; no Tabernacle data or state copied. | Spec §3, §4. |
| Backfill | 12 months on every channel; no pruning afterwards. | Search depth versus size of the local copy of private messages. |
| Streamable HTTP on loopback | Deferred to M4. M0–M2 serve MCP over the unix socket only. | Only remote clients need it. |
| CI | Ubuntu runners, fixtures only. | macOS minutes cost 10× on a private org repo; the readers are plain SQLite. |
| Local client identity | Socket is 0600, but every process running as the user can open it, so `--client` is a label, not authentication. | Correction to the spec's "protected per-client credentials" for local shims (§4.1, §6). Matters from M3 on. |

## M3: sending (decided 2026-11-06)

| Topic | Decision | Why |
|---|---|---|
| Approval surface | Under `confirm`, approval comes from MCP elicitation where the client declares it, otherwise the local notification + loopback approval page (§6 step 4). | Sri's choice: best UX in Claude Code, no extra helper. |
| Known gap: self-approval | Neither path is hardened against a local agent answering it: any process running as the user can reach the loopback page (CSRF token included, since it can fetch the page), and elicitation is not verified to be human-only. Sri declined a Touch ID/password guard. M3 records this in `docs/SPIKES.md` and in `channel_status`; it does **not** meet the spec's "verify the response cannot be supplied by the model" (§6 step 4) or the AI House "human approves the exact message" rule by construction. | Recorded so the gap is visible, not silently assumed closed. Revisit before M4 or any second user. |
| New conversations | `send_message` may start new 1:1 conversations on every channel: LinkedIn 1:1 by profile slug, iMessage 1:1 to handles in Contacts (spec guard kept), WhatsApp prefill 1:1 by phone. No new groups; existing groups by thread id (LinkedIn) or after the iMessage group spike. | Sri's choice: useful for outreach. More LinkedIn account risk than replies only. |
| LinkedIn sending | On for Sri's account, with spec caps: 30/day, 2/minute, ≥30 s apart, shared across clients; stop on auth challenge or restriction signal. | Each send is still individually approved. |
| Drafts | `draft_message`, `send_draft`, `list_drafts`, `update_draft`, `discard_draft` built in M3 as thin wrappers over the one `send_message` path. | Spec M3 scope; cheap once the outbox exists. |
| Approval window and caps | Approval expires after 10 minutes; iMessage 30/day. | Spec defaults. |
| Outbox body retention | Message bodies in `outbox.db` are purged 30 days after an operation reaches a terminal state; hashes, statuses and idempotency keys (hashed) are kept. | Spec §7 asks for a retention policy; enough for status lookups and disputes. |
| Live acceptance tests | One colleague Sri named in-session receives the live iMessage, WhatsApp-prefill and LinkedIn tests. Each exact text is approved by Sri before it is sent. The name is not recorded in the repo. | Separate, exact approval per §6 and AI House §4. |
