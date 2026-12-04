/**
 * `simline-mac` entry point: wires the real macOS pieces (or the fakes, with
 * SIMLINE_MAC_FAKE=1) into the commands in cli.ts.
 */
import { mkdirSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { SqliteChatDb } from "./chatdb/ChatDb.js"
import { FixtureChatDb } from "./chatdb/fixture.js"
import { type Context, main } from "./cli.js"
import { MIN_NODE, nodeVersionOk } from "./doctor.js"
import { FakeMessages, OsascriptMessages } from "./messages/MessagesApp.js"
import { nodeExec } from "./system/exec.js"
import { FileKeychain, MacKeychain } from "./system/Keychain.js"
import { FakeLaunchAgent, LaunchctlAgent } from "./system/LaunchAgent.js"
import { resolvePaths } from "./system/paths.js"
import { FakeSystemInfo, MacSystemInfo } from "./system/SystemInfo.js"

// node:sqlite prints an "experimental" warning on first use; it is stable enough for reading.
const emitWarning = process.emitWarning.bind(process)
process.emitWarning = ((warning: string | Error, ...rest: Array<never>) => {
  if (String(warning instanceof Error ? warning.message : warning).includes("SQLite is an experimental feature")) return
  emitWarning(warning, ...rest)
}) as typeof process.emitWarning

if (!nodeVersionOk(process.versions.node)) {
  process.stderr.write(
    `Simline for Mac needs Node.js ${MIN_NODE.join(".")} or later (this is ${process.versions.node}). Install the current LTS from https://nodejs.org.\n`
  )
  process.exit(1)
}

const env = process.env
const fake = env.SIMLINE_MAC_FAKE === "1"
const paths = resolvePaths(env)
mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 })

const appScript = (() => {
  try {
    const self = realpathSync(fileURLToPath(import.meta.url))
    return self.endsWith(".mjs") ? self : null // a bundle, not src/main.ts
  } catch {
    return null
  }
})()

let fixture: Promise<FixtureChatDb> | null = null
const fakeDb = () => (fixture ??= FixtureChatDb.create(paths.fakeChatDb))

const log = (message: string) => process.stdout.write(`${new Date().toISOString()} ${message}\n`)

const ctx: Context = {
  env,
  paths,
  fake,
  exec: nodeExec,
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  keychains: fake || process.platform !== "darwin" ? [new FileKeychain(paths.tokenFile)] : [new MacKeychain(nodeExec), new FileKeychain(paths.tokenFile)],
  launchAgent: fake ? new FakeLaunchAgent(paths) : new LaunchctlAgent(nodeExec, paths),
  system: fake ? new FakeSystemInfo() : new MacSystemInfo(nodeExec),
  messages: async () =>
    fake
      ? new FakeMessages(await fakeDb(), {
          ...(env.SIMLINE_MAC_FAKE_ERROR ? { rowError: Number(env.SIMLINE_MAC_FAKE_ERROR) } : {}),
          ...(env.SIMLINE_MAC_FAKE_NO_SMS === "1" ? { missing: ["SMS" as const] } : {})
        })
      : new OsascriptMessages(nodeExec),
  openChatDb: async () => {
    if (fake) await fakeDb() // make sure the fixture exists
    return SqliteChatDb.open(fake ? paths.fakeChatDb : paths.chatDb)
  },
  fixture: fake ? () => FixtureChatDb.create(paths.fakeChatDb) : null,
  fetch: globalThis.fetch,
  platform: process.platform,
  nodeVersion: process.versions.node,
  execPath: process.execPath,
  appScript,
  onShutdown: (stop) => {
    let stopping = false
    const handler = () => {
      if (stopping) process.exit(130)
      stopping = true
      void stop()
    }
    process.on("SIGINT", handler)
    process.on("SIGTERM", handler)
  },
  log
}

main(process.argv.slice(2), ctx).then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`Simline for Mac stopped unexpectedly: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`)
    process.exit(1)
  }
)
