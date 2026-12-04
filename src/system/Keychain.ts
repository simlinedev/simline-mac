import { readFileSync } from "node:fs"
import { removeFile, writePrivateFile } from "./config.js"
import type { Exec } from "./exec.js"
import { KEYCHAIN_SERVICE } from "./paths.js"

/** Where the device token is kept. */
export interface Keychain {
  readonly kind: "keychain" | "file"
  /** Returns false when this store can't be used (the caller falls back). */
  set(account: string, secret: string): Promise<boolean>
  get(account: string): Promise<string | null>
  delete(account: string): Promise<void>
}

/**
 * The login Keychain through `/usr/bin/security`: a generic password, service
 * `dev.simline.mac`, account = device id. Reading it back through the same tool means
 * macOS never asks for permission (the item trusts `security`).
 */
export class MacKeychain implements Keychain {
  readonly kind = "keychain" as const
  constructor(
    private readonly exec: Exec,
    private readonly security = "/usr/bin/security"
  ) {}

  async set(account: string, secret: string): Promise<boolean> {
    const r = await this.exec(this.security, ["add-generic-password", "-a", account, "-s", KEYCHAIN_SERVICE, "-l", "Simline for Mac", "-w", secret, "-U"])
    return r.code === 0
  }

  async get(account: string): Promise<string | null> {
    const r = await this.exec(this.security, ["find-generic-password", "-a", account, "-s", KEYCHAIN_SERVICE, "-w"])
    if (r.code !== 0) return null
    const value = r.stdout.replace(/\n$/, "")
    return value.length > 0 ? value : null
  }

  async delete(account: string): Promise<void> {
    await this.exec(this.security, ["delete-generic-password", "-a", account, "-s", KEYCHAIN_SERVICE])
  }
}

/** Fallback: a 0600 file in ~/Library/Application Support/Simline (0700). */
export class FileKeychain implements Keychain {
  readonly kind = "file" as const
  constructor(private readonly path: string) {}

  async set(_account: string, secret: string): Promise<boolean> {
    writePrivateFile(this.path, secret)
    return true
  }

  async get(_account: string): Promise<string | null> {
    try {
      const value = readFileSync(this.path, "utf8").trim()
      return value.length > 0 ? value : null
    } catch {
      return null
    }
  }

  async delete(_account: string): Promise<void> {
    removeFile(this.path)
  }
}

/** Saves to the Keychain, else the file; returns which one holds it. */
export const storeToken = async (
  stores: ReadonlyArray<Keychain>,
  account: string,
  secret: string
): Promise<Keychain["kind"] | null> => {
  for (const store of stores) {
    try {
      if (await store.set(account, secret)) return store.kind
    } catch {
      // try the next one
    }
  }
  return null
}
