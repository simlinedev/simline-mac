import { Schema } from "effect"
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

/** What `pair` saved (the token itself is in the Keychain, or the fallback file). */
export const PairingConfig = Schema.Struct({
  version: Schema.Literal(1),
  deviceId: Schema.String,
  deviceName: Schema.String,
  workspaceName: Schema.String,
  apiBase: Schema.String,
  /** Unix ms; texts received before this are never uploaded. */
  pairedAtMs: Schema.Number,
  tokenStore: Schema.Literals(["keychain", "file"]),
  /** Set when the server answered 401: this Mac was removed from the workspace. */
  revokedAtMs: Schema.optionalKey(Schema.Number)
})
export type PairingConfig = typeof PairingConfig.Type

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(PairingConfig))

export const readConfig = (path: string): PairingConfig | null => {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
    throw e
  }
  return decode(text)
}

/** Owner-only file in an owner-only directory, written atomically. */
export const writePrivateFile = (path: string, contents: string): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, contents, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}

export const writeConfig = (path: string, config: PairingConfig): void =>
  writePrivateFile(path, `${JSON.stringify(config, null, 2)}\n`)

export const removeFile = (path: string): void => rmSync(path, { force: true })
