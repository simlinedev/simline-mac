/**
 * App updates (issue #69): the server's version policy (`GET /v1/app/version`) and what
 * `simline-mac run` does when this version is too old.
 */
import { Schema } from "effect"
import { cmd, updateCommandFor } from "./commands.js"
import { AppVersionPolicy, versionNameOf } from "./protocol.js"
import { LAUNCH_AGENT_LABEL } from "./system/paths.js"
import { APP_VERSION } from "./version.js"

/** `run` exits with this when the server refuses this version. */
export const EXIT_UPDATE_REQUIRED = 3

/**
 * Under the LaunchAgent (KeepAlive restarts a non-zero exit, at most every ThrottleInterval =
 * 10 s), `run` waits this long before exiting, so an outdated copy checks the server about once
 * an hour instead of hot-looping. `simline-mac install` (the update) replaces it right away.
 */
export const LAUNCHD_UPDATE_WAIT_MS = 60 * 60_000

const decodePolicy = Schema.decodeUnknownSync(AppVersionPolicy)

/** The policy for Macs, or null when the server can't be asked (offline, older server). */
export const fetchMacPolicy = async (apiBase: string, fetchImpl: typeof fetch, timeoutMs = 5_000) => {
  try {
    const res = await fetchImpl(`${apiBase}/v1/app/version`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    return decodePolicy(await res.json()).macos
  } catch {
    return null
  }
}

export interface UpdateInfo {
  readonly minVersionCode: number
  readonly latestVersionCode?: number | undefined
  readonly updateCommand?: string | undefined
  readonly message?: string | undefined
}

/** What `run` prints when the server refuses this version. */
export const updateRequiredLines = (info: UpdateInfo): Array<string> => {
  const known = info.latestVersionCode !== undefined && info.latestVersionCode > 0
  const latest = known ? ` (latest: ${versionNameOf(info.latestVersionCode ?? 0)})` : ""
  return [
    `This version of Simline for Mac (${APP_VERSION}) is no longer supported: the server needs ${versionNameOf(info.minVersionCode)} or later${latest}.`,
    ...(info.message ? [info.message] : []),
    "Texts for your iPhone wait on the server until you update. Update and restart the background service with:",
    `  ${info.updateCommand ?? updateCommandFor(info.latestVersionCode)}`,
    `(Running it in a terminal instead? Use \`${cmd("run", known ? versionNameOf(info.latestVersionCode ?? 0) : undefined)}\`.)`
  ]
}

/** Started by the LaunchAgent (launchd sets XPC_SERVICE_NAME to the job's label). */
export const underLaunchAgent = (env: NodeJS.ProcessEnv): boolean => env.XPC_SERVICE_NAME === LAUNCH_AGENT_LABEL
