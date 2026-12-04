/**
 * How people get and run Simline for Mac: it's published on npm as `@simline/mac`, and `npx`
 * runs it. `@latest` always resolves to the newest release; an update names its version
 * (`@simline/mac@0.2.0`) so the command is exact and repeatable.
 */
import { versionNameOf } from "./protocol.js"

export const PACKAGE = "@simline/mac"

/** A command line to type in Terminal, e.g. `npx @simline/mac@latest doctor`. */
export const cmd = (args: string, version?: string): string => `npx ${PACKAGE}@${version ?? "latest"} ${args}`

/** Updates to `latestVersionCode` and restarts the background service. */
export const updateCommandFor = (latestVersionCode?: number): string =>
  cmd("install", latestVersionCode !== undefined && latestVersionCode > 0 ? versionNameOf(latestVersionCode) : undefined)
