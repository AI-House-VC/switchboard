/**
 * Filesystem locations. Every path can be redirected with SWITCHBOARD_HOME (tests, dev), and every
 * source database with its own env var, so fixtures never touch the real Mac's data.
 */
import { homedir } from "node:os";
import { join } from "node:path";

const HOME = homedir();

export interface Paths {
  /** ~/Library/Application Support/Switchboard */
  appSupport: string;
  indexDb: string;
  socket: string;
  logsDir: string;
  auditLog: string;
  daemonLog: string;
  configFile: string;
  /** Where the installed binaries live (switchboard + pinned allman). */
  installDir: string;
  /** Source databases (read from temp copies only). */
  chatDb: string;
  whatsappDir: string;
  addressBookDir: string;
  /** allman store root; passed as an absolute --store on every call. */
  allmanStore: string;
  /** Explicit allman binary (tests point this at scripts/fake-allman.sh). */
  allmanBin: string | null;
}

export function paths(env: NodeJS.ProcessEnv = process.env): Paths {
  const root = env.SWITCHBOARD_HOME;
  const appSupport = root ? join(root, "app") : join(HOME, "Library/Application Support/Switchboard");
  const logsDir = root ? join(root, "logs") : join(HOME, "Library/Logs/Switchboard");
  return {
    appSupport,
    indexDb: join(appSupport, "index.db"),
    // Unix socket paths are limited to ~104 bytes on macOS, so keep it short and outside long dirs.
    socket: env.SWITCHBOARD_SOCKET ?? join(appSupport, "sb.sock"),
    logsDir,
    auditLog: join(logsDir, "audit.jsonl"),
    daemonLog: join(logsDir, "daemon.log"),
    configFile: join(appSupport, "config.json"),
    installDir: env.SWITCHBOARD_INSTALL_DIR ?? join(HOME, "Applications/Switchboard"),
    chatDb: env.SWITCHBOARD_CHAT_DB ?? join(HOME, "Library/Messages/chat.db"),
    whatsappDir:
      env.SWITCHBOARD_WHATSAPP_DIR ?? join(HOME, "Library/Group Containers/group.net.whatsapp.WhatsApp.shared"),
    addressBookDir: env.SWITCHBOARD_ADDRESSBOOK_DIR ?? join(HOME, "Library/Application Support/AddressBook"),
    allmanStore: env.SWITCHBOARD_ALLMAN_STORE ?? join(HOME, ".allman"),
    allmanBin: env.SWITCHBOARD_ALLMAN ?? null,
  };
}

/** Server configuration (trusted, local, owner-edited). */
export interface Config {
  profile: string;
  account_id: string;
  /** How far back the first ingest reaches, in days. */
  backfill_days: number;
  whatsapp: { group_max: number };
  /** Client allowlist. Unknown clients fail closed. Policy fields are used from M3 on. */
  clients: Record<string, { send_policy: "draft-only" | "confirm" | "autonomous" }>;
  /** LinkedIn account selector passed as --account; null means allman's only account. */
  linkedin: { account: string | null };
}

export const DEFAULT_CONFIG: Config = {
  profile: "ai-house",
  account_id: "default",
  backfill_days: 365,
  whatsapp: { group_max: 8 },
  clients: {
    "claude-code": { send_policy: "confirm" },
    "claude-desktop": { send_policy: "confirm" },
  },
  linkedin: { account: null },
};

export async function loadConfig(p: Paths): Promise<Config> {
  const f = Bun.file(p.configFile);
  if (!(await f.exists())) return DEFAULT_CONFIG;
  const raw = (await f.json()) as Partial<Config>;
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    whatsapp: { ...DEFAULT_CONFIG.whatsapp, ...raw.whatsapp },
    linkedin: { ...DEFAULT_CONFIG.linkedin, ...raw.linkedin },
    clients: raw.clients ?? DEFAULT_CONFIG.clients,
  };
}
