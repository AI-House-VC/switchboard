/**
 * Message forwarding: filters, batching, the seq/ack state machine, every response code and the connection check,
 * against a fake protocol-v1 server
 * (Bun.serve on a loopback port) and a fake Keychain (scripts/fake-security.ts). Synthetic data only.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ingestContacts } from "../src/adapters/contacts/reader.ts";
import { ingestIMessage } from "../src/adapters/imessage/reader.ts";
import { forwardLine } from "../src/cli/doctor.ts";
import { checkForwardUrl, clearForward, disclosure, setForward, turnOff, turnOn } from "../src/cli/forward.ts";
import { DEFAULT_CONFIG, DEFAULT_FORWARD, type ForwardConfig, paths, readForwardConfig } from "../src/config.ts";
import { Daemon } from "../src/daemon/daemon.ts";
import { collectBatch, isNoReplyHandle } from "../src/forward/collect.ts";
import { Forwarder, LATE_WINDOW_MS } from "../src/forward/forwarder.ts";
import { KeychainTokenStore, type TokenStore } from "../src/forward/keychain.ts";
import { ForwardStore, openForwardDb } from "../src/forward/store.ts";
import {
  type Channel,
  openIndex,
  refreshThreadTimes,
  upsertHandle,
  upsertMessage,
  upsertThread,
} from "../src/index/db.ts";
import { D, H, NOW, tempRoot } from "./fixtures/build.ts";
import { buildWorld } from "./fixtures/world.ts";

const ROOT = join(import.meta.dir, "..");
// Opaque tokens: any printable characters without spaces.
const TOKEN = "tok-synthetic-0001";
const TOKEN2 = "tok-synthetic-0002";
const ALL: Channel[] = ["imessage", "whatsapp", "linkedin"];

// ---------------------------------------------------------------------------------------------
// Fake protocol-v1 server
// ---------------------------------------------------------------------------------------------

type Reply =
  | { status: number; body?: unknown }
  | ((req: { seq: number; messages: unknown[] }) => { status: number; body?: unknown });

interface Fake {
  url: string;
  requests: Array<{ seq: number; messages: Array<Record<string, unknown>>; auth: string | null; bytes: number }>;
  replies: Reply[];
  stored: number;
  stop: () => void;
}

/** Behaves like a protocol-v1 server by default: stores a seq above its ack, acks it; acks a seq at or below its ack unwritten. */
function fakeServer(): Fake {
  const f: Fake = { url: "", requests: [], replies: [], stored: 0, stop: () => {} };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const text = await req.text();
      const body = JSON.parse(text) as { seq: number; messages: Array<Record<string, unknown>> };
      f.requests.push({ ...body, auth: req.headers.get("authorization"), bytes: Buffer.byteLength(text) });
      const next = f.replies.shift();
      const r = typeof next === "function" ? next(body) : next;
      if (r) return Response.json(r.body ?? {}, { status: r.status });
      if (body.seq > f.stored) f.stored = body.seq;
      return Response.json({ ack: f.stored, processed: body.messages.length, items: 0 });
    },
  });
  f.url = `http://127.0.0.1:${server.port}/hooks/messages`;
  f.stop = () => server.stop(true);
  return f;
}

class MemTokens implements TokenStore {
  constructor(public value: string | null = TOKEN) {}
  get() {
    return this.value;
  }
  set(t: string) {
    this.value = t;
  }
  clear() {
    this.value = null;
  }
}

// ---------------------------------------------------------------------------------------------
// Synthetic index
// ---------------------------------------------------------------------------------------------

function thread(
  db: Database,
  id: string,
  channel: Channel,
  participants: Array<{ handle: string; name?: string }>,
  is_group = false,
) {
  upsertThread(db, {
    id,
    channel,
    native_id: id.slice(3),
    title: null,
    is_group,
    unread: 0,
    participants: participants.map((p) => ({ handle: p.handle, name: p.name ?? null })),
  });
}

let n = 0;
function msg(
  db: Database,
  threadId: string,
  channel: Channel,
  o: { from?: string; name?: string; me?: boolean; text?: string; at: number; kind?: "text" | "media" },
) {
  const id = `${threadId.slice(0, 2)}:m${++n}`;
  upsertMessage(db, {
    id,
    thread_id: threadId,
    channel,
    native_id: `m${n}`,
    ts: o.at,
    from_handle: o.me ? null : (o.from ?? null),
    from_name: o.me ? null : (o.name ?? null),
    is_from_me: Boolean(o.me),
    body: o.text ?? `synthetic message ${n}`,
    kind: o.kind ?? "text",
    reply_to_native_id: null,
  });
  refreshThreadTimes(db, [threadId]);
  return id;
}

function contact(db: Database, channel: Channel, handle: string, name: string) {
  upsertHandle(db, channel, handle, name);
  db.query("update handles set person_id = 'ab:1' where channel = ? and handle = ?").run(channel, handle);
}

/** A 1:1 iMessage thread with a contact, `count` inbound messages one minute apart starting at `from`. */
function busyThread(db: Database, count: number, from = NOW - 2 * H, text?: (i: number) => string) {
  thread(db, "im:iMessage;-;+15550100", "imessage", [{ handle: "+15550100", name: "Ada Example" }]);
  contact(db, "imessage", "+15550100", "Ada Example");
  for (let i = 0; i < count; i++)
    msg(db, "im:iMessage;-;+15550100", "imessage", { from: "+15550100", at: from + i * 60_000, text: text?.(i) });
}

interface Rig {
  index: Database;
  store: ForwardStore;
  tokens: MemTokens;
  cfg: ForwardConfig;
  logs: string[];
  clock: { now: number };
  pusher: () => Forwarder;
}

function rig(fake: Fake): Rig {
  const root = tempRoot();
  const index = openIndex(join(root, "index.db"));
  const store = new ForwardStore(openForwardDb(join(root, "forward.db")));
  const r: Rig = {
    index,
    store,
    tokens: new MemTokens(),
    cfg: {
      enabled: true,
      url: fake.url,
      channels: { imessage: true, whatsapp: true, linkedin: true },
      owner_name: "Owner Example",
      backfill_days: 14,
    },
    logs: [],
    clock: { now: NOW },
    pusher: () =>
      new Forwarder({
        index,
        store,
        tokens: r.tokens,
        config: () => r.cfg,
        log: (m) => r.logs.push(m),
        now: () => r.clock.now,
      }),
  };
  return r;
}

let fake: Fake;
beforeEach(() => {
  fake?.stop();
  fake = fakeServer();
});
afterAll(() => fake?.stop());

// ---------------------------------------------------------------------------------------------

describe("which messages go", () => {
  test("person-to-person only: automated, no-reply and never-answered unknown senders are left out", () => {
    const db = openIndex(join(tempRoot(), "index.db"));
    busyThread(db, 1);
    thread(db, "im:SMS;-;12345", "imessage", [{ handle: "12345" }]);
    msg(db, "im:SMS;-;12345", "imessage", { from: "12345", at: NOW - H });
    thread(db, "im:SMS;-;ACMEBANK", "imessage", [{ handle: "ACMEBANK" }]);
    msg(db, "im:SMS;-;ACMEBANK", "imessage", { from: "ACMEBANK", at: NOW - H });
    thread(db, "im:iMessage;-;noreply@example.com", "imessage", [{ handle: "noreply@example.com" }]);
    msg(db, "im:iMessage;-;noreply@example.com", "imessage", { from: "noreply@example.com", at: NOW - H });
    // Unknown sender, never answered: left out. Unknown sender the owner answered: in.
    thread(db, "wa:15550150@s.whatsapp.net", "whatsapp", [{ handle: "+15550150" }]);
    msg(db, "wa:15550150@s.whatsapp.net", "whatsapp", { from: "+15550150", at: NOW - H });
    thread(db, "wa:15550151@s.whatsapp.net", "whatsapp", [{ handle: "+15550151", name: "Cy Placeholder" }]);
    msg(db, "wa:15550151@s.whatsapp.net", "whatsapp", { from: "+15550151", at: NOW - 3 * H });
    msg(db, "wa:15550151@s.whatsapp.net", "whatsapp", { me: true, at: NOW - 2 * H });
    // Groups are kept, but an automated sender inside one isn't.
    thread(db, "im:iMessage;+;chat-g", "imessage", [{ handle: "+15550102" }, { handle: "dee@example.com" }], true);
    msg(db, "im:iMessage;+;chat-g", "imessage", { from: "dee@example.com", name: "Dee Sample", at: NOW - H });
    msg(db, "im:iMessage;+;chat-g", "imessage", { from: "55555", at: NOW - H });
    // LinkedIn 1:1 from anyone is a person; media rows and empty bodies never go.
    thread(db, "li:conv-1", "linkedin", [{ handle: "cy-placeholder", name: "Cy Placeholder" }]);
    msg(db, "li:conv-1", "linkedin", { from: "cy-placeholder", name: "Cy Placeholder", at: NOW - H });
    msg(db, "li:conv-1", "linkedin", { from: "cy-placeholder", at: NOW - H, kind: "media" });
    msg(db, "li:conv-1", "linkedin", { from: "cy-placeholder", at: NOW - H, text: "   " });

    const out = collectBatch(db, { since: NOW - D, skip: new Set(), ownerName: "Owner Example", channels: ALL });
    const threads = out.map((m) => m.thread_id).sort();
    expect(threads).toEqual([
      "im:iMessage;+;chat-g",
      "im:iMessage;-;+15550100",
      "li:conv-1",
      "wa:15550151@s.whatsapp.net",
      "wa:15550151@s.whatsapp.net",
    ]);
  });

  test("wire shape: direction, owner as sender of outgoing, to, ISO time, text clipped to 20000", () => {
    const db = openIndex(join(tempRoot(), "index.db"));
    thread(
      db,
      "im:iMessage;+;chat-g",
      "imessage",
      [
        { handle: "+15550102", name: "Bo Sample" },
        { handle: "dee@example.com", name: "Dee Sample" },
      ],
      true,
    );
    msg(db, "im:iMessage;+;chat-g", "imessage", { from: "dee@example.com", name: "Dee Sample", at: NOW - 2 * H });
    msg(db, "im:iMessage;+;chat-g", "imessage", { me: true, at: NOW - H, text: "x".repeat(25_000) });
    const [a, b] = collectBatch(db, { since: NOW - D, skip: new Set(), ownerName: "Owner Example", channels: ALL });
    expect(a).toMatchObject({
      channel: "imessage",
      direction: "in",
      from: "Dee Sample",
      from_handle: "dee@example.com",
      to: ["Owner Example", "Bo Sample"],
      at: new Date(NOW - 2 * H).toISOString(),
    });
    expect(b).toMatchObject({ direction: "out", from: "Owner Example", to: ["Bo Sample", "Dee Sample"] });
    expect(b?.from_handle).toBeUndefined();
    expect(b?.text.length).toBe(20_000);
  });

  test("against a real ingest of the synthetic world", () => {
    const w = buildWorld();
    const db = openIndex(join(w.root, "index.db"));
    ingestContacts(db, w.addressBookDir);
    ingestIMessage(db, w.chatDb, { backfillDays: 365 });
    const out = collectBatch(db, { since: NOW - 30 * D, skip: new Set(), ownerName: "Owner Example", channels: ALL });
    const threads = new Set(out.map((m) => m.thread_id));
    expect(threads.has("im:iMessage;-;+15550100")).toBe(true); // contact
    expect(threads.has("im:iMessage;+;chat-group-1")).toBe(true); // group
    expect(threads.has("im:SMS;-;12345")).toBe(false); // short code
    expect(threads.has("im:SMS;-;ACMEBANK")).toBe(false); // alphanumeric
    expect(threads.has("im:iMessage;-;+15550150")).toBe(false); // unknown, never answered
  });

  test("no-reply handles", () => {
    for (const h of [
      "noreply@example.com",
      "no-reply@example.com",
      "donotreply@example.com",
      "notifications@example.com",
    ])
      expect(isNoReplyHandle(h)).toBe(true);
    for (const h of ["ada@example.com", "+15550100", null]) expect(isNoReplyHandle(h)).toBe(false);
  });
});

describe("batching", () => {
  test("at most 200 messages a batch, seqs in order, each message once", async () => {
    const r = rig(fake);
    busyThread(r.index, 450);
    const res = await r.pusher().run();
    expect(res).toEqual({ state: "ok", sent: 450 });
    expect(fake.requests.map((q) => [q.seq, q.messages.length])).toEqual([
      [1, 200],
      [2, 200],
      [3, 50],
    ]);
    const ids = fake.requests.flatMap((q) => q.messages.map((m) => m.id));
    expect(new Set(ids).size).toBe(450);
    expect(fake.requests[0]?.auth).toBe(`Bearer ${TOKEN}`);
    // Nothing new: the next run sends nothing.
    expect(await r.pusher().run()).toEqual({ state: "ok", sent: 0 });
    expect(fake.requests.length).toBe(3);
    // A new message goes as the next seq.
    msg(r.index, "im:iMessage;-;+15550100", "imessage", { from: "+15550100", at: NOW });
    await r.pusher().run();
    expect(fake.requests.at(-1)).toMatchObject({ seq: 4 });
    expect(fake.requests.at(-1)?.messages.length).toBe(1);
  });

  test("batches stay under the byte limit", () => {
    const db = openIndex(join(tempRoot(), "index.db"));
    busyThread(db, 10, NOW - H, () => "y".repeat(10_000));
    const out = collectBatch(db, { since: NOW - D, skip: new Set(), ownerName: "O", channels: ALL, maxBytes: 35_000 });
    expect(out.length).toBe(3);
  });

  test("starts at the backfill window and ignores what's older", async () => {
    const r = rig(fake);
    r.cfg.backfill_days = 1;
    busyThread(r.index, 2, NOW - 3 * D);
    msg(r.index, "im:iMessage;-;+15550100", "imessage", { from: "+15550100", at: NOW - H });
    expect((await r.pusher().run()).sent).toBe(1);
  });

  test("a late-indexed message inside the window is picked up; the floor rises after the queue drains", async () => {
    const r = rig(fake);
    busyThread(r.index, 3);
    await r.pusher().run();
    msg(r.index, "im:iMessage;-;+15550100", "imessage", { from: "+15550100", at: NOW - 5 * H });
    expect((await r.pusher().run()).sent).toBe(1);
    r.clock.now = NOW + 30 * D;
    await r.pusher().run();
    expect(r.store.state().floor_ts).toBe(NOW + 30 * D - LATE_WINDOW_MS);
    expect(r.store.pushedIds(0).size).toBe(0);
  });
});

describe("seq and ack", () => {
  test("a batch survives a restart and is resent with the same seq", async () => {
    const r = rig(fake);
    busyThread(r.index, 5);
    fake.replies.push({ status: 503, body: { error: "not_configured" } });
    expect((await r.pusher().run()).state).toBe("retrying");
    expect(r.store.queued()).toEqual({ batches: 1, messages: 5 });
    // "Restart": a new pusher on the same forward.db, after the backoff.
    r.clock.now += 2 * 60_000;
    expect(await r.pusher().run()).toEqual({ state: "ok", sent: 5 });
    expect(fake.requests.map((q) => q.seq)).toEqual([1, 1]);
    expect(fake.requests[1]?.messages).toEqual(fake.requests[0]?.messages as Array<Record<string, unknown>>);
    expect(r.store.queued().batches).toBe(0);
    expect(r.store.state()).toMatchObject({ ack: 1, seq_last: 1, last_result: "ok", failures: 0 });
  });

  test("a resend the server already stored is acked and nothing is queued twice", async () => {
    const r = rig(fake);
    busyThread(r.index, 3);
    // The server stored seq 1 but the reply never arrived (timeout): it acks it again on the resend.
    fake.replies.push((b) => {
      fake.stored = b.seq;
      return { status: 500 };
    });
    await r.pusher().run();
    r.clock.now += 2 * 60_000;
    await r.pusher().run();
    expect(fake.requests.map((q) => q.seq)).toEqual([1, 1]);
    expect(r.store.state().ack).toBe(1);
    expect(await r.pusher().run()).toEqual({ state: "ok", sent: 0 });
  });

  test("the server ahead of this Mac (forward.db reset): queued batches move above its ack", async () => {
    const r = rig(fake);
    busyThread(r.index, 3);
    fake.stored = 40;
    await r.pusher().run();
    expect(fake.requests.map((q) => q.seq)).toEqual([1, 41]);
    expect(r.store.state()).toMatchObject({ ack: 41, seq_last: 41 });
  });

  test("200 with an ack below the seq is not success", async () => {
    const r = rig(fake);
    busyThread(r.index, 1);
    fake.stored = 0;
    fake.replies.push({ status: 200, body: { ack: 0, processed: 0, items: 0 } });
    expect((await r.pusher().run()).state).toBe("retrying");
    expect(r.store.queued().batches).toBe(1);
  });
});

describe("response codes", () => {
  test("409 paused: batch kept, retried hours later, backoff grows", async () => {
    const r = rig(fake);
    busyThread(r.index, 2);
    fake.replies.push(
      { status: 409, body: { error: "paused", ack: 0 } },
      { status: 409, body: { error: "paused", ack: 0 } },
    );
    expect((await r.pusher().run()).state).toBe("paused");
    const first = r.store.state().next_attempt_at as number;
    expect(first - r.clock.now).toBe(60 * 60_000);
    // Before the backoff ends (a sync, the 15-minute timer): nothing is sent.
    r.clock.now += 15 * 60_000;
    expect((await r.pusher().run()).state).toBe("paused");
    expect(fake.requests.length).toBe(1);
    r.clock.now = first;
    await r.pusher().run();
    expect((r.store.state().next_attempt_at as number) - r.clock.now).toBe(2 * 60 * 60_000);
    expect(r.pusher().status()).toMatchObject({ state: "paused", queued_messages: 2 });
    r.clock.now = r.store.state().next_attempt_at as number;
    expect(await r.pusher().run()).toEqual({ state: "ok", sent: 2 });
    expect(fake.requests.map((q) => q.seq)).toEqual([1, 1, 1]);
  });

  test("409 retry, 500 and network errors: kept, backoff doubles from a minute", async () => {
    const r = rig(fake);
    busyThread(r.index, 1);
    fake.replies.push({ status: 409, body: { error: "retry" } }, { status: 500 });
    await r.pusher().run();
    expect((r.store.state().next_attempt_at as number) - r.clock.now).toBe(60_000);
    r.clock.now += 60_000;
    await r.pusher().run();
    expect((r.store.state().next_attempt_at as number) - r.clock.now).toBe(120_000);
    expect(r.pusher().status()).toMatchObject({ state: "retrying" });
    // Network error.
    r.cfg.url = "http://127.0.0.1:9";
    r.clock.now += 120_000;
    expect((await r.pusher().run()).state).toBe("retrying");
    expect(r.store.state().last_error).toContain("network");
    r.cfg.url = fake.url;
    r.clock.now += 240_000;
    expect((await r.pusher().run()).sent).toBe(1);
  });

  test("401: stops, status says reconnect, a new token resumes", async () => {
    const r = rig(fake);
    busyThread(r.index, 2);
    fake.replies.push({ status: 401, body: { error: "unauthorized" } });
    expect((await r.pusher().run()).state).toBe("reconnect");
    expect(r.pusher().status()).toMatchObject({ state: "reconnect" });
    expect(r.pusher().status().problems[0]).toContain("reconnect");
    expect((await r.pusher().run({ force: true })).state).toBe("reconnect");
    expect(fake.requests.length).toBe(1);
    r.tokens.value = TOKEN2;
    expect(await r.pusher().run()).toEqual({ state: "ok", sent: 2 });
    expect(fake.requests.at(-1)?.auth).toBe(`Bearer ${TOKEN2}`);
  });

  test("400: split until the bad message is alone, drop it, send the rest; log has no text", async () => {
    const r = rig(fake);
    busyThread(r.index, 5, NOW - 2 * H, (i) => (i === 3 ? "synthetic-bad-message" : `synthetic ok ${i}`));
    const bad = (b: { messages: unknown[] }) =>
      JSON.stringify(b.messages).includes("synthetic-bad-message") ? { status: 400, body: { error: "invalid" } } : null;
    for (let i = 0; i < 10; i++)
      fake.replies.push((b) => {
        const x = bad(b);
        if (x) return x;
        if (b.seq > fake.stored) fake.stored = b.seq;
        return { status: 200, body: { ack: fake.stored, processed: b.messages.length, items: 0 } };
      });
    const res = await r.pusher().run();
    expect(res.state).toBe("ok");
    expect(res.sent).toBe(4);
    const sizes = fake.requests.map((q) => [q.seq, q.messages.length]);
    expect(sizes[0]).toEqual([1, 5]);
    const seqs = fake.requests.map((q) => q.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs); // never out of order
    expect(r.store.queued().batches).toBe(0);
    expect(r.pusher().status()).toMatchObject({ state: "ok", dropped_messages: 1 });
    expect(r.pusher().status().problems[0]).toContain("refused 1 message");
    expect(r.logs.join("\n")).not.toContain("synthetic");
    expect(r.logs.join("\n")).not.toContain(TOKEN);
    // The dropped message is never queued again.
    expect((await r.pusher().run()).sent).toBe(0);
  });

  test("413: split in halves and sent", async () => {
    const r = rig(fake);
    busyThread(r.index, 8);
    fake.replies.push({ status: 413 }); // the 8-message batch; the halves go through
    const res = await r.pusher().run();
    expect(res).toEqual({ state: "ok", sent: 8 });
    expect(fake.requests.map((q) => [q.seq, q.messages.length])).toEqual([
      [1, 8],
      [1, 4],
      [2, 4],
    ]);
  });

  test("off by default and without a token: no requests", async () => {
    const r = rig(fake);
    busyThread(r.index, 1);
    r.cfg = { ...DEFAULT_FORWARD };
    expect((await r.pusher().run()).state).toBe("off");
    expect(r.pusher().status()).toMatchObject({ enabled: false, state: "off" });
    r.cfg = { ...r.cfg, enabled: true, url: fake.url, channels: { imessage: true, whatsapp: false, linkedin: false } };
    r.tokens.value = null;
    expect((await r.pusher().run()).state).toBe("no_token");
    expect(fake.requests.length).toBe(0);
    expect(forwardLine(r.pusher().status())?.level).toBe("fail");
  });

  test("concurrent runs share one push", async () => {
    const r = rig(fake);
    busyThread(r.index, 3);
    const p = r.pusher();
    const [a, b] = await Promise.all([p.run(), p.run()]);
    expect(a).toBe(b);
    expect(fake.requests.length).toBe(1);
  });
});

describe("channels and the on switch", () => {
  test("only the chosen channels are forwarded", async () => {
    const r = rig(fake);
    busyThread(r.index, 2);
    thread(r.index, "li:conv-1", "linkedin", [{ handle: "cy-placeholder", name: "Cy Placeholder" }]);
    msg(r.index, "li:conv-1", "linkedin", { from: "cy-placeholder", name: "Cy Placeholder", at: NOW - H });
    r.cfg.channels = { imessage: false, whatsapp: false, linkedin: true };
    expect(await r.pusher().run()).toEqual({ state: "ok", sent: 1 });
    expect(fake.requests[0]?.messages.map((m) => m.channel)).toEqual(["linkedin"]);
  });

  test("nothing goes while switched off or with no channel chosen", async () => {
    const r = rig(fake);
    busyThread(r.index, 2);
    r.cfg.enabled = false;
    expect((await r.pusher().run({ force: true })).state).toBe("off");
    r.cfg.enabled = true;
    r.cfg.channels = { imessage: false, whatsapp: false, linkedin: false };
    expect((await r.pusher().run({ force: true })).state).toBe("off");
    expect(fake.requests.length).toBe(0);
    expect(r.pusher().status()).toMatchObject({ enabled: false, state: "off" });
  });

  test("the URL is used exactly as entered, path and query included", async () => {
    const r = rig(fake);
    busyThread(r.index, 1);
    r.cfg.url = `${fake.url}?source=mac`;
    const seen: string[] = [];
    const p = new Forwarder({
      index: r.index,
      store: r.store,
      tokens: r.tokens,
      config: () => r.cfg,
      now: () => r.clock.now,
      fetch: ((u: string, init: RequestInit) => {
        seen.push(u);
        return fetch(u, init);
      }) as typeof fetch,
    });
    await p.run();
    expect(seen).toEqual([`${fake.url}?source=mac`]);
  });
});

describe("check connection", () => {
  test("before anything was acked: an empty batch on a fresh seq, which later batches never reuse", async () => {
    const r = rig(fake);
    busyThread(r.index, 2);
    r.cfg.enabled = false; // works before forwarding is turned on
    const c = await r.pusher().check();
    expect(c).toMatchObject({ ok: true, result: "ok" });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toMatchObject({ seq: 1, messages: [] });
    expect(r.pusher().status().last_check).toMatchObject({ result: "ok" });
    r.cfg.enabled = true;
    await r.pusher().run();
    expect(fake.requests[1]).toMatchObject({ seq: 2 });
    expect(fake.requests[1]?.messages).toHaveLength(2);
  });

  test("after an ack: the acked seq again, which writes nothing", async () => {
    const r = rig(fake);
    busyThread(r.index, 2);
    await r.pusher().run();
    await r.pusher().check();
    expect(fake.requests.at(-1)).toMatchObject({ seq: 1, messages: [] });
    expect(r.store.state().seq_last).toBe(1);
  });

  test("a refused token, an unreachable server, a paused source", async () => {
    const r = rig(fake);
    fake.replies.push({ status: 401, body: { error: "unauthorized" } });
    expect(await r.pusher().check()).toMatchObject({ ok: false, result: "refused" });
    r.cfg.enabled = true;
    busyThread(r.index, 1);
    expect((await r.pusher().run()).state).toBe("reconnect");
    r.cfg.url = "http://127.0.0.1:9/x";
    r.tokens.value = TOKEN2;
    expect(await r.pusher().check()).toMatchObject({ ok: false, result: "unreachable" });
    r.cfg.url = fake.url;
    fake.replies.push({ status: 409, body: { error: "paused", ack: 0 } });
    expect(await r.pusher().check()).toMatchObject({ ok: true, result: "paused" });
  });

  test("never sends while a batch that was never acked is waiting", async () => {
    const r = rig(fake);
    busyThread(r.index, 1);
    fake.replies.push({ status: 503, body: { error: "not_configured" } });
    await r.pusher().run();
    const before = fake.requests.length;
    expect(await r.pusher().check()).toMatchObject({ ok: false, result: "error" });
    expect(fake.requests.length).toBe(before);
  });

  test("a check and a run never overlap", async () => {
    const r = rig(fake);
    busyThread(r.index, 3);
    let inFlight = 0;
    let most = 0;
    const slow = new Forwarder({
      index: r.index,
      store: r.store,
      tokens: r.tokens,
      config: () => r.cfg,
      now: () => r.clock.now,
      fetch: (async (u: string, init: RequestInit) => {
        inFlight++;
        most = Math.max(most, inFlight);
        await Bun.sleep(30);
        const res = await fetch(u, init);
        inFlight--;
        return res;
      }) as typeof fetch,
    });
    await Promise.all([slow.run(), slow.check(), slow.run()]);
    expect(most).toBe(1);
  });
});

describe("settings and the Keychain", () => {
  function setup() {
    const root = tempRoot();
    const env = { SWITCHBOARD_HOME: root, SWITCHBOARD_SECURITY: join(ROOT, "scripts/fake-security.ts") };
    process.env.FAKE_KEYCHAIN = join(root, "keychain.json");
    process.env.FAKE_SECURITY_LOG = join(root, "security.log");
    const p = paths(env);
    return { root, p, tokens: new KeychainTokenStore(p.security) };
  }

  test("off by default; set, on, off, clear; the token only ever in the Keychain", () => {
    const { root, p, tokens } = setup();
    expect(readForwardConfig(p)).toEqual(DEFAULT_FORWARD);
    expect(DEFAULT_FORWARD.enabled).toBe(false);
    expect(Object.values(DEFAULT_FORWARD.channels).some(Boolean)).toBe(false);
    const odd = 'tok"with;odd$chars#';
    setForward(p, tokens, {
      url: "https://forward.example.com/hooks/in?k=1",
      token: `${odd}\n`,
      name: "Owner Example",
    });
    expect(tokens.get()).toBe(odd);
    expect(readFileSync(p.configFile, "utf8")).not.toContain(odd);
    expect(readFileSync(join(root, "security.log"), "utf8")).not.toContain("odd");
    expect(readForwardConfig(p).url).toBe("https://forward.example.com/hooks/in?k=1");
    // No channel yet: can't be turned on.
    expect(() => turnOn(p, tokens)).toThrow("channel");
    setForward(p, tokens, { channels: "imessage,whatsapp" });
    expect(disclosure(readForwardConfig(p))).toContain("Messages, WhatsApp to forward.example.com");
    expect(turnOn(p, tokens).enabled).toBe(true);
    // Removing the last channel switches it off.
    expect(setForward(p, tokens, { channels: "none" }).enabled).toBe(false);
    setForward(p, tokens, { channels: "linkedin" });
    turnOn(p, tokens);
    expect(turnOff(p).enabled).toBe(false);
    // A new install's channel modes stay off.
    expect(JSON.parse(readFileSync(p.configFile, "utf8")).channels.imessage).toBe("off");
    // Clear forgets URL, channels, token and the queue, but never reuses a seq.
    const store = new ForwardStore(openForwardDb(p.forwardDb));
    store.enqueue([
      {
        id: "im:x",
        thread_id: "im:t",
        channel: "imessage",
        direction: "in",
        at: "2026-01-01T00:00:00.000Z",
        from: "A",
        text: "synthetic",
        ts: 1,
      },
    ]);
    store.db.close();
    expect(clearForward(p, tokens)).toMatchObject({ enabled: false, url: null, channels: DEFAULT_FORWARD.channels });
    expect(tokens.get()).toBeNull();
    const after = new ForwardStore(openForwardDb(p.forwardDb));
    expect(after.queued().batches).toBe(0);
    expect(after.state().seq_last).toBe(1);
    after.db.close();
  });

  test("tokens are opaque; spaces and empty ones are refused", () => {
    const { p, tokens } = setup();
    expect(() => setForward(p, tokens, { token: "has space" })).toThrow();
    expect(() => setForward(p, tokens, { token: "" })).toThrow();
    setForward(p, tokens, { token: "x" });
    expect(tokens.get()).toBe("x");
  });

  test("URL rules", () => {
    expect(checkForwardUrl("https://forward.example.com/a/b")).toBe("https://forward.example.com/a/b");
    expect(checkForwardUrl("http://localhost:3000/in")).toBe("http://localhost:3000/in");
    expect(checkForwardUrl("http://127.0.0.1:3000/in")).toBe("http://127.0.0.1:3000/in");
    expect(() => checkForwardUrl("http://forward.example.com/in")).toThrow("https");
    expect(() => checkForwardUrl("https://user:pw@forward.example.com/")).toThrow();
    expect(() => checkForwardUrl("not a url")).toThrow();
  });
});

describe("in the daemon", () => {
  test("a sync forwards; the app's check request is answered in status.json", async () => {
    const w = buildWorld();
    const p = paths(w.env);
    mkdirSync(p.appSupport, { recursive: true });
    writeFileSync(
      p.configFile,
      JSON.stringify({
        forward: {
          enabled: true,
          url: fake.url,
          channels: { imessage: true },
          owner_name: "Owner Example",
          backfill_days: 30,
        },
      }),
    );
    const d = new Daemon(p, { ...DEFAULT_CONFIG, forward: readForwardConfig(p) }, () => {}, {
      forwardTokens: new MemTokens(),
    });
    try {
      const r = await d.syncNow("imessage");
      expect(r.ok).toBe(true);
      await d.runForward(); // the sync's run is already in flight: this joins it
      expect(fake.requests.length).toBeGreaterThan(0);
      expect(fake.requests[0]?.messages.every((m) => m.channel === "imessage")).toBe(true);
      let status = JSON.parse(readFileSync(join(p.appSupport, "status.json"), "utf8"));
      expect(status.forward).toMatchObject({ enabled: true, state: "ok", last_ack: 1, channels: ["imessage"] });
      expect(JSON.stringify(status)).not.toContain(TOKEN);
      writeFileSync(p.forwardRequest, JSON.stringify({ id: "req-1", action: "check" }));
      await d.handleForwardRequest();
      status = JSON.parse(readFileSync(join(p.appSupport, "status.json"), "utf8"));
      expect(status.forward_request).toMatchObject({ id: "req-1", ok: true, result: "ok" });
      expect(existsSync(p.forwardRequest)).toBe(false);
    } finally {
      d.stop();
    }
  });
});
