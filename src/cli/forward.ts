/**
 * Message forwarding settings. Switchboard.app's Forwarding page runs these (owner-only CLI; no MCP tool reaches them):
 *   switchboard forward set [--url <endpoint>] [--channels imessage,whatsapp,linkedin|none] [--name <name>]
 *                           [--backfill-days N] [--token-stdin]
 *       saves settings; the token, when given, is read from stdin and goes into the login Keychain.
 *   switchboard forward on --yes     turn forwarding on (needs a URL, a token and a channel); --yes confirms that the
 *                                    owner was told message text will be sent to that URL.
 *   switchboard forward off          stop forwarding; settings and token are kept.
 *   switchboard forward clear        off, and forget the URL, channels, token and any messages waiting to be sent.
 *   switchboard forward check        ask the service to check the connection (sends no messages).
 *   switchboard forward run          ask the service to forward now.
 *   switchboard forward show         the saved settings and whether a token is saved (never the token).
 *   switchboard forward status       the service's view (from status.json).
 * Every command prints JSON on stdout. The daemon re-reads the settings on every run, so nothing needs a restart.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  type ForwardConfig,
  FRESH_INSTALL_CONFIG,
  type MessagingChannel,
  mergeForward,
  type Paths,
  readForwardConfig,
} from "../config.ts";
import { chosenChannels, hostOf } from "../forward/forwarder.ts";
import { KeychainTokenStore, TOKEN_RE, type TokenStore } from "../forward/keychain.ts";
import { ForwardStore, openForwardDb } from "../forward/store.ts";

const CHANNELS: MessagingChannel[] = ["imessage", "whatsapp", "linkedin"];

function readRaw(p: Paths): Record<string, unknown> {
  if (!existsSync(p.configFile)) return structuredClone(FRESH_INSTALL_CONFIG) as unknown as Record<string, unknown>;
  return JSON.parse(readFileSync(p.configFile, "utf8")) as Record<string, unknown>;
}

function writeForward(p: Paths, next: ForwardConfig): void {
  const raw = readRaw(p);
  mkdirSync(p.appSupport, { recursive: true, mode: 0o700 });
  const tmp = `${p.configFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ ...raw, forward: next }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, p.configFile);
}

/** The full endpoint URL: https, or http to localhost for testing. No credentials or fragment in it. */
export function checkForwardUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    throw new Error("That isn't a URL. Enter the full address, starting with https://.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback))
    throw new Error("The URL must start with https:// (http:// only for localhost, for testing).");
  if (u.username || u.password) throw new Error("Put the token in the Token field, not in the URL.");
  if (u.hash) throw new Error("The URL can't have a # part.");
  return u.toString();
}

export function parseChannels(s: string): Record<MessagingChannel, boolean> {
  const picked = s === "none" || s === "" ? [] : s.split(",").map((c) => c.trim());
  for (const c of picked)
    if (!CHANNELS.includes(c as MessagingChannel))
      throw new Error(`Unknown channel '${c}' (imessage, whatsapp, linkedin).`);
  return {
    imessage: picked.includes("imessage"),
    whatsapp: picked.includes("whatsapp"),
    linkedin: picked.includes("linkedin"),
  };
}

export interface SetOptions {
  url?: string;
  channels?: string;
  name?: string;
  backfillDays?: number;
  token?: string;
}

export function setForward(p: Paths, tokens: TokenStore, o: SetOptions): ForwardConfig {
  const prev = readForwardConfig(p);
  const next: ForwardConfig = { ...prev, channels: { ...prev.channels } };
  if (o.url !== undefined) next.url = o.url.trim() ? checkForwardUrl(o.url) : null;
  if (o.channels !== undefined) next.channels = parseChannels(o.channels);
  if (o.name !== undefined) next.owner_name = o.name.trim() || null;
  if (o.backfillDays !== undefined) {
    if (!(Number.isInteger(o.backfillDays) && o.backfillDays >= 0 && o.backfillDays <= 365))
      throw new Error("Backfill must be a whole number of days from 0 to 365.");
    next.backfill_days = o.backfillDays;
  }
  if (o.token !== undefined) {
    const t = o.token.trim();
    if (!TOKEN_RE.test(t)) throw new Error("The token must be 1 to 4096 printable characters, without spaces.");
    tokens.set(t);
  }
  // Without a URL or a channel there's nothing to forward: it can't stay on.
  if (!next.url || !chosenChannels(next).length) next.enabled = false;
  writeForward(p, next);
  return next;
}

/** What the owner is agreeing to, said plainly. The app shows the same words before it turns forwarding on. */
export function disclosure(cfg: ForwardConfig): string {
  const names = { imessage: "Messages", whatsapp: "WhatsApp", linkedin: "LinkedIn" };
  const list = chosenChannels(cfg).map((c) => names[c]);
  return (
    `Switchboard will send the text of new messages from ${list.join(", ") || "no channel"} to ${hostOf(cfg.url) ?? "no URL"}, ` +
    "with names and handles of the people in each chat. Only chats with people are sent: automated senders, no-reply " +
    "addresses and unknown numbers you never answered stay on this Mac. Whoever runs that server can read what it receives."
  );
}

export function turnOn(p: Paths, tokens: TokenStore): ForwardConfig {
  const cfg = readForwardConfig(p);
  if (!cfg.url) throw new Error("Enter the URL first.");
  if (!chosenChannels(cfg).length) throw new Error("Choose at least one channel to forward.");
  if (!tokens.get()) throw new Error("Enter the token first.");
  const next = { ...cfg, enabled: true };
  writeForward(p, next);
  return next;
}

export function turnOff(p: Paths): ForwardConfig {
  const next = { ...readForwardConfig(p), enabled: false };
  writeForward(p, next);
  return next;
}

/** Off, and forget the URL, channels, token and messages waiting to be sent. Seq and ack are kept (never reused). */
export function clearForward(p: Paths, tokens: TokenStore): ForwardConfig {
  tokens.clear();
  const prev = readForwardConfig(p);
  const next = mergeForward({ owner_name: prev.owner_name, backfill_days: prev.backfill_days });
  writeForward(p, next);
  if (existsSync(p.forwardDb)) {
    const store = new ForwardStore(openForwardDb(p.forwardDb));
    try {
      store.forgetQueue();
    } finally {
      store.db.close();
    }
  }
  return next;
}

/** Ask the running service to check or run, and wait for its answer in status.json. */
export async function askService(
  p: Paths,
  action: "check" | "run",
  timeoutMs = 75_000,
): Promise<{ ok: boolean; result: string; message: string }> {
  const id = randomUUID();
  mkdirSync(p.appSupport, { recursive: true, mode: 0o700 });
  writeFileSync(p.forwardRequest, JSON.stringify({ id, action }), { mode: 0o600 });
  const statusFile = `${p.appSupport}/status.json`;
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await Bun.sleep(250);
    try {
      const s = JSON.parse(readFileSync(statusFile, "utf8")) as {
        forward_request?: { id: string; ok: boolean; result: string; message: string } | null;
      };
      if (s.forward_request?.id === id) {
        const { ok, result, message } = s.forward_request;
        return { ok, result, message };
      }
    } catch {}
  }
  return {
    ok: false,
    result: "no_service",
    message: "Switchboard's background service didn't answer. Check that it's running (Setup).",
  };
}

function macFullName(): string | null {
  const r = Bun.spawnSync(["/usr/bin/id", "-F"], { stdout: "pipe", stderr: "ignore" });
  const n = r.exitCode === 0 ? r.stdout.toString().trim() : "";
  return n || null;
}

async function readTokenFromStdin(): Promise<string> {
  if (!process.stdin.isTTY) return (await Bun.stdin.text()).trim();
  process.stderr.write("Token (input hidden), then Return: ");
  Bun.spawnSync(["/bin/stty", "-echo"], { stdin: "inherit" });
  try {
    for await (const line of console) return line.trim();
    return "";
  } finally {
    Bun.spawnSync(["/bin/stty", "echo"], { stdin: "inherit" });
    process.stderr.write("\n");
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const HELP = `switchboard forward set [--url <endpoint>] [--channels imessage,whatsapp,linkedin|none] [--name <name>]
                        [--backfill-days N] [--token-stdin]
switchboard forward on --yes | off | clear | check | run | show | status
Sends new person-to-person messages to a URL you choose (docs/forwarding.md). Off by default.`;

export async function runForwardCli(p: Paths, args: string[]): Promise<number> {
  const tokens = new KeychainTokenStore(p.security);
  const [sub, ...rest] = args;
  const out = (v: unknown) => console.log(JSON.stringify(v));
  const view = (cfg: ForwardConfig) => ({ forward: cfg, token_saved: tokens.get() !== null });
  try {
    switch (sub) {
      case "set": {
        const days = flag(rest, "--backfill-days");
        const prev = readForwardConfig(p);
        const name = flag(rest, "--name") ?? (prev.owner_name ? undefined : (macFullName() ?? undefined));
        out(
          view(
            setForward(p, tokens, {
              url: flag(rest, "--url"),
              channels: flag(rest, "--channels"),
              name,
              backfillDays: days === undefined ? undefined : Number(days),
              token: rest.includes("--token-stdin") ? await readTokenFromStdin() : undefined,
            }),
          ),
        );
        return 0;
      }
      case "on": {
        const cfg = readForwardConfig(p);
        if (!rest.includes("--yes")) {
          console.error(`${disclosure(cfg)}\nRun again with --yes to turn forwarding on.`);
          return 2;
        }
        const next = turnOn(p, tokens);
        void askService(p, "run", 1_000); // start now rather than within 15 minutes; don't wait for it
        await Bun.sleep(50);
        out(view(next));
        return 0;
      }
      case "show":
        out(view(readForwardConfig(p)));
        return 0;
      case "off":
        out(view(turnOff(p)));
        return 0;
      case "clear":
        out(view(clearForward(p, tokens)));
        return 0;
      case "check":
      case "run": {
        const r = await askService(p, sub);
        out(r);
        return r.ok ? 0 : 1;
      }
      case "status": {
        const f = `${p.appSupport}/status.json`;
        const s = existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as { forward?: unknown }) : {};
        out(s.forward ?? { state: "unknown", problems: ["The background service isn't running."] });
        return 0;
      }
      default:
        console.log(HELP);
        return sub && sub !== "--help" ? 2 : 0;
    }
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
}
