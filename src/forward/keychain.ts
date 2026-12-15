/**
 * The forwarding token, kept in the login Keychain through /usr/bin/security (never in config.json, never logged).
 * Writes go through `security -i` on stdin, with the token hex-encoded (`-X`), so the token is never an argv element
 * another process could see in `ps`, and no character in it can change security's own command line. Reads print only
 * to our own pipe. The item is created by `security` itself, so the daemon reads it back through the same tool
 * without a Keychain prompt.
 */
import { createHash } from "node:crypto";

export const KEYCHAIN_SERVICE = "Switchboard forwarding";
export const KEYCHAIN_ACCOUNT = "token";

/** The token is opaque. It goes in an HTTP header, so: printable ASCII without spaces, 1 to 4096 characters. */
export const TOKEN_RE = /^[\x21-\x7e]{1,4096}$/;

export interface TokenStore {
  get(): string | null;
  set(token: string): void;
  clear(): void;
}

/** A short fingerprint, so state can remember which token was refused without holding the token. */
export function tokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

export class KeychainTokenStore implements TokenStore {
  constructor(private security: string) {}

  get(): string | null {
    const r = Bun.spawnSync(
      [this.security, "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
      { env: { ...process.env }, stdout: "pipe", stderr: "ignore" },
    );
    if (r.exitCode !== 0) return null;
    const t = r.stdout.toString().trim();
    return TOKEN_RE.test(t) ? t : null;
  }

  set(token: string): void {
    if (!TOKEN_RE.test(token)) throw new Error("The token must be 1 to 4096 printable characters, without spaces.");
    const hex = Buffer.from(token, "utf8").toString("hex");
    const r = Bun.spawnSync([this.security, "-i"], {
      env: { ...process.env },
      stdin: Buffer.from(
        `add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a ${KEYCHAIN_ACCOUNT} -l "${KEYCHAIN_SERVICE}" -X ${hex}\n`,
      ),
      stdout: "ignore",
      stderr: "ignore",
    });
    if (r.exitCode !== 0 || this.get() !== token) throw new Error("Couldn't save the token in the login Keychain.");
  }

  clear(): void {
    Bun.spawnSync([this.security, "delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT], {
      env: { ...process.env },
      stdout: "ignore",
      stderr: "ignore",
    });
  }
}
