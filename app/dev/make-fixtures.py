"""Synthetic fixture homes for UI review: dev/out/<scenario>/app/{status.json,config.json}. No real data."""
import json, os, sys
from datetime import datetime, timedelta, timezone

out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "out")
now = datetime.now(timezone.utc)
iso = lambda mins: (now - timedelta(minutes=mins)).isoformat().replace("+00:00", "Z")
OFF = "Switched off in Switchboard settings."

def ch(name, enabled=True, auth="local", at=None, msgs=0, problems=(), mode="off"):
    return {"channel": name, "enabled": enabled, "connected": at is not None and not problems, "auth": auth,
            "last_ingest_at": iso(at) if at is not None else None,
            "last_ingest": {"messages": msgs, "threads": min(msgs, 3)} if at is not None else None,
            "problems": list(problems), "mode": mode}

scenarios = {
    "first-run": ({"linkedin": "off", "imessage": "off", "whatsapp": "off"}, 1, [
        ch("linkedin", enabled=False, auth="no account", problems=[OFF]),
        ch("imessage", problems=[OFF]), ch("whatsapp", problems=[OFF]),
        {**ch("contacts", problems=[OFF])}]),
    "configured": ({"linkedin": "read_write", "imessage": "read", "whatsapp": "read_write"}, 1, [
        ch("linkedin", auth="authenticated", at=2, msgs=4, mode="read_write"),
        ch("imessage", at=1, msgs=0, mode="read"),
        ch("whatsapp", at=7, msgs=12, mode="read_write"),
        ch("contacts", at=30)]),
    "error": ({"linkedin": "read_write", "imessage": "read", "whatsapp": "read"}, 1, [
        ch("linkedin", auth="expired", at=600, problems=["LinkedIn session expired: run `allman login`."], mode="read_write"),
        ch("imessage", at=None, problems=["Can't read chat.db (EPERM): check Full Disk Access for the switchboard binary, then restart the daemon (`switchboard doctor`)."], mode="read"),
        ch("whatsapp", enabled=False, problems=["WhatsApp desktop not installed or not linked on this Mac"], mode="read"),
        ch("contacts", at=30)]),
    "missing": ({"linkedin": "off", "imessage": "read", "whatsapp": "read"}, 1, [
        ch("linkedin", enabled=False, auth="no account", problems=[OFF]),
        ch("imessage", at=3, msgs=2, mode="read"),
        ch("whatsapp", enabled=False, problems=["WhatsApp desktop not installed or not linked on this Mac"], mode="read"),
        ch("contacts", at=30)]),
    "stopped": ({"linkedin": "off", "imessage": "read", "whatsapp": "off"}, 999999, [
        ch("linkedin", enabled=False, auth="no account", problems=[OFF]),
        ch("imessage", at=300, mode="read"), ch("whatsapp", problems=[OFF]), ch("contacts", at=300)]),
}
# Forwarding per scenario: settings for config.json, the service's status, whether a token is "saved".
def fw_status(state, ack=0, sent=None, queued=0):
    return {"enabled": state != "off", "state": state, "host": "forward.example.com", "channels": ["imessage", "whatsapp"],
            "last_push_at": iso(sent) if sent is not None else None, "last_success_at": iso(sent) if sent is not None else None,
            "last_ack": ack, "last_seq": ack, "queued_batches": 1 if queued else 0, "queued_messages": queued,
            "dropped_messages": 0, "next_attempt_at": None, "last_result": "ok" if sent is not None else None,
            "last_check": {"at": iso(40), "result": "ok", "message": "Connected. The server accepted the token."},
            "problems": []}
FW_CFG = {"enabled": True, "url": "https://forward.example.com/hooks/messages",
          "channels": {"imessage": True, "whatsapp": True, "linkedin": False}, "owner_name": "Owner Example", "backfill_days": 14}
forwarding = {
    "configured": (FW_CFG, fw_status("ok", ack=42, sent=6), True),
    "error": (FW_CFG, {**fw_status("reconnect", ack=7, sent=900, queued=18),
                       "problems": ["The server refused the token: enter a new one in Switchboard → Forwarding to reconnect."]}, True),
}

for name, (modes, pid, channels) in scenarios.items():
    d = os.path.join(out, name, "app"); os.makedirs(d, exist_ok=True)
    fw_cfg, fw, token = forwarding.get(name, (None, None, False))
    cfg = {"backfill_days": 30, "channels": modes, **({"forward": fw_cfg} if fw_cfg else {})}
    json.dump(cfg, open(os.path.join(d, "config.json"), "w"), indent=2)
    json.dump({"pid": pid, "at": iso(0), "approval_port": 48123, "channels": channels, "forward": fw},
              open(os.path.join(d, "status.json"), "w"), indent=2)
    flag = os.path.join(d, "fake-token")
    if token: open(flag, "w").close()
    elif os.path.exists(flag): os.remove(flag)
print("fixtures in", out)
