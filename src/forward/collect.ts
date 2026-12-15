/**
 * Which indexed messages are forwarded, and in what shape (docs/forwarding.md). Only real person-to-person chats:
 *   - phone-channel 1:1s with short-code or alphanumeric senders are dropped (the needs_reply automated rule),
 *   - so are no-reply addresses (noreply@, notifications@, ...) on any channel,
 *   - and phone-channel 1:1s from senders not in Contacts whom the owner has never answered (mostly bulk texts;
 *     once the owner replies, the thread qualifies and its messages inside the window are picked up).
 * Groups are kept (WhatsApp groups above group_max are never indexed at all). Only text messages with a body.
 */
import type { Database } from "bun:sqlite";
import type { Channel } from "../index/db.ts";
import { isAutomatedHandle } from "../index/queries.ts";
import type { WireMessage } from "./store.ts";

export const MAX_BATCH_MESSAGES = 200;
/** The protocol caps a request body below 4 MB; stay well under. */
export const MAX_BATCH_BYTES = 3_500_000;
export const MAX_TEXT = 20_000;
const MAX_ID = 200;
const MAX_TO = 50;
const MAX_NAME = 200;

const NO_REPLY = /^(no-?reply|do-?not-?reply|donotreply|notifications?|mailer-daemon|bounces?)([+._-].*)?@/i;

export function isNoReplyHandle(h: string | null | undefined): boolean {
  return Boolean(h && NO_REPLY.test(h));
}

const PHONE_CHANNELS = new Set<Channel>(["imessage", "whatsapp"]);

interface ThreadInfo {
  id: string;
  channel: Channel;
  is_group: number;
  participants_json: string;
  last_outbound_at: number | null;
}

interface Row {
  id: string;
  thread_id: string;
  channel: Channel;
  ts: number;
  from_handle: string | null;
  from_name: string | null;
  is_from_me: number;
  body: string;
}

type Participant = { handle: string | null; name: string | null };

/** Whether a thread counts as a person-to-person chat. */
export function threadQualifies(db: Database, t: ThreadInfo): boolean {
  const parts = JSON.parse(t.participants_json) as Participant[];
  if (t.is_group) return true;
  const h = parts[0]?.handle ?? null;
  if (isNoReplyHandle(h)) return false;
  if (!PHONE_CHANNELS.has(t.channel)) return true;
  if (isAutomatedHandle(h)) return false;
  const inContacts = h
    ? Boolean(
        db.query("select 1 from handles where channel = ? and handle = ? and person_id is not null").get(t.channel, h),
      )
    : false;
  return inContacts || t.last_outbound_at !== null;
}

function clip(s: string, n: number): string {
  if (s.length <= n) return s;
  const cut = s.slice(0, n);
  // Don't leave half a surrogate pair at the end.
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

function bytes(m: WireMessage): number {
  return Buffer.byteLength(JSON.stringify(m), "utf8") + 1;
}

/**
 * The next messages to queue, oldest first: at or after `since`, not in `skip`, from qualifying threads,
 * at most MAX_BATCH_MESSAGES and MAX_BATCH_BYTES.
 */
export function collectBatch(
  db: Database,
  o: {
    since: number;
    skip: Set<string>;
    ownerName: string;
    /** Only these channels (the owner's choice). */
    channels: Channel[];
    maxMessages?: number;
    maxBytes?: number;
  },
): Array<WireMessage & { ts: number }> {
  const maxMessages = o.maxMessages ?? MAX_BATCH_MESSAGES;
  const maxBytes = o.maxBytes ?? MAX_BATCH_BYTES;
  const threads = new Map<string, { ok: boolean; parts: Participant[] }>();
  const name = (channel: string, handle: string | null): string | null => {
    if (!handle) return null;
    const r = db.query("select display_name from handles where channel = ? and handle = ?").get(channel, handle) as {
      display_name: string | null;
    } | null;
    return r?.display_name ?? null;
  };
  const threadFor = (id: string) => {
    let t = threads.get(id);
    if (!t) {
      const row = db
        .query("select id, channel, is_group, participants_json, last_outbound_at from threads where id = ?")
        .get(id) as ThreadInfo | null;
      t = row
        ? { ok: threadQualifies(db, row), parts: JSON.parse(row.participants_json) as Participant[] }
        : { ok: false, parts: [] };
      threads.set(id, t);
    }
    return t;
  };

  const out: Array<WireMessage & { ts: number }> = [];
  let size = 20; // {"seq":…,"messages":[]}
  // A fresh statement each call (not db.query's cache): the loop stops early, and a cached statement left
  // mid-iteration would break the next call.
  const stmt = db.prepare(
    `select id, thread_id, channel, ts, from_handle, from_name, is_from_me, body from messages
     where ts >= ? and kind = 'text' and channel in (select value from json_each(?)) order by ts, id`,
  );
  try {
    collectRows(stmt.iterate(o.since, JSON.stringify(o.channels)) as IterableIterator<Row>);
  } finally {
    stmt.finalize();
  }
  return out;

  function collectRows(rows: IterableIterator<Row>): void {
    for (const r of rows) {
      if (o.skip.has(r.id)) continue;
      const text = clip(r.body.trim(), MAX_TEXT);
      if (!text || r.id.length > MAX_ID || r.thread_id.length > MAX_ID) continue;
      const t = threadFor(r.thread_id);
      if (!t.ok) continue;
      // Inside groups too: an automated or no-reply sender's message is never a person's.
      const automated = PHONE_CHANNELS.has(r.channel) && Boolean(r.from_handle) && isAutomatedHandle(r.from_handle);
      if (!r.is_from_me && (isNoReplyHandle(r.from_handle) || automated)) continue;
      const label = (p: Participant) => clip(p.name ?? name(r.channel, p.handle) ?? p.handle ?? "", MAX_NAME);
      let msg: WireMessage;
      if (r.is_from_me) {
        const to = t.parts.map(label).filter(Boolean).slice(0, MAX_TO);
        msg = {
          id: r.id,
          thread_id: r.thread_id,
          channel: r.channel,
          direction: "out",
          at: new Date(r.ts).toISOString(),
          from: o.ownerName,
          text,
        };
        if (to.length) msg.to = to;
      } else {
        const from = clip(r.from_name ?? name(r.channel, r.from_handle) ?? r.from_handle ?? "Unknown", MAX_NAME);
        const others = t.parts
          .filter((p) => p.handle !== r.from_handle)
          .map(label)
          .filter(Boolean);
        msg = {
          id: r.id,
          thread_id: r.thread_id,
          channel: r.channel,
          direction: "in",
          at: new Date(r.ts).toISOString(),
          from,
          to: [o.ownerName, ...others].slice(0, MAX_TO),
          text,
        };
        if (r.from_handle) msg.from_handle = clip(r.from_handle, MAX_NAME);
      }
      const b = bytes(msg);
      if (out.length && size + b > maxBytes) break;
      out.push({ ...msg, ts: r.ts });
      size += b;
      if (out.length >= maxMessages) break;
    }
  }
}
