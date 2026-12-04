import { homedir } from "node:os"
import { join } from "node:path"

export const LAUNCH_AGENT_LABEL = "dev.simline.mac"
export const KEYCHAIN_SERVICE = "dev.simline.mac"

export interface Paths {
  readonly home: string
  /** ~/Library/Application Support/Simline */
  readonly dataDir: string
  readonly configFile: string
  readonly stateFile: string
  /** Written by `run` for `status`. */
  readonly runtimeFile: string
  /** Fallback token file (0600) when the Keychain can't be used. */
  readonly tokenFile: string
  /** Stable copy of the app that the LaunchAgent runs (npx caches are temporary). */
  readonly installedApp: string
  readonly logDir: string
  readonly stdoutLog: string
  readonly stderrLog: string
  readonly launchAgentPlist: string
  readonly chatDb: string
  /** The fake Messages database for `SIMLINE_MAC_FAKE=1`. */
  readonly fakeChatDb: string
}

/**
 * Where everything lives. `SIMLINE_MAC_HOME` replaces the home directory (tests, development
 * on Linux); `SIMLINE_MAC_CHAT_DB` points at another Messages database.
 */
export const resolvePaths = (env: NodeJS.ProcessEnv = process.env): Paths => {
  const home = env.SIMLINE_MAC_HOME ?? homedir()
  const dataDir = join(home, "Library", "Application Support", "Simline")
  const logDir = join(home, "Library", "Logs", "Simline")
  return {
    home,
    dataDir,
    configFile: join(dataDir, "config.json"),
    stateFile: join(dataDir, "state.json"),
    runtimeFile: join(dataDir, "runtime.json"),
    tokenFile: join(dataDir, "device-token"),
    installedApp: join(dataDir, "app", "simline-mac.mjs"),
    logDir,
    stdoutLog: join(logDir, "simline-mac.log"),
    stderrLog: join(logDir, "simline-mac.error.log"),
    launchAgentPlist: join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`),
    chatDb: env.SIMLINE_MAC_CHAT_DB ?? join(home, "Library", "Messages", "chat.db"),
    fakeChatDb: env.SIMLINE_MAC_CHAT_DB ?? join(dataDir, "fake-chat.db")
  }
}
