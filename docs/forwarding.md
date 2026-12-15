# Switchboard forward protocol v1

Switchboard can forward new person-to-person messages to a server the owner chooses: their own, or a service they
trust. This page is the contract, so any server can implement it. It's off by default. The owner turns it on in
Switchboard → Forwarding, enters the endpoint URL and token, picks channels, and confirms what will be sent.

## Request

```
POST <endpoint URL, exactly as the owner entered it>
Authorization: Bearer <token>
Content-Type: application/json

{ "seq": 17, "messages": [ … ] }
```

- **URL**: https only (http is allowed for `localhost` / `127.0.0.1` / `[::1]`, for testing). Switchboard adds no
  path or query of its own. Redirects aren't followed.
- **Token**: opaque to Switchboard (1 to 4096 printable characters, no spaces). The server issues it. Switchboard
  keeps it in the Mac's login Keychain and sends it only in this header.
- **`seq`**: an integer, at least 1, that increases from batch to batch. Gaps are allowed. Switchboard sends one
  batch at a time and waits for that batch's answer before sending the next. A batch is resent **with the same seq**
  until it's acknowledged.
- **`messages`**: 0 to 200 entries. The whole body stays under 4 MB.

Each message:

| Field | Type | Meaning |
|---|---|---|
| `id` | string, 1–200 | Switchboard's message id (`im:…`, `wa:…`, `li:…`). Stable. |
| `thread_id` | string, 1–200 | Switchboard's thread id. Stable. |
| `channel` | `"imessage"` \| `"whatsapp"` \| `"linkedin"` | |
| `direction` | `"in"` \| `"out"` | `out` = sent by the owner. |
| `at` | ISO-8601 with offset | When it was sent. |
| `from` | string, 1–200 | Sender's display name; the owner's own name when outgoing. |
| `from_handle` | string ≤ 200, optional | Phone, email or profile handle of an incoming message's sender. |
| `to` | string[] ≤ 50, optional | Display names of the other participants (incoming: the owner first). |
| `text` | string, 1–20000 | The message text (clipped to 20000 characters). |

A link back to a message can be built as `switchboard://<channel>/<thread_id>/<id>`.

## Responses

| Status | Body | Switchboard does |
|---|---|---|
| 200 | `{ "ack": <int>, "processed"?: <int>, "items"?: <int> }` | `ack` is the highest seq the server has stored. Batches up to `ack` are done. |
| 409 | `{ "error": "paused", "ack"?: <int> }` | The owner paused forwarding on the server. The batch is kept and retried after 1, 2, 4, then every 6 hours. |
| 409 | `{ "error": <anything else> }` | Retried with backoff (1 minute, doubling, at most an hour). |
| 401 / 403 | | The token is unknown or revoked. Switchboard stops and shows "Reconnect needed" until the owner saves a new token. |
| 400 | | The batch is malformed. It isn't retried unchanged: it's split until the refused message is alone, which is then dropped and counted. Only the shape is logged. |
| 413 | | Too large: split the same way. |
| 5xx, network error | | Retried with backoff. |

**The server's duty:** a seq at or below the last one it stored must be answered `200 { ack }` and **write
nothing**. That makes every resend safe (after a timeout, crash or sleep), and it's how "Check connection" works:
Switchboard sends `{ "seq": <last ack>, "messages": [] }`. Before anything has been acknowledged, it reserves the
next seq for that empty batch instead, and never reuses it.

If the server's `ack` is higher than any seq this Mac has used (its state was reset), Switchboard renumbers what it
has queued above that ack and sends it again.

## What gets forwarded

- Only the channels the owner turned on in Forwarding, and only text messages with a body.
- Only chats with people: 1:1 chats and groups. Left out:
  - short-code and alphanumeric senders on Messages and WhatsApp,
  - no-reply addresses (`noreply@`, `notifications@`, …),
  - Messages and WhatsApp 1:1 chats with numbers not in Contacts that the owner has never answered. Once the owner
    replies, the chat qualifies.
- The first push reaches back `backfill_days` (default 14). After that, Switchboard sends anything indexed since the
  last push, including a message that was indexed late, up to 14 days after it was sent.
- Pushes run every 15 minutes, after a manual sync, on **Send Now**, and when forwarding is turned on.

## Privacy

Whoever runs the server can read what it receives. Switchboard says so, and lists the channels and host, before the
owner turns forwarding on or adds a channel. Message text sits in Switchboard's `forward.db` only until its batch is
acknowledged. Logs hold seqs, counts and sizes, never text or the token.
