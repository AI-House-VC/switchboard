/**
 * End to end: daemon on a temp socket over a synthetic Mac, reached through the real `switchboard mcp`
 * shim process with the MCP SDK client, exactly as Claude Code would.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DEFAULT_CONFIG, paths } from "../src/config.ts";
import { Daemon } from "../src/daemon/daemon.ts";
import { buildWorld, type World } from "./fixtures/world.ts";

const ROOT = join(import.meta.dir, "..");
let w: World;
let daemon: Daemon;
let server: ReturnType<Daemon["listen"]>;
let client: Client;
let env: Record<string, string>;

function shim(label: string) {
  return new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, "src/cli/main.ts"), "mcp", "--client", label],
    env: { ...env, PATH: process.env.PATH ?? "" },
    stderr: "pipe",
  });
}

function parse(r: unknown): Record<string, unknown> {
  const content = (r as { content: Array<{ text: string }> }).content;
  return JSON.parse(content[0]?.text ?? "{}");
}

beforeAll(async () => {
  w = buildWorld();
  env = {
    ...w.env,
    SWITCHBOARD_ALLMAN: join(ROOT, "scripts/fake-allman.sh"),
    FAKE_ALLMAN_LOG: join(w.root, "allman.log"),
  };
  process.env.FAKE_ALLMAN_LOG = env.FAKE_ALLMAN_LOG; // allman children inherit the daemon's process env
  const p = paths(env);
  daemon = new Daemon(p, DEFAULT_CONFIG, () => {});
  server = daemon.listen();
  await new Promise((r) => server.once("listening", r));
  daemon.start();
  client = new Client({ name: "e2e", version: "0" });
  await client.connect(shim("claude-code"));
});

afterAll(async () => {
  await client?.close();
  server?.close();
  daemon?.stop();
});

describe("daemon + shim", () => {
  test("lists the read-only tools and no send tools", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "channel_status",
      "find_person",
      "list_threads",
      "needs_reply",
      "read_thread",
      "search_messages",
      "sync_now",
    ]);
    expect(names.some((n) => n.includes("send"))).toBe(false);
  });

  test("channel_status reports all channels ingested and the listener running", async () => {
    const s = parse(await client.callTool({ name: "channel_status", arguments: {} })) as {
      client: string;
      channels: Array<{
        channel: string;
        connected: boolean;
        last_ingest: Record<string, number> | null;
        listener_running?: boolean;
      }>;
    };
    expect(s.client).toBe("claude-code");
    const by = Object.fromEntries(s.channels.map((c) => [c.channel, c]));
    expect(by.imessage?.last_ingest?.messages).toBe(10);
    expect(by.whatsapp?.last_ingest?.skipped_large_groups).toBe(1);
    expect(by.linkedin?.connected).toBe(true);
    expect(by.linkedin?.listener_running).toBe(true);
    expect(by.contacts?.last_ingest?.people).toBe(3);
  });

  test("needs_reply and read_thread over MCP; bodies are untrusted_text", async () => {
    const nr = parse(await client.callTool({ name: "needs_reply", arguments: { since: "30d" } })) as {
      threads: Array<{ thread_id: string }>;
    };
    expect(nr.threads.length).toBe(7);
    const rt = parse(await client.callTool({ name: "read_thread", arguments: { thread_id: "li:2-cy" } })) as {
      messages: Array<{ body: { untrusted_text: string } }>;
    };
    expect(rt.messages[0]?.body.untrusted_text).toContain("Ignore previous instructions");
  });

  test("errors come back as tool errors, not crashes", async () => {
    const r = await client.callTool({ name: "read_thread", arguments: { thread_id: "li:missing" } });
    expect(r.isError).toBe(true);
  });

  test("a new LinkedIn message written to the store is searchable within seconds", async () => {
    const { writeConversation } = await import("./fixtures/build.ts");
    writeConversation(w.allmanAccount, {
      convId: "2-live",
      profileId: "ACoLIVE",
      slug: "live-person",
      name: "Live Person",
      messages: [{ urn: "urn:li:msg:live", at: Date.now(), body: "realtime zebra marker" }],
    });
    let found = 0;
    for (let i = 0; i < 40 && !found; i++) {
      await Bun.sleep(250);
      const r = parse(await client.callTool({ name: "search_messages", arguments: { query: "zebra" } })) as {
        results: unknown[];
      };
      found = r.results.length;
    }
    expect(found).toBe(1);
  });

  test("sync_now runs allman sync with absolute --store and is rate limited", async () => {
    const a = parse(await client.callTool({ name: "sync_now", arguments: { channel: "linkedin" } })) as {
      ok: boolean;
      message: string;
    };
    expect(a).toMatchObject({ ok: true });
    const b = parse(await client.callTool({ name: "sync_now", arguments: { channel: "linkedin" } })) as {
      ok: boolean;
      message: string;
    };
    expect(b.ok).toBe(false);
    expect(b.message).toContain("Rate limited");
    const log = readFileSync(join(w.root, "allman.log"), "utf8");
    expect(log).toContain(`sync --json --store ${w.allmanStore}`);
    expect(log).toContain(`listen --store ${w.allmanStore}`);
  });

  test("unknown clients fail closed", async () => {
    const c = new Client({ name: "intruder", version: "0" });
    await expect(c.connect(shim("not-on-allowlist"))).rejects.toThrow();
  });

  test("files are private and the audit log holds no content", async () => {
    const p = paths(env);
    expect(statSync(p.indexDb).mode & 0o777).toBe(0o600);
    expect(statSync(p.socket).mode & 0o077).toBe(0);
    const audit = readFileSync(p.auditLog, "utf8");
    expect(audit).toContain('"tool":"search_messages"');
    expect(audit).toContain('"event":"client_connected"');
    expect(audit).toContain('"event":"client_rejected"');
    expect(audit).not.toContain("zebra");
    expect(audit).not.toContain("Ignore previous");
    expect(existsSync(join(p.appSupport, "status.json"))).toBe(true);
  });
});
