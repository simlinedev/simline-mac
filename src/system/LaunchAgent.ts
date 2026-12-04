import { Data } from "effect"
import { chmodSync, copyFileSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { Exec } from "./exec.js"
import { LAUNCH_AGENT_LABEL, type Paths } from "./paths.js"

export interface LaunchAgentSpec {
  /** Absolute path of the node binary. */
  readonly node: string
  /** Absolute path of the app script. */
  readonly script: string
  readonly stdoutLog: string
  readonly stderrLog: string
  /** Extra environment (e.g. SIMLINE_API for a non-default server). */
  readonly env?: Readonly<Record<string, string>>
}

const xmlEscape = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;")

/**
 * The LaunchAgent plist: starts `simline-mac run` at login (RunAtLoad) and restarts it when it
 * crashes (KeepAlive / SuccessfulExit = false). A clean exit — e.g. after this Mac was
 * unpaired — is not restarted. ThrottleInterval keeps a crash loop to one start per 10 s. An
 * outdated copy refused by the server (issue #69) exits with 3 after waiting an hour (see
 * `updates.ts`), so it is restarted about hourly, not every 10 s.
 */
export const launchAgentPlist = (spec: LaunchAgentSpec): string => {
  const args = [spec.node, spec.script, "run"].map((a) => `\t\t<string>${xmlEscape(a)}</string>`).join("\n")
  const env = Object.entries(spec.env ?? {})
  const envBlock =
    env.length === 0
      ? ""
      : `\t<key>EnvironmentVariables</key>\n\t<dict>\n${env
          .map(([k, v]) => `\t\t<key>${xmlEscape(k)}</key>\n\t\t<string>${xmlEscape(v)}</string>`)
          .join("\n")}\n\t</dict>\n`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${LAUNCH_AGENT_LABEL}</string>
\t<key>ProgramArguments</key>
\t<array>
${args}
\t</array>
${envBlock}\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<dict>
\t\t<key>SuccessfulExit</key>
\t\t<false/>
\t</dict>
\t<key>ThrottleInterval</key>
\t<integer>10</integer>
\t<key>ProcessType</key>
\t<string>Interactive</string>
\t<key>StandardOutPath</key>
\t<string>${xmlEscape(spec.stdoutLog)}</string>
\t<key>StandardErrorPath</key>
\t<string>${xmlEscape(spec.stderrLog)}</string>
</dict>
</plist>
`
}

export interface LaunchAgent {
  install(spec: LaunchAgentSpec): Promise<void>
  uninstall(): Promise<void>
  isInstalled(): boolean
  isLoaded(): Promise<boolean>
}

export class LaunchAgentError extends Data.TaggedError("LaunchAgentError")<{ readonly message: string }> {}

/** `launchctl bootstrap|bootout gui/<uid>` on a real Mac. */
export class LaunchctlAgent implements LaunchAgent {
  constructor(
    private readonly exec: Exec,
    private readonly paths: Paths,
    private readonly uid: number = process.getuid?.() ?? 501,
    private readonly launchctl = "/bin/launchctl"
  ) {}

  private get domain(): string {
    return `gui/${this.uid}`
  }

  async install(spec: LaunchAgentSpec): Promise<void> {
    mkdirSync(dirname(this.paths.launchAgentPlist), { recursive: true })
    mkdirSync(dirname(spec.stdoutLog), { recursive: true, mode: 0o700 })
    writeFileSync(this.paths.launchAgentPlist, launchAgentPlist(spec), { mode: 0o644 })
    // Replace a running copy, if any (fails harmlessly when it isn't loaded).
    await this.exec(this.launchctl, ["bootout", `${this.domain}/${LAUNCH_AGENT_LABEL}`])
    const r = await this.exec(this.launchctl, ["bootstrap", this.domain, this.paths.launchAgentPlist])
    if (r.code !== 0) throw new LaunchAgentError({ message: `launchctl bootstrap failed: ${(r.stderr || r.stdout).trim()}` })
  }

  async uninstall(): Promise<void> {
    await this.exec(this.launchctl, ["bootout", `${this.domain}/${LAUNCH_AGENT_LABEL}`])
    rmSync(this.paths.launchAgentPlist, { force: true })
  }

  isInstalled(): boolean {
    return existsSync(this.paths.launchAgentPlist)
  }

  async isLoaded(): Promise<boolean> {
    const r = await this.exec(this.launchctl, ["print", `${this.domain}/${LAUNCH_AGENT_LABEL}`])
    return r.code === 0
  }
}

/**
 * Copies the running bundle to a stable place (`Paths.installedApp`), since `npx` runs it from a
 * temporary cache that can be cleared at any time. Installing again replaces the copy: that's how
 * an update reaches the background service. The copy is written next to the target and renamed
 * over it, so a service starting at that moment never sees half a file. Running `install` from
 * the installed copy itself leaves it as it is.
 */
export const installAppCopy = (from: string, to: string): void => {
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 })
  if (existsSync(to) && realpathSync(from) === realpathSync(to)) return
  const temp = `${to}.${process.pid}.tmp`
  try {
    copyFileSync(from, temp)
    chmodSync(temp, 0o755)
    renameSync(temp, to)
  } finally {
    rmSync(temp, { force: true })
  }
}

/** For tests and Linux development: records what it would do. */
export class FakeLaunchAgent implements LaunchAgent {
  installed: LaunchAgentSpec | null = null
  constructor(private readonly paths: Paths) {}
  async install(spec: LaunchAgentSpec): Promise<void> {
    mkdirSync(dirname(this.paths.launchAgentPlist), { recursive: true })
    writeFileSync(this.paths.launchAgentPlist, launchAgentPlist(spec))
    this.installed = spec
  }
  async uninstall(): Promise<void> {
    rmSync(this.paths.launchAgentPlist, { force: true })
    this.installed = null
  }
  isInstalled(): boolean {
    return existsSync(this.paths.launchAgentPlist)
  }
  async isLoaded(): Promise<boolean> {
    return this.installed !== null
  }
}
