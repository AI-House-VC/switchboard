# How Switchboard works

This doc covers the moving parts, why they're built the way they are, and the gaps that remain. Terms are
defined in [GLOSSARY.md](GLOSSARY.md).

## The pieces

```
 Claude Code / Claude Desktop / OpenMausBot / any MCP client
        │ stdio: `switchboard mcp --client <label>`        │ or HTTP + bearer token (optional)
        ▼                                                  ▼
  switchboard daemon ── unix socket (0600) ── loopback 127.0.0.1 only
        │
        ├─ readers: LinkedIn (allman store) · iMessage (chat.db copy) · WhatsApp (ChatStorage copy) · Contacts
        ├─ index.db   searchable cache, rebuildable
        ├─ outbox.db  durable send state: operations, drafts, approvals
        └─ senders:   allman (LinkedIn) · osascript → Messages · `open` → WhatsApp (prefilled)
        ▲
  Switchboard.app (menu bar): starts the daemon as its child, sets channel modes, shows health
```

- **Switchboard.app** (`app/`, SwiftUI) holds everything: the app, the `switchboard` helper (TypeScript compiled
  with Bun) and the pinned allman. It runs the daemon as its own child process, because macOS's Full Disk Access
  grant to the app then covers the daemon. A separately registered launch agent was tested and wasn't covered.
  The app starts at login. Quitting it stops Switchboard, and the daemon exits if the app disappears.
- **The daemon** reads each channel on a schedule, writes `index.db`, and serves MCP over a 0600 unix socket.
  Each assistant starts `switchboard mcp --client <label>`, a thin stdio shim that connects to that socket.
- **Data** lives in `~/Library/Application Support/Switchboard/`. allman keeps its LinkedIn store in `~/.allman`.

## Reading

- **iMessage and WhatsApp** are read from temporary copies of their SQLite databases (plus WAL files), never the
  live files. That needs Full Disk Access.
- **LinkedIn** is read from allman's local store. The daemon runs `allman sync` and `allman listen` (argv arrays
  only, absolute `--store`) and never reads allman's cookies. Sign-in (`switchboard linkedin-login`) runs
  `allman login` with an installed Chromium-based browser (Chrome, Edge, Brave or Chromium), because a fresh Mac
  has no Playwright Chromium for allman to fall back on.
- **Contacts** joins handles (phone, email, LinkedIn URL) into one person. People are only joined on exact
  handles, never on names. An assistant can pass handles from another tool, such as a CRM, to `find_person`.
- **Backfill** is 12 months per channel. WhatsApp groups larger than `whatsapp.group_max` (default 8) are
  skipped.
- **Channel modes**, set per channel in the app (`switchboard set-channel`):
  - *Off*: not read, and its rows are deleted from the index.
  - *Read only*: sends are refused with `channel_read_only`.
  - *Read & write*: reads, and sends with approval.
  - A new install starts with everything Off.
- **Untrusted text.** Every message body leaving the index is wrapped `{ untrusted_text }`, and the tool
  descriptions say that it is third-party data. Sender names are truncated.

## Sending

There is one path, and every send tool goes through it: `SendService.send` → `approve` → `dispatch`
(`src/send/service.ts`). Drafts are thin wrappers over it.

1. **Resolve** the target. Existing threads are addressed by id. New conversations are 1:1 only:
   - LinkedIn by profile slug or URL.
   - iMessage only to handles already in Contacts.
   - WhatsApp by phone number.
   - Unsupported cases are errors, never best guesses.
2. **Policy.** Each client label has a `send_policy`:
   - `confirm` (the default) needs the human to approve the exact text, every time.
   - `draft-only` never sends.
   - `autonomous` is refused unless `profile` is `"allow-autonomous"`, and even then only for listed thread ids,
     until an expiry date, within a daily cap.
3. **Approval** is bound to a hash of the exact payload, works once, and expires after 10 minutes. It comes from
   one of two places:
   - an MCP elicitation form in the assistant, when the client supports one, or
   - a macOS notification that opens a local approval page (`127.0.0.1`, CSRF token, same-origin checks).
   Clients set to `approval: "mac_page"` always use the page. So does every HTTP client.
4. **Dispatch** happens once. Only `dispatch` moves an operation to `dispatching`, and nothing is ever retried.
   If a new inbound message arrives after approval, the send becomes `stale`.
   - LinkedIn goes through allman, capped at 30 a day, 2 a minute and at least 30 seconds apart. It stops on an
     auth challenge.
   - iMessage goes through AppleScript into Messages.app, capped at 30 a day. macOS asks for Automation
     permission once.
   - WhatsApp opens the chat with the text typed in, and the human presses Enter (`awaiting_user_send`).

Message text and recipients are passed as argv elements only: `--` before allman's positional arguments, and
`on run argv` for AppleScript. `outbox.db` is separate from the index, so rebuilding the index never loses
send state. Message bodies in the outbox are purged 30 days after an operation finishes.

## Assistants on another machine (optional)

Some bot hosts run on another machine, such as OpenMausBot on a home server. For them the daemon can also
serve MCP over Streamable HTTP on `127.0.0.1:<http.port>`, which is off by default. That endpoint:

- needs a per-client bearer token. The config stores only the token's sha256, and the token decides the
  client.
- binds each session to the token that opened it.
- refuses any `Origin` header and any Host other than loopback or a listed `http.public_hosts` name.

The intended way in is a private proxy, such as `tailscale serve` on the Mac. `scripts/http-token.sh` mints a
token, stores it in 1Password, adds the Mac's tailnet name to `http.public_hosts` (the proxy forwards that
Host), restarts the daemon and checks that the endpoint takes the new token. Switchboard.app restarts its
daemon child when it exits, so the script stops the child; the terminal build's LaunchAgent is kickstarted.

### Relay: when the Mac sleeps

A laptop running Switchboard is often asleep or closed. Some bot hosts connect to every MCP server a bot has
at the start of every turn, and one that doesn't answer stops the turn, even when the bot didn't need it.
`switchboard relay` runs on the bot host and stands in for the Mac:

- It always answers the handshake and the tool list: the Mac's list when the Mac answers, else the last list
  the Mac gave (kept in its state directory), else the list bundled with this version (`src/relay/snapshot.json`).
- It passes each call to the Mac with the caller's own Authorization header. It holds no token and checks
  none; the Mac decides who gets in, and its 401/403 comes back as "refused", not "offline".
- When the Mac doesn't answer, a call returns "Switchboard is offline … Nothing was sent" at once, and the
  relay doesn't wait on the Mac again for 20 seconds.
- It never repeats a call, with one exception: the Mac said it doesn't know the session (it restarted), which
  it says before running anything. A call that fails partway is reported as "may or may not have happened;
  check before repeating", so a send is never doubled.
- It binds loopback, refuses any `Origin` and any non-loopback Host, and logs tool names and outcomes only.

It is plain Node (`scripts/build-relay.sh` → `dist/switchboard-relay.mjs`), so it runs on the Node a bot host
already ships. The bot host's `switchboard` server points at `http://127.0.0.1:47822/mcp`, keeping its header.

## Forwarding (optional)

Off by default. The owner sets it up in Switchboard → Forwarding: the endpoint URL (https, or http to localhost), a
token, which channels, then a switch that first shows what will be sent and to where. The app does this through
`switchboard forward set|on|off|clear|check|run|show`. The token goes into the login Keychain through `security -i`
on stdin, hex-encoded (never argv, never config.json); config.json holds `forward.enabled`, `url`, `channels`,
`owner_name` and `backfill_days`. The daemon re-reads that section on every run, so nothing needs a restart. The wire
format is [docs/forwarding.md](forwarding.md).

- **What goes** (`src/forward/collect.ts`): text messages with a body from the chosen channels, from 1:1s with people
  and from groups. Dropped: phone-channel short-code and alphanumeric senders (the `needs_reply` rule), no-reply
  addresses, and phone-channel 1:1s from senders not in Contacts whom the owner never answered.
- **When**: 10 seconds after the daemon starts, every 15 minutes, after `sync_now`, and when the app asks (turning it
  on, Send Now). One run sends at most 25 batches of at most 200 messages and 3.5 MB each.
- **One forwarder.** Only the daemon sends. The app's Check Connection and Send Now write `forward-request.json`;
  the daemon picks it up within 2 seconds, runs it in the same queue as everything else (one request in flight),
  and answers in status.json (`forward_request`).
- **Durable state** lives in its own `forward.db` (`src/forward/store.ts`), not in the rebuildable index and not in
  the send outbox. It holds queued batches with their seq, the ids already queued, and the seq, ack and backoff
  state. A new batch is built only when every earlier one is acked, and a batch keeps its seq until it is acked, so
  a crash or sleep resends the same seq and the server's dedup makes that safe.
- **Cursor**: the first push starts `backfill_days` back. Each run looks at messages from the floor onward and skips
  ids already queued, so a message indexed late still goes. Once the queue drains, the floor rises to 14 days back
  and older queued ids are forgotten. **A message indexed more than 14 days after it was sent is skipped.**
- **Responses** follow docs/forwarding.md. A 401/403 stops forwarding until a different token is saved, and status
  says reconnect.
- **Remove** (`forward clear`) forgets the URL, the channels, the token and any queued batches. Seq and ack are kept,
  so a seq is never reused.
- **Logs** carry seqs, counts and sizes only, never text, names or the token. Status shows the host, never the token.

## Privacy rules

- The only network traffic is allman to LinkedIn, the assistant to Switchboard, and the owner's opt-in forwarding.
  There is no telemetry.
- The audit log (JSONL, rotated) records the tool, the client, argument shapes and sizes. It never records
  message text. `doctor` and the app show counts and states only.
- Tests and fixtures are synthetic (555-01xx numbers, example.com). They never touch the real allman,
  Messages, WhatsApp or LinkedIn: `scripts/fake-*` stand in for them.

## Signing and Full Disk Access

macOS ties Full Disk Access to the code signature. Releases are signed with a Developer ID, use the hardened
runtime (with Bun's JIT entitlements, `scripts/entitlements.plist`), and are notarized. Dev builds use a local
"Switchboard Dev" identity (`scripts/make-dev-cert.sh`), so the grant survives rebuilds. When the signature
changes, remove the Full Disk Access entry and add it again; toggling it isn't enough.

The bundled allman is checked against the in-repo sha256 pin at build time and then re-signed. The re-signed
copy's hash is sealed inside the app's signature, which is what the daemon and `doctor` check. allman is never
upgraded automatically: changing `ALLMAN_VERSION` and its pin is a deliberate code change.

## Known gaps

- **Approval isn't proven to be human.** Any process running as you can open the 0600 socket, and it can also
  reach the loopback approval page, CSRF token included, because it can fetch the page. MCP elicitation isn't
  verified to be human-only either. `--client` labels are policy names, not identities. A Touch ID or password
  guard on approval would close this, and it's an open design question.
- **LinkedIn depends on allman** and LinkedIn's private API, which can change without notice.
- **iMessage group sends** are off until proven reliable (`imessage.group_send`).
- **Apple Silicon only** for now.

## Not in scope

- Bulk or cold outreach, connection requests, profile scraping.
- Any copy of message content leaving the Mac other than to the assistant you're driving, or to the server the
  owner chose when they turn forwarding on.
- A hosted service.
