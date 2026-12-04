/**
 * How people get and run Simline for Mac: simline.dev serves the bundled package as a tarball
 * (built by apps/web/scripts/build-mac.mjs), and `npx` runs it straight from that URL.
 *
 * `simline-mac.tgz` is always the newest release. npx remembers a URL it has run before and
 * keeps using what it downloaded then, so an update has to name the version
 * (`simline-mac-0.2.0.tgz`): that's a URL npx hasn't seen yet.
 */
import { versionNameOf } from "./protocol.js"

export const DOWNLOAD_BASE = "https://simline.dev/mac"

/** The newest release, or a given version. */
export const packageUrl = (version?: string): string =>
  version ? `${DOWNLOAD_BASE}/simline-mac-${version}.tgz` : `${DOWNLOAD_BASE}/simline-mac.tgz`

/** A command line to type in Terminal, e.g. `npx -y https://simline.dev/mac/simline-mac.tgz doctor`. */
export const cmd = (args: string, version?: string): string => `npx -y ${packageUrl(version)} ${args}`

/** Updates to `latestVersionCode` (pinned, see above) and restarts the background service. */
export const updateCommandFor = (latestVersionCode?: number): string =>
  cmd("install", latestVersionCode !== undefined && latestVersionCode > 0 ? versionNameOf(latestVersionCode) : undefined)
