import { decodeServerFrame, PairingClaimRequest } from "@simline/protocol"
import { Schema } from "effect"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { afterEach, describe, expect, it } from "vitest"
import { SqliteChatDb } from "./chatdb/ChatDb.js"
import { FixtureChatDb } from "./chatdb/fixture.js"
import { type Context, main } from "./cli.js"
import { formatDoctor, nodeVersionOk } from "./doctor.js"
import { FakeMessages } from "./messages/MessagesApp.js"
import { normalizePairingCode } from "./pairing.js"
import { decodeMacServerFrame } from "./protocol.js"
import { readConfig } from "./system/config.js"
import { FileKeychain } from "./system/Keychain.js"
import { FakeLaunchAgent, installAppCopy } from "./system/LaunchAgent.js"
import { resolvePaths } from "./system/paths.js"
import { FakeSystemInfo } from "./system/SystemInfo.js"
import { recordingExec, tempDir } from "./testing.js"

let cleanup = () => {}
afterEach(() => cleanup())

const context = (overrides: Partial<Context> & { fetchAnswer?: (url: string, init?: RequestInit) => Response } = {}) => {
  const dir = tempDir()
  cleanup = dir.cleanup
  const paths = resolvePaths({ SIMLINE_MAC_HOME: dir.path })
  const out: Array<string> = []
  const err: Array<string> = []
  const requests: Array<{ url: string; body: unknown }> = []
  let fixture: Promise<FixtureChatDb> | null = null
  const fakeDb = () => (fixture ??= FixtureChatDb.create(paths.fakeChatDb))
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null })
    if (overrides.fetchAnswer) return overrides.fetchAnswer(url, init)
    if (url.endsWith("/health")) return Response.json({ ok: true })
    return Response.json({ deviceId: "dev_mac1", deviceToken: "sdt_secret", workspaceName: "Acme Support", deviceName: "Apple MacBook Air" })
  }) as typeof fetch
  const ctx: Context = {
    env: {},
    paths,
    fake: true,
    exec: recordingExec().exec,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    keychains: [new FileKeychain(paths.tokenFile)],
    launchAgent: new FakeLaunchAgent(paths),
    system: new FakeSystemInfo(),
    messages: async () => new FakeMessages(await fakeDb()),
    openChatDb: async () => {
      await fakeDb()
      return SqliteChatDb.open(paths.fakeChatDb)
    },
    fixture: fakeDb,
    fetch: fetchImpl,
    platform: "darwin",
    nodeVersion: "22.20.0",
    execPath: "/opt/homebrew/bin/node",
    appScript: null,
    onShutdown: () => {},
    log: () => {},
    ...overrides
  }
  const run = (...argv: Array<string>) => main(argv, ctx)
  return { ctx, run, out, err, paths, requests, dir }
}

describe("pair", () => {
  it("claims the code as a Mac, stores the token and the config", async () => {
    const { run, out, paths, requests } = context()
    expect(await run("pair", "kq7-4xm", "--api", "http://localhost:8787/")).toBe(0)
    expect(requests[0]?.url).toBe("http://localhost:8787/v1/pairing/claim")
    expect(requests[0]?.body).toEqual({
      code: "KQ74XM",
      device: { model: "MacBook Air", manufacturer: "Apple", platform: "macos", osVersion: "15.1", appVersion: "0.0.0-dev", appVersionCode: 1 }
    })
    expect(readFileSync(paths.tokenFile, "utf8")).toBe("sdt_secret")
    expect(readConfig(paths.configFile)).toMatchObject({
      deviceId: "dev_mac1",
      workspaceName: "Acme Support",
      apiBase: "http://localhost:8787",
      tokenStore: "file"
    })
    expect(out.join("\n")).toContain("Paired with Acme Support")
  })

  it("refuses a malformed code and a second pairing", async () => {
    const { run, err } = context()
    expect(await run("pair", "nope")).toBe(1)
    expect(err.at(-1)).toContain("6-character code")
    expect(await run("pair", "KQ74XM")).toBe(0)
    expect(await run("pair", "KQ74XM")).toBe(1)
    expect(err.at(-1)).toContain("already paired")
  })

  it.each([
    [404, "wasn't found"],
    [410, "expired"],
    [429, "Too many"],
    [400, "HTTP 400"]
  ])("explains HTTP %i", async (status, text) => {
    const { run, err, paths } = context({ fetchAnswer: () => new Response("bad", { status }) })
    expect(await run("pair", "KQ74XM")).toBe(1)
    expect(err.join("\n")).toContain(text)
    expect(existsSync(paths.configFile)).toBe(false)
  })
})

describe("status, install, unpair, doctor", () => {
  it("status before and after pairing", async () => {
    const { run, out } = context()
    expect(await run("status")).toBe(1)
    expect(out.at(-1)).toContain("Not paired")
    await run("pair", "KQ74XM")
    out.length = 0
    expect(await run("status")).toBe(0)
    expect(out.join("\n")).toContain("Workspace:   Acme Support")
    expect(out.join("\n")).toContain("Running:     no")
  })

  it("install writes the LaunchAgent for a stable copy of the app; unpair removes everything", async () => {
    const t = context()
    const app = `${t.dir.path}/bundle.mjs`
    writeFileSync(app, "// bundle")
    const { run, out, paths } = context({ appScript: app })
    expect(await run("install")).toBe(1) // not paired
    await run("pair", "KQ74XM")
    expect(await run("install")).toBe(0)
    const plist = readFileSync(paths.launchAgentPlist, "utf8")
    expect(plist).toContain(`<string>${paths.installedApp}</string>`)
    expect(plist).toContain("<string>/opt/homebrew/bin/node</string>")
    expect(plist).toContain("<key>SIMLINE_MAC_FAKE</key>")
    expect(readFileSync(paths.installedApp, "utf8")).toBe("// bundle")
    expect(out.join("\n")).toContain("Full Disk Access")

    expect(await run("unpair")).toBe(0)
    for (const f of [paths.launchAgentPlist, paths.installedApp, paths.configFile, paths.tokenFile]) expect(existsSync(f)).toBe(false)
    expect(out.at(-1)).toContain("Devices in the Simline dashboard")
  })

  it("install from npx's temporary cache: the LaunchAgent runs a stable copy; installing again updates it", async () => {
    const cache = tempDir() // like ~/.npm/_npx/<hash>/node_modules/simline-mac/dist
    const app = `${cache.path}/simline-mac.mjs`
    writeFileSync(app, "// 0.1.0")
    const { run, out, paths } = context({ appScript: app })
    await run("pair", "KQ74XM")
    expect(await run("install")).toBe(0)
    const plist = readFileSync(paths.launchAgentPlist, "utf8")
    expect(plist).not.toContain(cache.path)
    expect(plist).toMatch(/<string>\/opt\/homebrew\/bin\/node<\/string>\s*<string>[^<]*simline-mac\.mjs<\/string>\s*<string>run<\/string>/)
    expect(out.join("\n")).toContain(`Started as: /opt/homebrew/bin/node ${paths.installedApp} run`)

    writeFileSync(app, "// 0.2.0") // npx -y https://simline.dev/mac/simline-mac-0.2.0.tgz install
    expect(await run("install")).toBe(0)
    cache.cleanup() // npx caches come and go
    expect(readFileSync(paths.installedApp, "utf8")).toBe("// 0.2.0")
  })

  it("install from the installed copy keeps it", async () => {
    const { run, ctx, paths } = context()
    await run("pair", "KQ74XM")
    writeFileSync(`${paths.dataDir}/bundle.mjs`, "// bundle")
    installAppCopy(`${paths.dataDir}/bundle.mjs`, paths.installedApp)
    expect(await main(["install"], { ...ctx, appScript: paths.installedApp })).toBe(0)
    expect(readFileSync(paths.installedApp, "utf8")).toBe("// bundle")
    expect(readFileSync(paths.launchAgentPlist, "utf8")).toContain(`<string>${paths.installedApp}</string>`)
  })

  it("doctor passes with everything in place, and explains failures", async () => {
    const { run, out } = context()
    expect(await run("doctor")).toBe(1) // not paired
    expect(out.join("\n")).toContain("✗ Paired with a workspace")
    await run("pair", "KQ74XM")
    out.length = 0
    expect(await run("doctor")).toBe(0)
    const text = out.join("\n")
    expect(text).toContain("✓ Full Disk Access (can read Messages)")
    expect(text).toContain("✓ Text Message Forwarding from your iPhone")
    expect(text).toContain("! Starts when you log in")
    expect(text).toContain("Simline for Mac is ready.")
  })

  it("doctor tells how to grant Full Disk Access and turn on forwarding", async () => {
    const { run, out } = context({
      openChatDb: () => SqliteChatDb.open("/definitely/not/here/chat.db").then(() => Promise.reject(new Error("unreachable"))),
      messages: async () => ({
        send: async () => ({ ok: true }),
        accounts: async () => ({ ok: true, accounts: [{ service: "iMessage", enabled: true, status: "connected" }] })
      })
    })
    await run("doctor")
    const text = out.join("\n")
    expect(text).toContain("✗ Text Message Forwarding from your iPhone")
    expect(text).toContain("Settings → Apps → Messages → Text Message Forwarding")
  })

  it("formats Full Disk Access instructions with the node path", () => {
    const text = formatDoctor([
      { name: "Full Disk Access (can read Messages)", status: "fail", fix: ["Open System Settings → Privacy & Security → Full Disk Access."] }
    ])
    expect(text).toContain("✗ Full Disk Access")
    expect(text).toContain("    Open System Settings")
  })
})

describe("fake mode helpers", () => {
  it("fake-inbound adds a received row to the fake Messages database", async () => {
    const { run, paths } = context()
    expect(await run("fake-inbound", "+15550000001", "hello there")).toBe(0)
    const db = await SqliteChatDb.open(paths.fakeChatDb)
    expect(db.incomingAfter(0, 10)).toMatchObject([{ handle: "+15550000001", text: "hello there", service: "SMS" }])
    db.close()
  })
})

describe("misc", () => {
  it("normalises pairing codes and QR links", () => {
    expect(normalizePairingCode("kq74xm")).toBe("KQ74XM")
    expect(normalizePairingCode(" KQ7 4XM ")).toBe("KQ74XM")
    expect(normalizePairingCode("https://simline.dev/pair/KQ74XM")).toBe("KQ74XM")
    expect(normalizePairingCode("KQ74X")).toBeNull()
    expect(normalizePairingCode("KQ74X0")).toBeNull() // 0 is not in the alphabet
  })

  it("checks the Node.js version", () => {
    expect(nodeVersionOk("22.13.0")).toBe(true)
    expect(nodeVersionOk("v24.1.0")).toBe(true)
    expect(nodeVersionOk("22.12.0")).toBe(false)
    expect(nodeVersionOk("20.18.0")).toBe(false)
  })

  it("prints help with the product name and exits 2 without a command", async () => {
    const { run, out } = context()
    expect(await run()).toBe(2)
    expect(out.join("\n")).toContain("Simline for Mac")
    expect(out.join("\n")).toContain("fake-inbound")
  })
})

describe("run and the version policy (issue #69)", () => {
  const policy = (minSupportedVersionCode: number) => ({
    android: { latestVersionCode: 203, recommendedVersionCode: 203, minSupportedVersionCode: 0, updateUrl: "https://play.example" },
    macos: {
      latestVersionCode: 102,
      recommendedVersionCode: 102,
      minSupportedVersionCode,
      updateUrl: "https://www.npmjs.com/package/simline-mac",
      updateCommand: "npx -y https://simline.dev/mac/simline-mac-0.1.2.tgz install",
      message: "0.1.0 can resend texts after a crash."
    }
  })
  const pairedContext = (min: number, env: NodeJS.ProcessEnv = {}) => {
    const sleeps: Array<number> = []
    const c = context({
      env,
      sleep: async (ms) => void sleeps.push(ms),
      fetchAnswer: (url) =>
        url.endsWith("/v1/app/version")
          ? Response.json(policy(min))
          : Response.json({ deviceId: "dev_mac1", deviceToken: "sdt_secret", workspaceName: "Acme Support", deviceName: "Apple MacBook Air" })
    })
    return { ...c, sleeps }
  }

  it("refuses to start below the minimum: prints the npx command and exits 3 without connecting", async () => {
    const { run, err, requests, sleeps } = pairedContext(101)
    expect(await run("pair", "KQ74XM")).toBe(0)
    expect(await run("run")).toBe(3)
    const text = err.join("\n")
    expect(text).toContain("no longer supported")
    expect(text).toContain("0.1.1 or later (latest: 0.1.2)")
    expect(text).toContain("npx -y https://simline.dev/mac/simline-mac-0.1.2.tgz install")
    expect(text).toContain("0.1.0 can resend texts after a crash.")
    expect(requests.at(-1)?.url).toBe("https://api.simline.dev/v1/app/version")
    expect(sleeps).toEqual([]) // in a terminal: exit right away
  })

  it("under the LaunchAgent waits an hour before exiting, so KeepAlive doesn't hot-loop", async () => {
    const { run, sleeps } = pairedContext(101, { XPC_SERVICE_NAME: "dev.simline.mac" })
    await run("pair", "KQ74XM")
    expect(await run("run")).toBe(3)
    expect(sleeps).toEqual([60 * 60_000])
  })
})

describe("protocol (shared schemas)", () => {
  it("decodes channel on send frames", () => {
    const frame = {
      type: "send", id: "msg_1", to: "+15551234567", body: "Hi", attempt: 1, expiresAt: "2026-11-28T10:00:00Z", channel: "sms_or_imessage"
    }
    expect(decodeMacServerFrame(JSON.stringify(frame))).toMatchObject({ channel: "sms_or_imessage" })
    expect(decodeServerFrame(JSON.stringify(frame)).type).toBe("send")
    expect(decodeMacServerFrame(JSON.stringify({ ...frame, channel: undefined })).type).toBe("send")
    expect(() => decodeMacServerFrame(JSON.stringify({ ...frame, channel: "fax" }))).toThrow()
  })

  it("the claim `pair` sends is valid without androidVersion", async () => {
    const { run, requests } = context()
    await run("pair", "KQ74XM")
    expect(Schema.is(PairingClaimRequest)(requests[0]?.body)).toBe(true)
    expect(requests[0]?.body).not.toHaveProperty("device.androidVersion")
  })
})
