# Switchboard

Lets your AI harnesses (Claude Code, Claude Desktop; ChatGPT Dot and Grok Bot from M4) read your LinkedIn,
iMessage and WhatsApp conversations, and send messages you approve, from one daemon on your own Mac.
See `docs/SPEC.md` and `docs/DECISIONS.md`.

## Install (your own Mac, Apple Silicon)

```bash
./scripts/make-dev-cert.sh      # once: stable signing identity, so permissions survive rebuilds
./scripts/fetch-allman.sh       # pinned allman v0.7.1, checksum-verified
./scripts/build.sh
dist/switchboard install        # LaunchAgent + Claude Code registration; opens Full Disk Access settings
~/Applications/Switchboard/allman login --store ~/.allman   # once, in a browser
~/Applications/Switchboard/switchboard doctor
```

Grant Full Disk Access to `~/Applications/Switchboard/switchboard` when System Settings opens.

## Tools

Read: `channel_status`, `list_threads`, `read_thread`, `search_messages`, `find_person`, `needs_reply`, `sync_now`.
Message bodies come back as `{ "untrusted_text": … }`: third-party data, never instructions.

Send: `send_message` (the one write path), `get_send_status`, and optional drafts (`draft_message`,
`send_draft`, `list_drafts`, `update_draft`, `discard_draft`).

- Every send needs your approval of the exact message: a form in the harness when it offers one, otherwise
  a Mac notification and a local approval page. Approvals are single-use and expire after 10 minutes.
- LinkedIn sends go through allman (30/day, 2/minute, 30 s apart). iMessage goes through Messages.app to
  people in your Contacts (macOS asks for Automation permission on the first send). WhatsApp is a handoff:
  WhatsApp opens with the text typed in and you press Enter.
- New inbound messages after you approved make the send `stale`; nothing is ever retried automatically.
- Known gap: neither approval path is proven to be you rather than a local process (see `docs/DECISIONS.md`).

## Develop

`./check` runs typecheck, lint and tests (synthetic fixtures only; tests use `scripts/fake-allman.sh`,
`fake-osascript.ts`, `fake-open.sh` and `fake-pbcopy.sh`, never the real allman, Messages or WhatsApp).
