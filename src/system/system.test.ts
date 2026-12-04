import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { recordingExec, tempDir } from "../testing.js"
import { readConfig, writeConfig } from "./config.js"
import { FileKeychain, MacKeychain, storeToken } from "./Keychain.js"
import { launchAgentPlist, LaunchctlAgent } from "./LaunchAgent.js"
import { resolvePaths } from "./paths.js"
import { parseModelName, parsePmset } from "./SystemInfo.js"

let cleanup = () => {}
afterEach(() => cleanup())

describe("LaunchAgent plist (golden)", () => {
  it("runs `run` at login and restarts it only after a crash", () => {
    expect(
      launchAgentPlist({
        node: "/opt/homebrew/bin/node",
        script: "/Users/maya/Library/Application Support/Simline/app/simline-mac.mjs",
        stdoutLog: "/Users/maya/Library/Logs/Simline/simline-mac.log",
        stderrLog: "/Users/maya/Library/Logs/Simline/simline-mac.error.log"
      })
    ).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>dev.simline.mac</string>
	<key>ProgramArguments</key>
	<array>
		<string>/opt/homebrew/bin/node</string>
		<string>/Users/maya/Library/Application Support/Simline/app/simline-mac.mjs</string>
		<string>run</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<key>ProcessType</key>
	<string>Interactive</string>
	<key>StandardOutPath</key>
	<string>/Users/maya/Library/Logs/Simline/simline-mac.log</string>
	<key>StandardErrorPath</key>
	<string>/Users/maya/Library/Logs/Simline/simline-mac.error.log</string>
</dict>
</plist>
`)
  })

  it("escapes XML and adds environment variables", () => {
    const plist = launchAgentPlist({
      node: "/Users/a&b/<node>",
      script: "/s.mjs",
      stdoutLog: "/o",
      stderrLog: "/e",
      env: { SIMLINE_API: "http://localhost:8787/?a=1&b=2" }
    })
    expect(plist).toContain("<string>/Users/a&amp;b/&lt;node&gt;</string>")
    expect(plist).toContain(
      "\t<key>EnvironmentVariables</key>\n\t<dict>\n\t\t<key>SIMLINE_API</key>\n\t\t<string>http://localhost:8787/?a=1&amp;b=2</string>\n\t</dict>\n"
    )
  })

  it("installs with launchctl bootstrap gui/<uid> and removes with bootout", async () => {
    const dir = tempDir()
    cleanup = dir.cleanup
    const paths = resolvePaths({ SIMLINE_MAC_HOME: dir.path })
    const { exec, calls } = recordingExec((_f, args) => (args[0] === "bootout" ? { code: 113 } : {}))
    const agent = new LaunchctlAgent(exec, paths, 501)
    await agent.install({ node: "/n", script: "/s", stdoutLog: join(dir.path, "logs/o"), stderrLog: join(dir.path, "logs/e") })
    expect(readFileSync(paths.launchAgentPlist, "utf8")).toContain("<string>dev.simline.mac</string>")
    expect(paths.launchAgentPlist).toBe(join(dir.path, "Library/LaunchAgents/dev.simline.mac.plist"))
    await agent.uninstall()
    expect(agent.isInstalled()).toBe(false)
    expect(calls.map((c) => [c.file, ...c.args])).toEqual([
      ["/bin/launchctl", "bootout", "gui/501/dev.simline.mac"],
      ["/bin/launchctl", "bootstrap", "gui/501", paths.launchAgentPlist],
      ["/bin/launchctl", "bootout", "gui/501/dev.simline.mac"]
    ])
  })

  it("reports a failed bootstrap", async () => {
    const dir = tempDir()
    cleanup = dir.cleanup
    const { exec } = recordingExec((_f, args) => (args[0] === "bootstrap" ? { code: 5, stderr: "Bootstrap failed: 5: Input/output error" } : {}))
    const agent = new LaunchctlAgent(exec, resolvePaths({ SIMLINE_MAC_HOME: dir.path }), 501)
    await expect(agent.install({ node: "/n", script: "/s", stdoutLog: join(dir.path, "o"), stderrLog: join(dir.path, "e") })).rejects.toThrow(
      /Input\/output error/
    )
  })
})

describe("Keychain", () => {
  it("uses security add/find/delete-generic-password with service dev.simline.mac", async () => {
    const { exec, calls } = recordingExec((_f, args) => (args[0] === "find-generic-password" ? { stdout: "sdt_secret\n" } : {}))
    const keychain = new MacKeychain(exec)
    expect(await keychain.set("dev_123", "sdt_secret")).toBe(true)
    expect(await keychain.get("dev_123")).toBe("sdt_secret")
    await keychain.delete("dev_123")
    expect(calls.map((c) => [c.file, ...c.args])).toEqual([
      ["/usr/bin/security", "add-generic-password", "-a", "dev_123", "-s", "dev.simline.mac", "-l", "Simline for Mac", "-w", "sdt_secret", "-U"],
      ["/usr/bin/security", "find-generic-password", "-a", "dev_123", "-s", "dev.simline.mac", "-w"],
      ["/usr/bin/security", "delete-generic-password", "-a", "dev_123", "-s", "dev.simline.mac"]
    ])
  })

  it("returns null when the item isn't there", async () => {
    const { exec } = recordingExec(() => ({ code: 44, stderr: "The specified item could not be found in the keychain." }))
    expect(await new MacKeychain(exec).get("dev_1")).toBeNull()
  })

  it("falls back to a 0600 file when the Keychain can't be used", async () => {
    const dir = tempDir()
    cleanup = dir.cleanup
    const paths = resolvePaths({ SIMLINE_MAC_HOME: dir.path })
    const { exec } = recordingExec(() => ({ code: 1, stderr: "security: SecKeychainItemCreateFromContent: User interaction is not allowed." }))
    const file = new FileKeychain(paths.tokenFile)
    expect(await storeToken([new MacKeychain(exec), file], "dev_1", "sdt_x")).toBe("file")
    expect(await file.get("dev_1")).toBe("sdt_x")
    expect(statSync(paths.tokenFile).mode & 0o777).toBe(0o600)
    expect(statSync(paths.dataDir).mode & 0o777).toBe(0o700)
    await file.delete("dev_1")
    expect(await file.get("dev_1")).toBeNull()
  })
})

describe("config", () => {
  it("round-trips and is owner-only", () => {
    const dir = tempDir()
    cleanup = dir.cleanup
    const path = resolvePaths({ SIMLINE_MAC_HOME: dir.path }).configFile
    expect(readConfig(path)).toBeNull()
    const config = {
      version: 1 as const,
      deviceId: "dev_1",
      deviceName: "Apple MacBook Air",
      workspaceName: "Acme",
      apiBase: "https://api.simline.dev",
      pairedAtMs: 1,
      tokenStore: "keychain" as const
    }
    writeConfig(path, config)
    expect(readConfig(path)).toEqual(config)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })
})

describe("paths", () => {
  it("uses the macOS locations", () => {
    const p = resolvePaths({ SIMLINE_MAC_HOME: "/Users/maya" })
    expect(p.chatDb).toBe("/Users/maya/Library/Messages/chat.db")
    expect(p.configFile).toBe("/Users/maya/Library/Application Support/Simline/config.json")
    expect(p.launchAgentPlist).toBe("/Users/maya/Library/LaunchAgents/dev.simline.mac.plist")
    expect(p.stdoutLog).toBe("/Users/maya/Library/Logs/Simline/simline-mac.log")
    expect(resolvePaths({ SIMLINE_MAC_HOME: "/h", SIMLINE_MAC_CHAT_DB: "/tmp/x.db" }).chatDb).toBe("/tmp/x.db")
  })
})

describe("system info", () => {
  it("parses pmset on a laptop and a desktop", () => {
    expect(parsePmset("Now drawing from 'AC Power'\n -InternalBattery-0 (id=4653155)\t85%; charging; 0:40 remaining present: true\n")).toEqual({
      level: 85,
      charging: true
    })
    expect(parsePmset("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=4653155)\t42%; discharging; 3:10 remaining present: true\n")).toEqual({
      level: 42,
      charging: false
    })
    expect(parsePmset("Now drawing from 'AC Power'\n")).toEqual({ level: 100, charging: true })
  })

  it("parses the model name", () => {
    expect(parseModelName("Hardware:\n\n    Hardware Overview:\n\n      Model Name: MacBook Air\n      Model Identifier: Mac15,12\n")).toBe("MacBook Air")
    expect(parseModelName("")).toBeNull()
  })
})
