import { existsSync, rmSync } from "node:fs"
import { parseArgs } from "node:util"
import type { ChatDb } from "./chatdb/ChatDb.js"
import type { FixtureChatDb } from "./chatdb/fixture.js"
import { cmd, DOWNLOAD_BASE, packageUrl, updateCommandFor } from "./commands.js"
import { formatDoctor, runDoctor } from "./doctor.js"
import { FileStateStore } from "./engine/state.js"
import type { MessagesSender } from "./messages/MessagesApp.js"
import { claimPairingCode, DEFAULT_API_BASE, normalizePairingCode, PairingFailed } from "./pairing.js"
import { readRuntimeStatus, ReopeningChatDb, Runtime } from "./runtime.js"
import { type PairingConfig, readConfig, removeFile, writeConfig } from "./system/config.js"
import type { Exec } from "./system/exec.js"
import { type Keychain, storeToken } from "./system/Keychain.js"
import { installAppCopy, type LaunchAgent } from "./system/LaunchAgent.js"
import type { Paths } from "./system/paths.js"
import type { SystemInfo } from "./system/SystemInfo.js"
import { versionNameOf } from "./protocol.js"
import {
  EXIT_UPDATE_REQUIRED,
  fetchMacPolicy,
  LAUNCHD_UPDATE_WAIT_MS,
  type UpdateInfo,
  underLaunchAgent,
  updateRequiredLines
} from "./updates.js"
import { APP_VERSION, APP_VERSION_CODE } from "./version.js"

/** Everything the commands touch, so tests and fake mode can swap the macOS parts. */
export interface Context {
  readonly env: NodeJS.ProcessEnv
  readonly paths: Paths
  /** `SIMLINE_MAC_FAKE=1`: fake Messages and fixture chat.db, file token store, no launchctl. */
  readonly fake: boolean
  readonly exec: Exec
  readonly out: (line: string) => void
  readonly err: (line: string) => void
  /** Token stores in order of preference (Keychain, then the 0600 file). */
  readonly keychains: ReadonlyArray<Keychain>
  readonly launchAgent: LaunchAgent
  readonly system: SystemInfo
  readonly messages: () => Promise<MessagesSender>
  readonly openChatDb: () => Promise<ChatDb>
  /** Fake mode only: the writable fixture behind `openChatDb`. */
  readonly fixture: (() => Promise<FixtureChatDb>) | null
  readonly fetch: typeof fetch
  readonly platform: NodeJS.Platform
  readonly nodeVersion: string
  readonly execPath: string
  /** The running bundle (copied by `install`); null when running from source. */
  readonly appScript: string | null
  /** Waits for Ctrl-C / SIGTERM in `run`. */
  readonly onShutdown: (stop: () => Promise<void>) => void
  readonly log: (message: string) => void
  /** Waits (the LaunchAgent pause before exiting on "update required"); tests replace it. */
  readonly sleep?: (ms: number) => Promise<void>
}

const HELP = `Simline for Mac ${APP_VERSION}
Send and receive your iPhone's texts through Messages on your Mac.

Usage: npx -y ${packageUrl()} <command> [options]
       (a given version: ${DOWNLOAD_BASE}/simline-mac-<version>.tgz)

Commands:
  pair <CODE>     Pair this Mac with your Simline workspace (code from Devices → Pair device)
  run             Run in the foreground (Ctrl-C to stop). Exits with 3 when the server
                  needs a newer version (it prints the command that updates it)
  install         Start Simline for Mac when you log in, and restart it if it stops
  uninstall       Stop starting it at login
  status          Show pairing, connection and queue
  doctor          Check permissions and settings, with how to fix them
  unpair          Remove this Mac's pairing and saved data

Options:
  --api <url>     Simline server (default ${DEFAULT_API_BASE}; or SIMLINE_API)
  -h, --help      Show this help
  -v, --version   Show the version
`

const FAKE_HELP = `
Fake mode (SIMLINE_MAC_FAKE=1):
  fake-inbound <from> <text> [--imessage] [--text-column]
                  Add a received text to the fake Messages database
`

const tokenAccount = (config: Pick<PairingConfig, "deviceId">) => config.deviceId

const apiBaseFor = (ctx: Context, flag: string | undefined, config: PairingConfig | null): string =>
  (flag ?? ctx.env.SIMLINE_API ?? config?.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "")

const loadToken = async (ctx: Context, config: PairingConfig): Promise<string | null> => {
  const preferred = ctx.keychains.filter((k) => k.kind === config.tokenStore)
  for (const store of [...preferred, ...ctx.keychains.filter((k) => k.kind !== config.tokenStore)]) {
    const token = await store.get(tokenAccount(config)).catch(() => null)
    if (token) return token
  }
  return null
}

const readConfigSafe = (ctx: Context): PairingConfig | null => {
  try {
    return readConfig(ctx.paths.configFile)
  } catch (e) {
    ctx.err(`Couldn't read ${ctx.paths.configFile}: ${String(e)}`)
    return null
  }
}

// ── pair ─────────────────────────────────────────────────────────────────────

const pair = async (ctx: Context, input: string | undefined, apiFlag: string | undefined): Promise<number> => {
  const existing = readConfigSafe(ctx)
  if (existing && !existing.revokedAtMs) {
    ctx.err(`This Mac is already paired with ${existing.workspaceName}. Run \`${cmd("unpair")}\` first to pair it again.`)
    return 1
  }
  const code = input ? normalizePairingCode(input) : null
  if (!code) {
    ctx.err(`Enter the 6-character code from Devices → Pair device in the Simline dashboard, e.g. \`${cmd("pair KQ74XM")}\`.`)
    return 1
  }
  const apiBase = apiBaseFor(ctx, apiFlag, null)
  const [model, osVersion] = await Promise.all([ctx.system.modelName(), ctx.system.osVersion()])
  let response
  try {
    response = await claimPairingCode(
      apiBase,
      {
        code,
        device: {
          model,
          manufacturer: "Apple",
          platform: "macos",
          osVersion,
          appVersion: APP_VERSION,
          appVersionCode: APP_VERSION_CODE
        }
      },
      ctx.fetch
    )
  } catch (e) {
    ctx.err(e instanceof PairingFailed ? e.message : `Pairing failed: ${String(e)}`)
    return 1
  }
  const store = await storeToken(ctx.keychains, response.deviceId, response.deviceToken)
  if (!store) {
    ctx.err("Paired, but couldn't save the device token anywhere. Check that your home folder is writable and try again.")
    return 1
  }
  const pairedAtMs = Date.now()
  writeConfig(ctx.paths.configFile, {
    version: 1,
    deviceId: response.deviceId,
    deviceName: response.deviceName,
    workspaceName: response.workspaceName,
    apiBase,
    pairedAtMs,
    tokenStore: store
  })
  // A fresh pairing starts with an empty queue and reads only texts that arrive from now on.
  removeFile(ctx.paths.stateFile)
  removeFile(ctx.paths.runtimeFile)

  ctx.out(`Paired with ${response.workspaceName} as “${response.deviceName}”.`)
  ctx.out(store === "keychain" ? "The device token is in your login Keychain." : `The device token is saved in ${ctx.paths.tokenFile} (only you can read it).`)
  ctx.out("Only texts that arrive from now on are shared; your Messages history stays on your Mac.")
  ctx.out("")
  ctx.out("Next, in this window:")
  ctx.out("  Check permissions (Full Disk Access, Automation, Text Message Forwarding):")
  ctx.out(`    ${cmd("doctor")}`)
  ctx.out("  Keep it running in the background, starting at login:")
  ctx.out(`    ${cmd("install")}`)
  ctx.out("  Or run it in this window instead:")
  ctx.out(`    ${cmd("run")}`)
  return 0
}

// ── run ──────────────────────────────────────────────────────────────────────

const run = async (ctx: Context, apiFlag: string | undefined): Promise<number> => {
  const config = readConfigSafe(ctx)
  if (!config) {
    ctx.err(`This Mac isn't paired yet. Run \`${cmd("pair <CODE>")}\` first.`)
    return 1
  }
  if (config.revokedAtMs) {
    ctx.err(`This Mac was removed from its workspace. Pair it again: \`${cmd("unpair")}\`, then \`${cmd("pair <CODE>")}\`.`)
    return 0 // a clean exit: the LaunchAgent must not restart it
  }
  const token = await loadToken(ctx, config)
  if (!token) {
    ctx.err(`The saved device token is missing. Run \`${cmd("unpair")}\`, then pair this Mac again.`)
    return 1
  }
  const apiBase = apiBaseFor(ctx, apiFlag, config)
  // Issue #69: don't even connect when the server no longer supports this version.
  const policy = await fetchMacPolicy(apiBase, ctx.fetch)
  if (policy && APP_VERSION_CODE < policy.minSupportedVersionCode) {
    return updateRequiredExit(ctx, {
      minVersionCode: policy.minSupportedVersionCode,
      latestVersionCode: policy.latestVersionCode,
      updateCommand: policy.updateCommand,
      message: policy.message
    })
  }
  if (policy && APP_VERSION_CODE < policy.recommendedVersionCode && policy.latestVersionCode > APP_VERSION_CODE) {
    ctx.log(
      `Simline for Mac ${versionNameOf(policy.latestVersionCode)} is available (this is ${APP_VERSION}). Update: ${policy.updateCommand ?? updateCommandFor(policy.latestVersionCode)}`
    )
  }
  const runtime = new Runtime({
    config,
    apiBase,
    token,
    store: new FileStateStore(ctx.paths.stateFile, ctx.log),
    sender: await ctx.messages(),
    chatDb: new ReopeningChatDb(ctx.openChatDb),
    system: ctx.system,
    runtimeFile: ctx.paths.runtimeFile,
    log: ctx.log
  })
  ctx.log(`Simline for Mac ${APP_VERSION}${ctx.fake ? " (fake Messages)" : ""}: ${config.workspaceName} / ${config.deviceName}, server ${apiBase}`)
  ctx.onShutdown(() => runtime.stop())
  await runtime.start()
  const reason = await runtime.exited
  if (reason === "unauthorized") {
    writeConfig(ctx.paths.configFile, { ...config, revokedAtMs: Date.now() })
    return 0
  }
  if (reason === "update_required") {
    const frame = runtime.updateRequired
    return updateRequiredExit(ctx, {
      minVersionCode: frame?.minVersionCode ?? policy?.minSupportedVersionCode ?? APP_VERSION_CODE + 1,
      latestVersionCode: frame?.latestVersionCode ?? policy?.latestVersionCode,
      updateCommand: frame?.updateCommand ?? policy?.updateCommand,
      message: frame?.message ?? policy?.message
    })
  }
  return 0
}

/**
 * Prints how to update and exits with {@link EXIT_UPDATE_REQUIRED} instead of reconnecting.
 * Under the LaunchAgent (which restarts a non-zero exit) it first waits an hour, so the job
 * re-checks hourly instead of every ThrottleInterval; installing the update replaces it.
 */
const updateRequiredExit = async (ctx: Context, info: UpdateInfo): Promise<number> => {
  for (const line of updateRequiredLines(info)) ctx.err(line)
  if (underLaunchAgent(ctx.env)) {
    ctx.log("Started at login: checking again in an hour (or as soon as the update is installed).")
    await (ctx.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(LAUNCHD_UPDATE_WAIT_MS)
  }
  return EXIT_UPDATE_REQUIRED
}

// ── install / uninstall ──────────────────────────────────────────────────────

const install = async (ctx: Context): Promise<number> => {
  const config = readConfigSafe(ctx)
  if (!config) {
    ctx.err(`Pair this Mac first: \`${cmd("pair <CODE>")}\`.`)
    return 1
  }
  if (!ctx.appScript) {
    ctx.err(`\`install\` works from the built package (${packageUrl()}; run \`pnpm build\` first when developing).`)
    return 1
  }
  installAppCopy(ctx.appScript, ctx.paths.installedApp)
  const env: Record<string, string> = {}
  if (ctx.fake) {
    env.SIMLINE_MAC_FAKE = "1"
    if (ctx.env.SIMLINE_MAC_HOME) env.SIMLINE_MAC_HOME = ctx.env.SIMLINE_MAC_HOME
  }
  if (ctx.env.SIMLINE_MAC_CHAT_DB) env.SIMLINE_MAC_CHAT_DB = ctx.env.SIMLINE_MAC_CHAT_DB
  try {
    await ctx.launchAgent.install({
      node: ctx.execPath,
      script: ctx.paths.installedApp,
      stdoutLog: ctx.paths.stdoutLog,
      stderrLog: ctx.paths.stderrLog,
      env
    })
  } catch (e) {
    ctx.err(`Couldn't start the background service: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
  ctx.out(`Simline for Mac ${APP_VERSION} now starts when you log in and restarts if it stops.`)
  ctx.out(`Installed:  ${ctx.paths.installedApp}`)
  ctx.out(`Started as: ${ctx.execPath} ${ctx.paths.installedApp} run`)
  ctx.out(`Logs:       ${ctx.paths.stdoutLog}`)
  ctx.out("")
  ctx.out("The background service runs with Node.js, which needs its own Full Disk Access to read Messages:")
  ctx.out(`  System Settings → Privacy & Security → Full Disk Access → + → ⌘⇧G → ${ctx.execPath}`)
  ctx.out(`If you later update or move Node.js, run \`${cmd("install")}\` again.`)
  return 0
}

const uninstall = async (ctx: Context): Promise<number> => {
  await ctx.launchAgent.uninstall()
  rmSync(ctx.paths.installedApp, { force: true })
  ctx.out(`Simline for Mac no longer starts at login. Your pairing is kept; \`${cmd("run")}\` still works.`)
  return 0
}

// ── status ───────────────────────────────────────────────────────────────────

const ago = (ms: number): string => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`
}

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

const status = async (ctx: Context, apiFlag: string | undefined): Promise<number> => {
  const config = readConfigSafe(ctx)
  if (!config) {
    ctx.out(`Not paired. Run \`${cmd("pair <CODE>")}\`.`)
    return 1
  }
  const token = await loadToken(ctx, config)
  ctx.out(`Simline for Mac ${APP_VERSION}`)
  ctx.out(`Workspace:   ${config.workspaceName}`)
  ctx.out(`This Mac:    ${config.deviceName} (${config.deviceId}), paired ${new Date(config.pairedAtMs).toLocaleString()}`)
  ctx.out(`Server:      ${apiBaseFor(ctx, apiFlag, config)}`)
  ctx.out(`Token:       ${token ? (config.tokenStore === "keychain" ? "in your login Keychain" : `in ${ctx.paths.tokenFile}`) : "MISSING — pair again"}`)
  if (config.revokedAtMs) ctx.out(`             removed from the workspace ${ago(config.revokedAtMs)}; pair again`)
  const installed = ctx.launchAgent.isInstalled()
  const loaded = installed && (await ctx.launchAgent.isLoaded().catch(() => false))
  ctx.out(`At login:    ${loaded ? "yes (running in the background)" : installed ? "installed, not running" : `no (\`${cmd("install")}\`)`}`)
  const rt = readRuntimeStatus(ctx.paths.runtimeFile)
  if (!rt || !processAlive(rt.pid)) {
    ctx.out("Running:     no")
    return 0
  }
  // npx keeps using a URL it has run before, so the update names the newest version.
  const policy = rt.link === "update_required" ? await fetchMacPolicy(apiBaseFor(ctx, apiFlag, config), ctx.fetch) : null
  const link =
    rt.link === "connected"
      ? `connected${rt.lastConnectedAtMs ? ` since ${ago(rt.lastConnectedAtMs)}` : ""}`
      : rt.link === "update_required"
        ? `stopped: update required (${policy?.updateCommand ?? updateCommandFor(policy?.latestVersionCode)})`
        : rt.link === "disconnected" && rt.retryAtMs
        ? `reconnecting in ${Math.max(0, Math.round((rt.retryAtMs - Date.now()) / 1000))}s`
        : rt.link
  ctx.out(`Running:     yes (pid ${rt.pid}, started ${ago(rt.startedAtMs)})`)
  ctx.out(`Connection:  ${link}`)
  ctx.out(`Messages:    ${rt.messages === "ok" ? "readable" : rt.messages === "permission" ? `no Full Disk Access (\`${cmd("doctor")}\`)` : rt.messages}`)
  ctx.out(`Queue:       ${rt.queueDepth} to send, ${rt.unackedInbound} received not yet confirmed (updated ${ago(rt.updatedAtMs)})`)
  return 0
}

// ── doctor ───────────────────────────────────────────────────────────────────

const doctor = async (ctx: Context, apiFlag: string | undefined): Promise<number> => {
  const config = readConfigSafe(ctx)
  const results = await runDoctor({
    platform: ctx.platform,
    osVersion: () => ctx.system.osVersion(),
    nodeVersion: ctx.nodeVersion,
    execPath: ctx.execPath,
    fake: ctx.fake,
    paired: config
      ? { workspaceName: config.workspaceName, deviceName: config.deviceName, hasToken: (await loadToken(ctx, config)) !== null && !config.revokedAtMs }
      : null,
    chatDbPath: ctx.fake ? ctx.paths.fakeChatDb : ctx.paths.chatDb,
    openChatDb: ctx.openChatDb,
    messages: ctx.messages,
    apiBase: apiBaseFor(ctx, apiFlag, config),
    fetch: ctx.fetch,
    launchAgent: ctx.launchAgent
  })
  ctx.out(formatDoctor(results))
  return results.some((r) => r.status === "fail") ? 1 : 0
}

// ── unpair ───────────────────────────────────────────────────────────────────

const unpair = async (ctx: Context): Promise<number> => {
  const config = readConfigSafe(ctx)
  await ctx.launchAgent.uninstall().catch(() => {})
  rmSync(ctx.paths.installedApp, { force: true })
  if (config) for (const store of ctx.keychains) await store.delete(tokenAccount(config)).catch(() => {})
  for (const file of [ctx.paths.configFile, ctx.paths.stateFile, ctx.paths.runtimeFile, ctx.paths.tokenFile]) removeFile(file)
  if (!config) {
    ctx.out("This Mac wasn't paired. Nothing to remove.")
    return 0
  }
  ctx.out(`This Mac is no longer paired with ${config.workspaceName}; its token and queue are deleted.`)
  ctx.out("Also remove it under Devices in the Simline dashboard, so its access is revoked on the server too.")
  return 0
}

// ── fake-inbound ─────────────────────────────────────────────────────────────

const fakeInbound = async (ctx: Context, from: string | undefined, text: string | undefined, imessage: boolean, textColumn: boolean) => {
  if (!ctx.fixture) {
    ctx.err("fake-inbound only works with SIMLINE_MAC_FAKE=1.")
    return 1
  }
  if (!from || text === undefined) {
    ctx.err("Usage: simline-mac fake-inbound <from> <text> [--imessage] [--text-column]")
    return 1
  }
  const db = await ctx.fixture()
  const rowId = db.insert({ handle: from, service: imessage ? "iMessage" : "SMS", text, attributedOnly: !textColumn })
  db.close()
  ctx.out(`Added received text (ROWID ${rowId}) to ${db.path}`)
  return 0
}

// ── main ─────────────────────────────────────────────────────────────────────

export const main = async (argv: ReadonlyArray<string>, ctx: Context): Promise<number> => {
  let parsed
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        api: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        imessage: { type: "boolean" },
        "text-column": { type: "boolean" }
      }
    })
  } catch (e) {
    ctx.err(`${e instanceof Error ? e.message : String(e)}\n\n${HELP}`)
    return 2
  }
  const { values, positionals } = parsed
  const [command, ...rest] = positionals
  if (values.version) {
    ctx.out(APP_VERSION)
    return 0
  }
  if (values.help || !command || command === "help") {
    ctx.out(HELP + (ctx.fake ? FAKE_HELP : ""))
    return command || values.help ? 0 : 2
  }
  if (ctx.fake && !existsSync(ctx.paths.dataDir)) ctx.log(`Fake mode: data in ${ctx.paths.dataDir}`)
  switch (command) {
    case "pair":
      return pair(ctx, rest[0], values.api)
    case "run":
      return run(ctx, values.api)
    case "install":
      return install(ctx)
    case "uninstall":
      return uninstall(ctx)
    case "status":
      return status(ctx, values.api)
    case "doctor":
      return doctor(ctx, values.api)
    case "unpair":
      return unpair(ctx)
    case "fake-inbound":
      return fakeInbound(ctx, rest[0], rest[1], values.imessage === true, values["text-column"] === true)
    default:
      ctx.err(`Unknown command: ${command}\n\n${HELP}`)
      return 2
  }
}
