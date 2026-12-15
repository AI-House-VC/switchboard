/**
 * forward.db: the durable side of message forwarding. Separate from index.db (a rebuildable cache) and outbox.db
 * (send state), so neither an index rebuild nor anything in the send path can lose or repeat a push.
 *
 *   batches  queued pushes, each with its seq. A batch stays until the server acks its seq, so a crash, sleep
 *            or restart resends the same seq, and the server acks a seq it already has without writing it again.
 *   pushed   message ids already put in a batch (with their timestamp), so no message is queued twice.
 *   state    seq_last (highest seq handed out), ack, the cursor floor, backoff and the last outcome.
 *
 * Message text sits in `batches` only until its seq is acked (or dropped as rejected), then it's deleted.
 * File mode 0600.
 */
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface WireMessage {
  id: string;
  thread_id: string;
  channel: "imessage" | "whatsapp" | "linkedin";
  direction: "in" | "out";
  at: string;
  from: string;
  from_handle?: string;
  to?: string[];
  text: string;
}

export interface Batch {
  seq: number;
  messages: WireMessage[];
}

export interface ForwardState {
  seq_last: number;
  ack: number;
  /** Messages older than this (unix ms) are never queued. Null until the first push. */
  floor_ts: number | null;
  next_attempt_at: number | null;
  failures: number;
  last_attempt_at: number | null;
  last_success_at: number | null;
  /** ok | paused | retry | reconnect | rejected | too_large | error */
  last_result: string | null;
  last_error: string | null;
  /** Messages The server refused one by one (400/413 on a single message) and that were dropped. */
  dropped: number;
  /** Last "Check connection": when, the outcome (ok | refused | paused | unreachable | error) and a sentence. */
  last_check_at: number | null;
  last_check_result: string | null;
  last_check_message: string | null;
  /** Fingerprint of the token The server refused (401): pushing stays stopped until a different token is saved. */
  refused_token: string | null;
}

const SCHEMA = `
create table if not exists batches (
  seq integer primary key,
  messages_json text not null,
  count integer not null,
  created_at integer not null
);
create table if not exists pushed (
  id text primary key,
  ts integer not null
);
create index if not exists pushed_ts on pushed(ts);
create table if not exists state (
  k text primary key,
  v text
);
`;

const DEFAULTS: ForwardState = {
  seq_last: 0,
  ack: 0,
  floor_ts: null,
  next_attempt_at: null,
  failures: 0,
  last_attempt_at: null,
  last_success_at: null,
  last_result: null,
  last_error: null,
  dropped: 0,
  last_check_at: null,
  last_check_result: null,
  last_check_message: null,
  refused_token: null,
};

export function openForwardDb(path: string): Database {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const isNew = !existsSync(path);
  const db = new Database(path, { create: true });
  db.exec("pragma journal_mode = wal; pragma busy_timeout = 5000;");
  db.exec(SCHEMA);
  if (isNew) chmodSync(path, 0o600);
  for (const side of ["-wal", "-shm"]) if (existsSync(path + side)) chmodSync(path + side, 0o600);
  return db;
}

export class ForwardStore {
  constructor(readonly db: Database) {}

  state(): ForwardState {
    const rows = this.db.query("select k, v from state").all() as Array<{ k: string; v: string | null }>;
    const s: Record<string, unknown> = { ...DEFAULTS };
    for (const r of rows) if (r.k in DEFAULTS) s[r.k] = r.v === null ? null : JSON.parse(r.v);
    return s as unknown as ForwardState;
  }

  update(patch: Partial<ForwardState>): void {
    const q = this.db.query("insert into state(k, v) values (?, ?) on conflict(k) do update set v = excluded.v");
    this.db.transaction(() => {
      for (const [k, v] of Object.entries(patch)) q.run(k, v === null || v === undefined ? null : JSON.stringify(v));
    })();
  }

  /** Ids already queued at or after `since`. */
  pushedIds(since: number): Set<string> {
    const rows = this.db.query("select id from pushed where ts >= ?").all(since) as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  }

  /** The oldest queued batch: always sent before anything newer is built. */
  pending(): Batch | null {
    const r = this.db.query("select seq, messages_json from batches order by seq limit 1").get() as {
      seq: number;
      messages_json: string;
    } | null;
    return r ? { seq: r.seq, messages: JSON.parse(r.messages_json) } : null;
  }

  queued(): { batches: number; messages: number } {
    const r = this.db.query("select count(*) as b, coalesce(sum(count), 0) as m from batches").get() as {
      b: number;
      m: number;
    };
    return { batches: r.b, messages: r.m };
  }

  /** Queue messages as the next seq and mark them pushed, in one transaction. */
  enqueue(messages: Array<WireMessage & { ts: number }>, now = Date.now()): Batch {
    return this.db.transaction(() => {
      const s = this.state();
      const seq = Math.max(s.seq_last, s.ack) + 1;
      const wire = messages.map(({ ts: _ts, ...m }) => m);
      this.db
        .query("insert into batches(seq, messages_json, count, created_at) values (?, ?, ?, ?)")
        .run(seq, JSON.stringify(wire), wire.length, now);
      const mark = this.db.query("insert or ignore into pushed(id, ts) values (?, ?)");
      for (const m of messages) mark.run(m.id, m.ts);
      this.update({ seq_last: seq });
      return { seq, messages: wire };
    })();
  }

  /** The server stored everything up to `ack`: those batches are done. */
  acked(ack: number): void {
    this.db.transaction(() => {
      this.db.query("delete from batches where seq <= ?").run(ack);
      const s = this.state();
      this.update({ ack: Math.max(s.ack, ack), seq_last: Math.max(s.seq_last, ack) });
    })();
  }

  /**
   * The server's ack is above every seq handed out here (forward.db was reset while the server kept its ack): a seq at or below
   * that ack would be acked without being written, so every queued batch moves above it, in order.
   */
  catchUp(ack: number): void {
    this.db.transaction(() => {
      const s = this.state();
      if (ack <= s.seq_last) return;
      const seqs = (this.db.query("select seq from batches order by seq").all() as Array<{ seq: number }>).map(
        (r) => r.seq,
      );
      let next = ack;
      const move = this.db.query("update batches set seq = ? where seq = ?");
      // Highest first into a range above everything, so no two batches ever share a seq mid-way.
      const target = seqs.map(() => ++next);
      for (let i = seqs.length - 1; i >= 0; i--) move.run(target[i] as number, seqs[i] as number);
      this.update({ seq_last: next, ack: Math.max(s.ack, ack) });
    })();
  }

  /** Hand out the next seq without a batch (a connection check before anything was ever acked). */
  reserve(): number {
    return this.db.transaction(() => {
      const s = this.state();
      const seq = Math.max(s.seq_last, s.ack) + 1;
      this.update({ seq_last: seq });
      return seq;
    })();
  }

  /** Split a batch in two: the first half keeps its seq, the second gets the next one. */
  split(seq: number): [number, number] {
    return this.db.transaction(() => {
      const b = this.db.query("select messages_json from batches where seq = ?").get(seq) as {
        messages_json: string;
      } | null;
      if (!b) throw new Error(`no batch ${seq}`);
      const msgs = JSON.parse(b.messages_json) as WireMessage[];
      const half = Math.ceil(msgs.length / 2);
      const first = msgs.slice(0, half);
      const second = msgs.slice(half);
      this.db
        .query("update batches set messages_json = ?, count = ? where seq = ?")
        .run(JSON.stringify(first), first.length, seq);
      const s = this.state();
      const next = Math.max(s.seq_last, s.ack) + 1;
      this.db
        .query("insert into batches(seq, messages_json, count, created_at) values (?, ?, ?, ?)")
        .run(next, JSON.stringify(second), second.length, Date.now());
      this.update({ seq_last: next });
      return [seq, next] as [number, number];
    })();
  }

  /** Drop a batch the server won't take. Its messages stay marked pushed, so they're not queued again. */
  drop(seq: number): void {
    this.db.query("delete from batches where seq = ?").run(seq);
  }

  /**
   * Forget everything but seq and ack (never reused): queued batches with their text, which ids were queued, the
   * cursor floor and the last outcome. A later setup starts fresh from its own backfill window.
   */
  forgetQueue(): void {
    this.db.transaction(() => {
      this.db.query("delete from batches").run();
      this.db.query("delete from pushed").run();
      const s = this.state();
      this.db.query("delete from state").run();
      this.update({ seq_last: s.seq_last, ack: s.ack });
    })();
  }

  /** Raise the cursor floor and forget pushed ids below it. */
  raiseFloor(floor: number): void {
    this.db.transaction(() => {
      const s = this.state();
      if (s.floor_ts !== null && floor <= s.floor_ts) return;
      this.db.query("delete from pushed where ts < ?").run(floor);
      this.update({ floor_ts: floor });
    })();
  }
}
