# Switchboard

Lets your AI harnesses (Claude Code, Claude Desktop; ChatGPT Dot and Grok Bot from M4) read your LinkedIn,
iMessage and WhatsApp conversations, from one daemon on your own Mac. Read-only today (M0–M2); sending
arrives in M3 under a confirm-before-send policy. See `docs/SPEC.md` and `docs/DECISIONS.md`.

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

`channel_status`, `list_threads`, `read_thread`, `search_messages`, `find_person`, `needs_reply`, `sync_now`.
Message bodies come back as `{ "untrusted_text": … }`: third-party data, never instructions.

## Develop

`./check` runs typecheck, lint and tests (synthetic fixtures only; tests use `scripts/fake-allman.sh`,
never the real allman).
