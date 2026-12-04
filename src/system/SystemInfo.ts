import type { Exec } from "./exec.js"

export interface Battery {
  readonly level: number
  readonly charging: boolean
}

export interface SystemInfo {
  /** Marketing name, e.g. "MacBook Air". */
  modelName(): Promise<string>
  /** e.g. "15.1". */
  osVersion(): Promise<string>
  battery(): Promise<Battery>
}

/** Desktop Macs have no battery: report full and on power. */
const ON_POWER: Battery = { level: 100, charging: true }

/** Parses `pmset -g batt`. */
export const parsePmset = (stdout: string): Battery => {
  const onAc = /'AC Power'/.test(stdout)
  const match = /InternalBattery[^\n]*?\t(\d{1,3})%/.exec(stdout) ?? /InternalBattery[^\n]*?\s(\d{1,3})%/.exec(stdout)
  if (!match?.[1]) return ON_POWER
  const level = Math.max(0, Math.min(100, Number(match[1])))
  return { level, charging: onAc }
}

/** Parses `system_profiler SPHardwareDataType`. */
export const parseModelName = (stdout: string): string | null => /Model Name:\s*(.+)/.exec(stdout)?.[1]?.trim() ?? null

export class MacSystemInfo implements SystemInfo {
  constructor(private readonly exec: Exec) {}

  async modelName(): Promise<string> {
    const profile = await this.exec("/usr/sbin/system_profiler", ["SPHardwareDataType"], { timeoutMs: 15_000 })
    const name = profile.code === 0 ? parseModelName(profile.stdout) : null
    if (name) return name
    const sysctl = await this.exec("/usr/sbin/sysctl", ["-n", "hw.model"])
    return sysctl.code === 0 && sysctl.stdout.trim() ? sysctl.stdout.trim() : "Mac"
  }

  async osVersion(): Promise<string> {
    const r = await this.exec("/usr/bin/sw_vers", ["-productVersion"])
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : "unknown"
  }

  async battery(): Promise<Battery> {
    const r = await this.exec("/usr/bin/pmset", ["-g", "batt"])
    return r.code === 0 ? parsePmset(r.stdout) : ON_POWER
  }
}

export class FakeSystemInfo implements SystemInfo {
  async modelName(): Promise<string> {
    return "MacBook Air"
  }
  async osVersion(): Promise<string> {
    return "15.1"
  }
  async battery(): Promise<Battery> {
    return { level: 80, charging: true }
  }
}
