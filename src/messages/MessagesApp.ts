import type { FixtureChatDb } from "../chatdb/fixture.js"
import type { Exec } from "../system/exec.js"
import { accountsScript, mapSendFailure, type MessagesService, osascriptArgs, sendArgs } from "./applescript.js"

export type SendOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly errorCode: string; readonly uncertain: boolean }

export interface MessagesAccount {
  /** "SMS", "iMessage", or another service type Messages reports. */
  readonly service: string
  readonly enabled: boolean
  /** e.g. "connected", "disconnected". */
  readonly status: string
}

export type AccountsResult =
  | { readonly ok: true; readonly accounts: ReadonlyArray<MessagesAccount> }
  | { readonly ok: false; readonly errorCode: string; readonly detail: string }

/** The Messages app, driven by AppleScript. */
export interface MessagesSender {
  /** Hands one text to Messages. `ok` means Messages accepted it; chat.db says whether it went out. */
  send(request: { readonly to: string; readonly body: string; readonly service: MessagesService }): Promise<SendOutcome>
  accounts(): Promise<AccountsResult>
}

const SEND_TIMEOUT_MS = 30_000
/** The first run may wait on macOS asking the user to allow controlling Messages. */
const ACCOUNTS_TIMEOUT_MS = 120_000

/** `osascript` on a real Mac. */
export class OsascriptMessages implements MessagesSender {
  constructor(
    private readonly exec: Exec,
    private readonly osascript = "/usr/bin/osascript"
  ) {}

  async send(request: { readonly to: string; readonly body: string; readonly service: MessagesService }): Promise<SendOutcome> {
    const result = await this.exec(this.osascript, sendArgs(request.service, request.to, request.body), {
      timeoutMs: SEND_TIMEOUT_MS
    })
    if (result.code === 0) return { ok: true }
    return { ok: false, ...mapSendFailure(request.service, result) }
  }

  async accounts(): Promise<AccountsResult> {
    const result = await this.exec(this.osascript, osascriptArgs(accountsScript), { timeoutMs: ACCOUNTS_TIMEOUT_MS })
    if (result.code !== 0) {
      const failure = mapSendFailure("iMessage", result)
      return { ok: false, errorCode: failure.errorCode, detail: (result.stderr || result.spawnError || "").trim() }
    }
    return { ok: true, accounts: parseAccounts(result.stdout) }
  }
}

/** Parses [accountsScript] output. */
export const parseAccounts = (stdout: string): ReadonlyArray<MessagesAccount> =>
  stdout
    .split(/\r?\n/)
    .map((line) => line.split("\t"))
    .filter((cols) => cols.length >= 2 && (cols[0] ?? "").trim() !== "")
    .map(([service = "", enabled = "", status = ""]) => ({
      service: service.trim(),
      enabled: enabled.trim().toLowerCase() === "true",
      status: status.trim()
    }))

export const hasService = (accounts: ReadonlyArray<MessagesAccount>, service: MessagesService): boolean =>
  accounts.some((a) => a.service.toLowerCase() === service.toLowerCase() && a.enabled)

/**
 * `SIMLINE_MAC_FAKE=1`: "sends" by writing the outgoing row into a fixture chat.db, like
 * Messages does, so the rest of the app (chat.db outcome watching) runs unchanged.
 */
export class FakeMessages implements MessagesSender {
  constructor(
    private readonly db: FixtureChatDb,
    private readonly options: {
      /** Messages error code for sent rows (0 = sent fine). */
      readonly rowError?: number
      /** Services that have no account (script fails like on a Mac without forwarding). */
      readonly missing?: ReadonlyArray<MessagesService>
    } = {}
  ) {}

  readonly sent: Array<{ readonly to: string; readonly body: string; readonly service: MessagesService }> = []

  async send(request: { readonly to: string; readonly body: string; readonly service: MessagesService }): Promise<SendOutcome> {
    if (this.options.missing?.includes(request.service)) {
      return { ok: false, errorCode: request.service === "SMS" ? "NO_SMS_ACCOUNT" : "NO_IMESSAGE_ACCOUNT", uncertain: false }
    }
    this.sent.push(request)
    const error = this.options.rowError ?? 0
    this.db.insert({
      handle: request.to,
      service: request.service,
      text: request.body,
      attributedOnly: true,
      isFromMe: true,
      error,
      isSent: error === 0
    })
    return { ok: true }
  }

  async accounts(): Promise<AccountsResult> {
    const all: ReadonlyArray<MessagesService> = ["iMessage", "SMS"]
    return {
      ok: true,
      accounts: all
        .filter((s) => !this.options.missing?.includes(s))
        .map((service) => ({ service, enabled: true, status: "connected" }))
    }
  }
}
