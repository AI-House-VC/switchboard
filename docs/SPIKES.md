# Spike results

## M0: client identity and elicitation (2026-11-06)

Recorded from the daemon's `client_connected` audit events (client label, the harness's self-reported
`clientInfo`, and the elicitation modes in its declared capabilities). No message content involved.

| Harness | clientInfo | Elicitation declared | Notes |
|---|---|---|---|
| Claude Code | `claude-code` 2.1.318 | `form`, `url` | Connected via `switchboard mcp --client claude-code` (user scope). |
| Claude Desktop | not yet recorded | — | Needs the config block `switchboard install` prints added to `claude_desktop_config.json`. |
| ChatGPT Dot | M4 | — | Needs the OpenAI tunnel. |
| Grok Bot | M4 | — | Needs the authenticated HTTPS route. |

What this does and doesn't establish:
- Declared elicitation means Claude Code can show the user a server-initiated form. It does **not** prove
  the response comes from the human rather than the model, or that "always allow" can't auto-answer it.
  M3 must test that before treating an elicitation answer as the exact-payload approval §6 requires;
  until then `confirm` uses the local approval page.
- `clientInfo` is self-reported and the socket is open to every process running as the user, so neither
  the label nor `clientInfo` authenticates a local client (see DECISIONS.md, "Local client identity").

## Install findings (2026-11-06, Sri's Mac, macOS 26.6)

- Full Disk Access applies only to processes started after the grant: restart the daemon after granting.
- Overwriting the installed binary in place (same inode) makes macOS deny Full Disk Access to the relaunched
  daemon, even with an identical designated requirement. Install now copies to a temp file and renames.
- With the "Switchboard Dev" identity the designated requirement is
  `identifier "vc.aihouse.switchboard" and certificate leaf = H"…"`, and the Full Disk Access entry stores
  exactly that requirement. Even so, on macOS 26.6 (2026-11-06) FDA follows the **exact build**, not the
  certificate: the original build (ecc05a2) still reads everything, while any rebuild (including ecc05a2
  plus a one-line comment) gets EACCES/EPERM, and neither toggling the switch nor removing and re-adding
  the binary restored it (entry updated, `auth_value` 2, same csreq). Cause not found: tccd's log isn't
  readable from the session, and resetting TCC is a security setting only Sri may change. Next steps to
  try: `tccutil reset SystemPolicyAllFiles vc.aihouse.switchboard` then re-grant; a reboot; or a
  Developer ID–signed build (M5), which is the supported path.
- WhatsApp's group container is covered by macOS's separate "data from other apps" permission, which is why
  WhatsApp could be read before Full Disk Access was granted while iMessage and Contacts couldn't.

## M3: sending spikes (pending live tests)

| Spike | Question | Result |
|---|---|---|
| iMessage groups | Does `send … to chat id "<guid>"` reliably reach an existing group on macOS 26? | Not run yet. `imessage.group_send` stays off. |
| WhatsApp `text` | Does the macOS desktop app honor `text` in `whatsapp://send?phone=…&text=…`? | Yes (2026-11-09, WhatsApp 26.43.77): the watcher found the exact approved text sent in a new 1:1. |
| Elicitation as approval | Can the model or "always allow" answer Claude Code's elicitation form? | Not tested; accepted as a known gap (DECISIONS.md). |

Live acceptance runs (counts and statuses only):
- 2026-11-06, LinkedIn, new 1:1 to the test colleague: `awaiting_approval` → `expired` after 10 minutes with no
  approval; nothing sent. Confirms the expiry path on the real install. A send still needs re-running.
- 2026-11-07, LinkedIn, same send: the approval page answered "Not found" on Send. Cause: with
  `Referrer-Policy: no-referrer` Chrome posts the form with `Origin: null`, which the origin check
  rejects. Fixed (policy is now `same-origin`; e2e asserts it). Nothing sent.
- 2026-11-07, LinkedIn, re-run: approved on the page → `stale` from allman's pre-send check; nothing sent.
  Cause: LinkedIn already had a 1:1 conversation with the colleague that allman never synced (older than
  its inbox sync window), so allman had no local history and counted her recent messages as unread.
  `allman sync <conversation>` only works for conversations already in the store. Fix: before asking for
  approval, a new-1:1 LinkedIn send runs `allman send --dry-run` and refuses with `not_synced` (or
  `existing_thread` when the index has it) if the conversation exists. Remedy: a wider `allman sync --from`.
- 2026-11-07/09, two `allman sync --from 2y` runs (~22 min each, 570 conversations seen) both exited 1
  at the git flush: "insufficient permission for adding an object". All 256 fan-out folders in
  `~/.allman/.git/objects` were mode `drw-------` (created 2026-11-06 15:00–00:00, cause unknown; not this
  repo's code), so no allman commit has persisted since. `switchboard doctor` now flags it and prints the
  `chmod 755` fix. Changing the store's permissions is Sri's step.
  Real cause (2026-11-09): `Daemon.listen()` set a process-wide `umask 0177` until the socket callback, and
  `start()` spawned `allman listen` in between, so git inside allman made 0600 folders. Fixed (chmod the
  socket instead; e2e asserts the umask). A third 2-year sync then completed: 570 conversations, no errors.
- 2026-11-09: the colleague's conversation dates from Sept 2011 (one message), outside any 2-year sync, so
  allman counted it as unread. `allman sync --from 2011-09-01 --to 2011-09-10`: 54 s, 1 conversation,
  1 message. The thread then appeared in the index.
- 2026-11-09, LinkedIn, existing thread: `awaiting_approval` → approved on the page → `dispatching` →
  `sent` (messageUrn present, "accepted by LinkedIn"). **LinkedIn live send verified.**
- 2026-11-09: Full Disk Access works again for the current build (cause of the earlier denial still unknown).
  WhatsApp desktop had been unlinked (ChatStorage.sqlite gone since 2026-11-06 22:11); Sri relinked it.
- 2026-11-09, iMessage, existing 1:1: approved on the page → `sent` (new is_from_me row in chat.db with the
  exact text; delivery not confirmed). **iMessage live send verified.**
- 2026-11-09, WhatsApp, new 1:1 by phone: approved on the page → `awaiting_user_send` → Sri pressed Enter →
  `sent` ("sent by you in WhatsApp", exact text matched). **WhatsApp live handoff verified.**
