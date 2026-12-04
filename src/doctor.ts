import { type ChatDb, ChatDbUnavailable } from "./chatdb/ChatDb.js"
import { cmd } from "./commands.js"
import { type AccountsResult, hasService, type MessagesSender } from "./messages/MessagesApp.js"
import type { LaunchAgent } from "./system/LaunchAgent.js"

export type CheckStatus = "pass" | "fail" | "warn" | "skip"

export interface CheckResult {
  readonly name: string
  readonly status: CheckStatus
  readonly detail?: string
  /** What to do about it, in plain steps. */
  readonly fix?: ReadonlyArray<string>
}

export interface DoctorDeps {
  readonly platform: NodeJS.Platform
  readonly osVersion: () => Promise<string>
  readonly nodeVersion: string
  /** Path of the node binary (for Full Disk Access of the background service). */
  readonly execPath: string
  readonly fake: boolean
  readonly paired: { readonly workspaceName: string; readonly deviceName: string; readonly hasToken: boolean } | null
  readonly chatDbPath: string
  readonly openChatDb: () => Promise<ChatDb>
  readonly messages: () => Promise<MessagesSender>
  readonly apiBase: string
  readonly fetch: typeof fetch
  readonly launchAgent: LaunchAgent
}

export const MIN_NODE = [22, 13] as const
export const MIN_MACOS = 11

export const nodeVersionOk = (version: string): boolean => {
  const [major = 0, minor = 0] = version.replace(/^v/, "").split(".").map(Number)
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])
}

const fullDiskAccessFix = (execPath: string): ReadonlyArray<string> => [
  "Simline for Mac reads new texts from the Messages database, which macOS protects with Full Disk Access.",
  "Open System Settings → Privacy & Security → Full Disk Access.",
  "Click +, and add the app you run Simline for Mac in (Terminal, iTerm, …). Turn its switch on.",
  `For the background service (the \`install\` command), also add Node.js: in the file picker press ⌘⇧G, paste ${execPath} and click Open.`,
  `Quit and reopen your terminal, then run \`${cmd("doctor")}\` again.`
]

const forwardingFix: ReadonlyArray<string> = [
  "Your iPhone sends and receives texts for your Mac through Text Message Forwarding.",
  "On your iPhone: Settings → Apps → Messages → Text Message Forwarding (iOS 17 and earlier: Settings → Messages → Text Message Forwarding), and turn on this Mac.",
  "Your iPhone and your Mac must be signed in to Messages with the same Apple Account.",
  `Then open Messages on your Mac once, and run \`${cmd("doctor")}\` again.`
]

const automationFix = (fake: boolean): ReadonlyArray<string> => [
  "Simline for Mac sends texts by asking Messages to send them (Automation).",
  "Open System Settings → Privacy & Security → Automation.",
  "Under your terminal app (and under node, for the background service), turn on Messages.",
  fake
    ? "(fake mode: nothing to do)"
    : `If Messages isn't listed, run \`${cmd("doctor")}\` again and click OK when macOS asks whether it may control Messages.`
]

/** The checks `simline-mac doctor` runs, in order. Never throws. */
export const runDoctor = async (deps: DoctorDeps): Promise<ReadonlyArray<CheckResult>> => {
  const results: Array<CheckResult> = []

  // macOS
  if (deps.platform === "darwin") {
    const version = await deps.osVersion().catch(() => "unknown")
    const major = Number(version.split(".")[0])
    results.push(
      Number.isFinite(major) && major >= MIN_MACOS
        ? { name: "macOS 11 or later", status: "pass", detail: `macOS ${version}` }
        : { name: "macOS 11 or later", status: "fail", detail: `macOS ${version}`, fix: ["Update macOS in System Settings → General → Software Update."] }
    )
  } else {
    results.push({
      name: "macOS 11 or later",
      status: deps.fake ? "skip" : "fail",
      detail: deps.fake ? `fake mode on ${deps.platform}` : `this is ${deps.platform}`,
      ...(deps.fake ? {} : { fix: ["Simline for Mac runs on a Mac that is linked to your iPhone."] })
    })
  }

  // Node.js
  results.push(
    nodeVersionOk(deps.nodeVersion)
      ? { name: "Node.js 22.13 or later", status: "pass", detail: `Node.js ${deps.nodeVersion}` }
      : {
          name: "Node.js 22.13 or later",
          status: "fail",
          detail: `Node.js ${deps.nodeVersion}`,
          fix: ["Install the current Node.js LTS from https://nodejs.org, then run Simline for Mac again."]
        }
  )

  // Pairing
  results.push(
    deps.paired?.hasToken
      ? { name: "Paired with a workspace", status: "pass", detail: `${deps.paired.workspaceName} (${deps.paired.deviceName})` }
      : {
          name: "Paired with a workspace",
          status: "fail",
          detail: deps.paired ? "the saved device token is missing" : "not paired yet",
          fix: [`In the Simline dashboard open Devices → Pair device → iPhone (with a Mac), then run \`${cmd("pair <CODE>")}\`.`]
        }
  )

  // Full Disk Access (reading chat.db)
  try {
    const db = await deps.openChatDb()
    db.maxRowId()
    db.close()
    results.push({ name: "Full Disk Access (can read Messages)", status: "pass", detail: deps.chatDbPath })
  } catch (e) {
    if (e instanceof ChatDbUnavailable && e.problem === "missing") {
      results.push({
        name: "Full Disk Access (can read Messages)",
        status: "fail",
        detail: `${deps.chatDbPath} doesn't exist`,
        fix: ["Open Messages on your Mac and sign in with the Apple Account your iPhone uses."]
      })
    } else {
      results.push({
        name: "Full Disk Access (can read Messages)",
        status: "fail",
        detail: e instanceof Error ? e.message : String(e),
        fix: fullDiskAccessFix(deps.execPath)
      })
    }
  }

  // Messages accounts: signed in, SMS forwarding, Automation permission
  let accounts: AccountsResult
  try {
    accounts = await (await deps.messages()).accounts()
  } catch (e) {
    accounts = { ok: false, errorCode: "SCRIPT_ERROR", detail: String(e) }
  }
  if (!accounts.ok) {
    const denied = accounts.errorCode === "AUTOMATION_DENIED"
    results.push({
      name: "Automation permission for Messages",
      status: "fail",
      detail: denied ? "macOS didn't allow controlling Messages" : `${accounts.errorCode}: ${accounts.detail}`,
      fix: denied ? automationFix(deps.fake) : [`Open Messages once, then run \`${cmd("doctor")}\` again.`, ...automationFix(deps.fake)]
    })
    results.push({ name: "Messages is signed in", status: "skip", detail: "needs Automation permission" })
    results.push({ name: "Text Message Forwarding from your iPhone", status: "skip", detail: "needs Automation permission" })
  } else {
    results.push({ name: "Automation permission for Messages", status: "pass" })
    results.push(
      hasService(accounts.accounts, "iMessage")
        ? { name: "Messages is signed in", status: "pass" }
        : {
            name: "Messages is signed in",
            status: "fail",
            detail: "no iMessage account is turned on in Messages",
            fix: ["Open Messages → Settings → iMessage and sign in with the Apple Account your iPhone uses."]
          }
    )
    results.push(
      hasService(accounts.accounts, "SMS")
        ? { name: "Text Message Forwarding from your iPhone", status: "pass", detail: "Messages has an SMS account" }
        : { name: "Text Message Forwarding from your iPhone", status: "fail", detail: "Messages has no SMS account", fix: forwardingFix }
    )
  }

  // Network
  try {
    const r = await deps.fetch(`${deps.apiBase.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(10_000) })
    results.push(
      r.ok
        ? { name: "Simline server reachable", status: "pass", detail: deps.apiBase }
        : { name: "Simline server reachable", status: "fail", detail: `${deps.apiBase} answered HTTP ${r.status}`, fix: ["Try again in a minute."] }
    )
  } catch (e) {
    results.push({
      name: "Simline server reachable",
      status: "fail",
      detail: `${deps.apiBase}: ${e instanceof Error ? e.message : String(e)}`,
      fix: ["Check your Mac's internet connection (and VPN or firewall settings), then try again."]
    })
  }

  // Background service
  const installed = deps.launchAgent.isInstalled()
  const loaded = installed && (await deps.launchAgent.isLoaded().catch(() => false))
  results.push(
    loaded
      ? { name: "Starts when you log in", status: "pass" }
      : {
          name: "Starts when you log in",
          status: "warn",
          detail: installed ? "installed but not running" : "not installed",
          fix: [`Run \`${cmd("install")}\` so Simline for Mac starts at login and restarts if it stops.`]
        }
  )

  return results
}

const MARK: Record<CheckStatus, string> = { pass: "✓", fail: "✗", warn: "!", skip: "-" }

export const formatDoctor = (results: ReadonlyArray<CheckResult>): string => {
  const lines: Array<string> = []
  for (const r of results) {
    lines.push(`${MARK[r.status]} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`)
    if (r.status === "fail" || r.status === "warn") for (const step of r.fix ?? []) lines.push(`    ${step}`)
  }
  const failed = results.filter((r) => r.status === "fail").length
  lines.push("")
  lines.push(failed === 0 ? "Simline for Mac is ready." : `${failed} thing${failed === 1 ? "" : "s"} to fix before Simline for Mac can work.`)
  return lines.join("\n")
}
