/**
 * Message forwarding (opt-in): POSTs new person-to-person messages to the owner's URL, in the Switchboard forward
 * protocol v1 (docs/forwarding.md):
 *
 *   POST <url>   Authorization: Bearer <token>   { seq, messages }
 *
 * One batch is in flight at a time, oldest seq first, and a new batch is only built once every earlier one is acked,
 * so seqs arrive in order. A batch keeps its seq until the server acks it (a server acks a seq it already has without
 * writing it again), so resending after a crash, sleep or timeout never duplicates anything.
 *
 * Responses: 200 ack → done; 409 paused → keep, retry in hours; other 409 / 5xx / network → keep, back off;
 * 401/403 → stop until a different token is saved; 400 → split until the bad message is alone, then drop it;
 * 413 → split. Logs carry seqs, counts and sizes only: never message text, never the token.
 */
import type { Database } from "bun:sqlite";
import type { ForwardConfig, MessagingChannel } from "../config.ts";
import { collectBatch } from "./collect.ts";
import { type TokenStore, tokenFingerprint } from "./keychain.ts";
import type { Batch, ForwardState, ForwardStore } from "./store.ts";

export const RUN_INTERVAL_MS = 15 * 60_000;
/** After the queue drains, the cursor floor rises to this far back; a message indexed later than this is skipped. */
export const LATE_WINDOW_MS = 14 * 86400_000;
const MAX_BATCHES_PER_RUN = 25;
const REQUEST_TIMEOUT_MS = 60_000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 60 * 60_000;
const PAUSED_BASE_MS = 60 * 60_000;
const PAUSED_MAX_MS = 6 * 60 * 60_000;

/**
 *   off         not turned on (or no URL / no channel chosen)
 *   no_token    turned on, but no token in the Keychain
 *   idle / ok   on; ok once a push has been acked
 *   paused      the server said paused (409); retried every few hours
 *   retrying    the server or network failed; retried with backoff
 *   reconnect   the server refused the token (401/403); stopped until a new token is saved
 */
export type ForwardStateName = "off" | "no_token" | "idle" | "ok" | "paused" | "retrying" | "reconnect";

export interface ForwardStatus {
  enabled: boolean;
  state: ForwardStateName;
  /** Host of the configured URL (shown so the owner can tell where messages go). */
  host: string | null;
  channels: MessagingChannel[];
  last_push_at: string | null;
  last_success_at: string | null;
  last_ack: number;
  last_seq: number;
  queued_batches: number;
  queued_messages: number;
  /** Messages the server refused on their own (malformed or too large) and that were dropped. */
  dropped_messages: number;
  next_attempt_at: string | null;
  last_result: string | null;
  last_check: { at: string; result: string; message: string } | null;
  problems: string[];
}

export interface CheckResult {
  ok: boolean;
  /** ok | refused | paused | unreachable | not_configured | error */
  result: string;
  message: string;
}

export interface ForwarderDeps {
  index: Database;
  store: ForwardStore;
  tokens: TokenStore;
  /** Read fresh on every run, so the app's changes need no restart. */
  config: () => ForwardConfig;
  fetch?: typeof fetch;
  log?: (m: string) => void;
  now?: () => number;
}

export interface RunResult {
  state: ForwardStateName;
  sent: number;
}

const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);

export function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

export function chosenChannels(cfg: ForwardConfig): MessagingChannel[] {
  return (["imessage", "whatsapp", "linkedin"] as const).filter((c) => cfg.channels[c]);
}

/** On, with somewhere to send and something to send. The token is checked separately. */
export function isOn(cfg: ForwardConfig): boolean {
  return cfg.enabled && Boolean(cfg.url) && chosenChannels(cfg).length > 0;
}

type Outcome =
  | { kind: "ok"; ack: number }
  | { kind: "paused"; ack: number | null }
  | { kind: "retry"; why: string; network?: boolean }
  | { kind: "auth" }
  | { kind: "rejected" }
  | { kind: "too_large" };

export class Forwarder {
  private inflight: Promise<unknown> | null = null;
  private fetch: typeof fetch;
  private log: (m: string) => void;
  private now: () => number;
  /** status.json is rewritten after every ingest: don't ask the Keychain each time. */
  private cachedToken: { value: string | null; at: number } | null = null;

  constructor(private d: ForwarderDeps) {
    this.fetch = d.fetch ?? fetch;
    this.log = d.log ?? (() => {});
    this.now = d.now ?? Date.now;
  }

  /** Serialize every run and check: one request in flight at a time, so seqs never cross. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.inflight ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.inflight = next.catch(() => {});
    return next;
  }

  private running: Promise<RunResult> | null = null;

  /** Forward whatever is due. Concurrent callers share one run. `force` ignores the backoff (the owner asked). */
  run(o: { force?: boolean } = {}): Promise<RunResult> {
    if (!this.running)
      this.running = this.exclusive(() => this.runOnce(o)).finally(() => {
        this.running = null;
      });
    return this.running;
  }

  /**
   * "Check connection": reaches the server with the token without sending any message. It sends an empty batch with
   * the last acked seq, which the protocol acks again without writing anything. Before anything was ever acked it
   * reserves a fresh seq for the empty batch, which is safe only while nothing is queued. Works while forwarding is
   * off, so the owner can check before turning it on.
   */
  check(): Promise<CheckResult> {
    return this.exclusive(() => this.checkOnce());
  }

  private async checkOnce(): Promise<CheckResult> {
    const cfg = this.d.config();
    const done = (r: CheckResult): CheckResult => {
      this.d.store.update({ last_check_at: this.now(), last_check_result: r.result, last_check_message: r.message });
      return r;
    };
    if (!cfg.url) return done({ ok: false, result: "not_configured", message: "Enter the URL first." });
    const token = this.token(true);
    if (!token) return done({ ok: false, result: "not_configured", message: "Enter the token first." });
    const store = this.d.store;
    const s = store.state();
    let seq = s.ack;
    if (seq < 1) {
      if (store.pending())
        return done({
          ok: false,
          result: "error",
          message:
            "Messages are waiting to be sent; turn forwarding on to send them, which also checks the connection.",
        });
      seq = store.reserve();
    }
    const out = await this.post(cfg.url, token, { seq, messages: [] });
    switch (out.kind) {
      case "ok":
        if (out.ack > store.state().seq_last) store.catchUp(out.ack);
        else store.acked(out.ack);
        if (store.state().refused_token === tokenFingerprint(token)) store.update({ refused_token: null });
        return done({ ok: true, result: "ok", message: "Connected. The server accepted the token." });
      case "paused":
        if (out.ack !== null && out.ack > store.state().seq_last) store.catchUp(out.ack);
        return done({
          ok: true,
          result: "paused",
          message: "Connected, but the server says forwarding is paused on its side.",
        });
      case "auth":
        store.update({ refused_token: tokenFingerprint(token) });
        return done({ ok: false, result: "refused", message: "The server refused the token." });
      case "retry":
        return done({
          ok: false,
          result: out.network ? "unreachable" : "error",
          message: out.network ? "Couldn't reach the server." : `The server answered with an error (${out.why}).`,
        });
      default:
        return done({ ok: false, result: "error", message: "The server didn't accept the check request." });
    }
  }

  private async runOnce(o: { force?: boolean }): Promise<RunResult> {
    const cfg = this.d.config();
    if (!isOn(cfg) || !cfg.url) return { state: "off", sent: 0 };
    const token = this.token(true);
    if (!token) return { state: "no_token", sent: 0 };
    const store = this.d.store;
    const s = store.state();
    const fp = tokenFingerprint(token);
    if (s.refused_token === fp) return { state: "reconnect", sent: 0 };
    if (s.refused_token) store.update({ refused_token: null, last_result: null, last_error: null });
    const now = this.now();
    if (!o.force && s.next_attempt_at && now < s.next_attempt_at)
      return { state: s.last_result === "paused" ? "paused" : "retrying", sent: 0 };
    if (s.floor_ts === null) store.raiseFloor(now - Math.max(0, cfg.backfill_days) * 86400_000);
    const channels = chosenChannels(cfg);
    let sent = 0;
    for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
      let batch = store.pending();
      if (!batch) {
        const floor = store.state().floor_ts ?? now;
        const msgs = collectBatch(this.d.index, {
          since: floor,
          skip: store.pushedIds(floor),
          ownerName: cfg.owner_name?.trim() || "Me",
          channels,
        });
        if (!msgs.length) {
          // Drained: nothing older than the late window will be looked at again.
          store.raiseFloor(this.now() - LATE_WINDOW_MS);
          break;
        }
        batch = store.enqueue(msgs, this.now());
      }
      const out = await this.post(cfg.url, token, batch);
      store.update({ last_attempt_at: this.now() });
      switch (out.kind) {
        case "ok": {
          if (out.ack < batch.seq) {
            this.backoff("retry", `ack ${out.ack} below seq ${batch.seq}`);
            return { state: "retrying", sent };
          }
          if (out.ack > store.state().seq_last) {
            // The server already holds seqs this Mac never sent (forward.db was reset): ours were acked unwritten.
            store.catchUp(out.ack);
            this.log(`forward: the server is at seq ${out.ack}, ahead of this Mac; resending queued batches above it`);
            continue;
          }
          store.acked(out.ack);
          store.update({
            last_success_at: this.now(),
            last_result: "ok",
            last_error: null,
            failures: 0,
            next_attempt_at: null,
          });
          sent += batch.messages.length;
          this.log(`forward: seq ${batch.seq} (${batch.messages.length} messages) acked ${out.ack}`);
          break;
        }
        case "paused": {
          if (out.ack !== null) {
            if (out.ack > store.state().seq_last) store.catchUp(out.ack);
            else store.acked(out.ack);
          }
          const f = store.state().last_result === "paused" ? store.state().failures + 1 : 1;
          const wait = Math.min(PAUSED_MAX_MS, PAUSED_BASE_MS * 2 ** (f - 1));
          store.update({ last_result: "paused", last_error: null, failures: f, next_attempt_at: this.now() + wait });
          this.log(
            `forward: paused by the server; seq ${batch.seq} kept, next try in ${Math.round(wait / 60_000)} min`,
          );
          return { state: "paused", sent };
        }
        case "retry":
          this.backoff("retry", out.why);
          this.log(`forward: seq ${batch.seq} not taken (${out.why}); kept for retry`);
          return { state: "retrying", sent };
        case "auth":
          store.update({
            refused_token: fp,
            last_result: "reconnect",
            last_error: "token refused",
            next_attempt_at: null,
          });
          this.log("forward: the server refused the token; stopped until a new one is saved");
          return { state: "reconnect", sent };
        case "rejected":
        case "too_large": {
          const n = batch.messages.length;
          const bytes = Buffer.byteLength(JSON.stringify(batch), "utf8");
          if (n > 1) {
            const [a, b] = store.split(batch.seq);
            this.log(`forward: seq ${batch.seq} ${out.kind} (${n} messages, ${bytes} bytes); split into ${a} and ${b}`);
          } else {
            store.drop(batch.seq);
            const m = batch.messages[0];
            this.log(
              `forward: seq ${batch.seq} ${out.kind}; dropped 1 message (channel ${m?.channel}, text ${m?.text.length} chars, to ${m?.to?.length ?? 0}, ${bytes} bytes)`,
            );
            store.update({ dropped: store.state().dropped + 1 });
          }
          break;
        }
      }
    }
    return { state: "ok", sent };
  }

  private token(fresh: boolean): string | null {
    const now = this.now();
    if (fresh || !this.cachedToken || now - this.cachedToken.at > 60_000)
      this.cachedToken = { value: this.d.tokens.get(), at: now };
    return this.cachedToken.value;
  }

  private backoff(result: string, why: string): void {
    const s = this.d.store.state();
    const f = s.last_result === result ? s.failures + 1 : 1;
    const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (f - 1));
    this.d.store.update({ last_result: result, last_error: why, failures: f, next_attempt_at: this.now() + wait });
  }

  private async post(url: string, token: string, batch: Batch): Promise<Outcome> {
    let res: Response;
    try {
      res = await this.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ seq: batch.seq, messages: batch.messages }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: "error",
      });
    } catch (e) {
      // Network errors carry host and code, never the body we sent.
      return { kind: "retry", why: `network: ${(e as Error).name}`, network: true };
    }
    let body: { ack?: unknown; error?: unknown } = {};
    try {
      body = (await res.json()) as typeof body;
    } catch {}
    const ack = typeof body.ack === "number" && Number.isInteger(body.ack) ? body.ack : null;
    if (res.status === 200) return ack === null ? { kind: "retry", why: "200 without ack" } : { kind: "ok", ack };
    if (res.status === 401 || res.status === 403) return { kind: "auth" };
    if (res.status === 409 && body.error === "paused") return { kind: "paused", ack };
    if (res.status === 400) return { kind: "rejected" };
    if (res.status === 413) return { kind: "too_large" };
    const err = typeof body.error === "string" ? `: ${body.error.replace(/[^\w-]/g, "").slice(0, 40)}` : "";
    return { kind: "retry", why: `HTTP ${res.status}${err}` };
  }

  status(): ForwardStatus {
    const cfg = this.d.config();
    const s: ForwardState = this.d.store.state();
    const q = this.d.store.queued();
    const base = {
      host: hostOf(cfg.url),
      channels: chosenChannels(cfg),
      last_push_at: iso(s.last_attempt_at),
      last_success_at: iso(s.last_success_at),
      last_ack: s.ack,
      last_seq: s.seq_last,
      queued_batches: q.batches,
      queued_messages: q.messages,
      dropped_messages: s.dropped,
      next_attempt_at: iso(s.next_attempt_at),
      last_result: s.last_result,
      last_check:
        s.last_check_at && s.last_check_result
          ? {
              at: new Date(s.last_check_at).toISOString(),
              result: s.last_check_result,
              message: s.last_check_message ?? "",
            }
          : null,
    };
    if (!isOn(cfg)) return { enabled: false, state: "off", problems: [], ...base };
    const token = this.token(false);
    if (!token)
      return {
        enabled: true,
        state: "no_token",
        problems: ["Forwarding is on but has no token: enter it in Switchboard → Forwarding."],
        ...base,
      };
    if (s.refused_token === tokenFingerprint(token))
      return {
        enabled: true,
        state: "reconnect",
        problems: ["The server refused the token: enter a new one in Switchboard → Forwarding to reconnect."],
        ...base,
      };
    let state: ForwardStateName = "idle";
    const problems: string[] = [];
    if (s.last_result === "paused") {
      state = "paused";
      problems.push("Paused by the server; waiting messages are kept and retried every few hours.");
    } else if (s.last_result === "retry") {
      state = "retrying";
      problems.push(`The server didn't take the last batch (${s.last_error ?? "error"}); retrying with backoff.`);
    } else if (s.last_result === "ok") state = "ok";
    if (s.dropped)
      problems.push(
        `The server refused ${s.dropped} message(s) on their own; they were dropped and the rest were sent.`,
      );
    return { enabled: true, state, problems, ...base };
  }
}
