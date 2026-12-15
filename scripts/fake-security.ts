#!/usr/bin/env bun
/**
 * Test double for /usr/bin/security: generic passwords in the JSON file $FAKE_KEYCHAIN, never the real Keychain.
 * Supports `-i` (commands on stdin), find-generic-password -s -a -w, add-generic-password -U -s -a -w|-X <hex>,
 * delete-generic-password -s -a. Argv (never stdin) is appended to $FAKE_SECURITY_LOG, so tests can check that a
 * token never travels as an argument.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const file = process.env.FAKE_KEYCHAIN as string;
if (process.env.FAKE_SECURITY_LOG)
  appendFileSync(process.env.FAKE_SECURITY_LOG, `${JSON.stringify(process.argv.slice(2))}\n`);
const load = (): Record<string, string> => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
const save = (k: Record<string, string>) => writeFileSync(file, JSON.stringify(k));
const opt = (a: string[], f: string) => {
  const i = a.indexOf(f);
  return i >= 0 ? a[i + 1] : undefined;
};

function command(a: string[]): number {
  const key = `${opt(a, "-s")}/${opt(a, "-a")}`;
  const k = load();
  switch (a[0]) {
    case "find-generic-password":
      if (!(key in k)) return 44;
      if (a.includes("-w")) console.log(k[key]);
      return 0;
    case "add-generic-password":
      if (key in k && !a.includes("-U")) return 45;
      k[key] =
        opt(a, "-X") !== undefined ? Buffer.from(opt(a, "-X") as string, "hex").toString("utf8") : (opt(a, "-w") ?? "");
      save(k);
      return 0;
    case "delete-generic-password":
      if (!(key in k)) return 44;
      delete k[key];
      save(k);
      return 0;
    default:
      return 2;
  }
}

/** security's own command line: whitespace-separated, double quotes group. */
function split(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? "");
}

const args = process.argv.slice(2);
if (args[0] === "-i") {
  let code = 0;
  for (const line of (await Bun.stdin.text()).split("\n")) if (line.trim()) code = command(split(line)) || code;
  process.exit(code);
}
process.exit(command(args));
