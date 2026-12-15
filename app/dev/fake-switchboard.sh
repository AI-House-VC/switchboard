#!/bin/bash
# Development stub for the switchboard helper (SWITCHBOARD_BIN). Synthetic only; never touches real data.
# Writes modes into $SWITCHBOARD_HOME/app/config.json like the real set-channel does.
set -euo pipefail
cfg="$SWITCHBOARD_HOME/app/config.json"
case "${1:-}" in
  app-setup)
    echo "{\"config_created\":false,\"old_agent_removed\":false,\"claude_code\":\"${FAKE_CLAUDE:-registered}\"}" ;;
  set-channel)
    /usr/bin/python3 -I - "$cfg" "$2" "$3" <<'PY'
import json, sys
path, ch, mode = sys.argv[1:]
c = json.load(open(path))
c.setdefault("channels", {})[ch] = mode
json.dump(c, open(path, "w"), indent=2)
print(json.dumps(c["channels"]))
PY
    ;;
  daemon)
    # The app runs this as its child. FAKE_DAEMON=exit simulates a service that keeps failing.
    [ "${FAKE_DAEMON:-}" = exit ] && exit 1
    exec /bin/sleep 86400 ;;
  forward)
    # Settings in config.json's "forward" section; a saved token is a flag file (the stub never keeps a token).
    sub="${2:-show}"; shift 2 || true
    [ "$sub" = set ] && [[ " $* " == *" --token-stdin "* ]] && { cat >/dev/null; touch "$SWITCHBOARD_HOME/app/fake-token"; }
    case "$sub" in
      check) echo '{"ok":true,"result":"ok","message":"Connected. The server accepted the token."}'; exit 0 ;;
      run) echo '{"ok":true,"result":"ok","message":"0 message(s) sent."}'; exit 0 ;;
      clear) rm -f "$SWITCHBOARD_HOME/app/fake-token" ;;
    esac
    /usr/bin/python3 -I - "$cfg" "$sub" "$SWITCHBOARD_HOME/app/fake-token" "$@" <<'PY'
import json, os, sys
path, sub, tokenflag, *args = sys.argv[1:]
c = json.load(open(path))
f = {"enabled": False, "url": None, "channels": {"imessage": False, "whatsapp": False, "linkedin": False},
     "owner_name": None, "backfill_days": 14, **c.get("forward", {})}
def opt(n):
    return args[args.index(n) + 1] if n in args else None
if sub == "set":
    if opt("--url") is not None: f["url"] = opt("--url") or None
    if opt("--channels") is not None:
        picked = [] if opt("--channels") == "none" else opt("--channels").split(",")
        f["channels"] = {k: k in picked for k in ("imessage", "whatsapp", "linkedin")}
elif sub == "on": f["enabled"] = True
elif sub == "off": f["enabled"] = False
elif sub == "clear": f.update(enabled=False, url=None, channels={k: False for k in f["channels"]})
c["forward"] = f
json.dump(c, open(path, "w"), indent=2)
print(json.dumps({"forward": f, "token_saved": os.path.exists(tokenflag)}))
PY
    ;;
  doctor)
    cat <<'TXT'
Switchboard doctor (synthetic)
  ok    background service   pid 4242, approval page on 127.0.0.1:48123
  ok    imessage             312 threads, last ingest 2 min ago
  warn  whatsapp             off
  fail  linkedin             not signed in: run allman login
TXT
    ;;
  *) echo "unknown" >&2; exit 2 ;;
esac
