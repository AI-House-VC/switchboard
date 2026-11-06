#!/usr/bin/env bun
/** switchboard: daemon | mcp | doctor | install | ingest */
import { runDaemon } from "../daemon/daemon.ts";
import { runShim } from "../mcp/shim.ts";
import { runDoctor } from "./doctor.ts";
import { runInstall } from "./install.ts";

const USAGE = `switchboard <command>

  daemon                     run switchboardd (normally started by the LaunchAgent)
  mcp --client <label>       stdio MCP shim for a harness (label must be on the config allowlist)
  doctor                     check permissions, allman, LinkedIn auth and the daemon
  install [--no-claude]      install binaries + LaunchAgent, register Claude Code
`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "daemon":
      await runDaemon();
      return -1; // keep running
    case "mcp":
      runShim(flag(rest, "--client") ?? "claude-code");
      return -1;
    case "doctor":
      return runDoctor();
    case "install":
      return runInstall({
        from: process.execPath,
        noClaude: rest.includes("--no-claude"),
        noOpenSettings: rest.includes("--no-open"),
      });
    default:
      console.log(USAGE);
      return cmd ? 2 : 0;
  }
}

const code = await main(process.argv.slice(2));
if (code >= 0) process.exit(code);
