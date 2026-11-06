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
  `identifier "vc.aihouse.switchboard" and certificate leaf = H"…"`. Even so, on 2026-11-06 the M3 rebuild
  (same requirement, new binary contents) lost Full Disk Access and needed a re-grant (remove and re-add
  the binary in System Settings). Treat every rebuild as needing a re-grant until a Developer ID build (M5)
  shows otherwise.
- WhatsApp's group container is covered by macOS's separate "data from other apps" permission, which is why
  WhatsApp could be read before Full Disk Access was granted while iMessage and Contacts couldn't.

## M3: sending spikes (pending live tests)

| Spike | Question | Result |
|---|---|---|
| iMessage groups | Does `send … to chat id "<guid>"` reliably reach an existing group on macOS 26? | Not run yet. `imessage.group_send` stays off. |
| WhatsApp `text` | Does the macOS desktop app honor `text` in `whatsapp://send?phone=…&text=…`? | Not run yet. |
| Elicitation as approval | Can the model or "always allow" answer Claude Code's elicitation form? | Not tested; accepted as a known gap (DECISIONS.md). |
