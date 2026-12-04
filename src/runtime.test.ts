import { decodeDeviceFrame } from "@simline/protocol"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { type WebSocket, WebSocketServer } from "ws"
import { SqliteChatDb } from "./chatdb/ChatDb.js"
import { FixtureChatDb } from "./chatdb/fixture.js"
import { FileStateStore } from "./engine/state.js"
import { Backoff } from "./link/Backoff.js"
import { connectUrl } from "./link/GatewayLink.js"
import { FakeMessages } from "./messages/MessagesApp.js"
import { ReopeningChatDb, readRuntimeStatus, Runtime } from "./runtime.js"
import { FakeSystemInfo } from "./system/SystemInfo.js"
import { sendFrame, tempDir } from "./testing.js"

/** A stand-in for the device session: checks the token, records frames, can push frames. */
class FakeServer {
  readonly frames: Array<Record<string, unknown>> = []
  readonly sockets: Array<WebSocket> = []
  readonly authHeaders: Array<string | undefined> = []
  readonly versionHeaders: Array<string | undefined> = []
  private readonly wss = new WebSocketServer({ noServer: true })
  private readonly http: Server

  constructor(private readonly token = "sdt_good") {
    this.http = createServer((_req, res) => res.writeHead(404).end())
    this.http.on("upgrade", (req, socket, head) => {
      this.authHeaders.push(req.headers.authorization)
      this.versionHeaders.push(req.headers["simline-app-version"] as string | undefined)
      if (req.headers.authorization === "Bearer sdt_outdated") {
        socket.end("HTTP/1.1 426 Upgrade Required\r\nRetry-After: 60\r\nContent-Length: 0\r\n\r\n")
        return
      }
      if (req.url !== "/v1/device/connect" || req.headers.authorization !== `Bearer ${this.token}`) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n")
        return
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.push(ws)
        ws.on("message", (data) => {
          const text = data.toString()
          decodeDeviceFrame(text) // the real server's decoder must accept every frame
          this.frames.push(JSON.parse(text) as Record<string, unknown>)
        })
      })
    })
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.http.listen(0, "127.0.0.1", resolve))
    return `http://127.0.0.1:${(this.http.address() as AddressInfo).port}`
  }

  push(frame: unknown): void {
    this.sockets.at(-1)?.send(JSON.stringify(frame))
  }

  of(type: string): Array<Record<string, unknown>> {
    return this.frames.filter((f) => f.type === type)
  }

  async waitFor(predicate: () => boolean, ms = 3_000): Promise<void> {
    const start = Date.now()
    while (!predicate()) {
      if (Date.now() - start > ms) throw new Error(`timed out; frames: ${JSON.stringify(this.frames)}`)
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  async close(): Promise<void> {
    for (const s of this.wss.clients) s.terminate()
    await new Promise((r) => this.http.close(r))
  }
}

let cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.reverse()) await c()
  cleanups = []
})

const start = async (options: { token?: string; pairedAtMs?: number; missing?: ReadonlyArray<"SMS" | "iMessage"> } = {}) => {
  const server = new FakeServer()
  const apiBase = await server.listen()
  const dir = tempDir()
  const fixture = await FixtureChatDb.create(join(dir.path, "chat.db"))
  const chatDb = new ReopeningChatDb(() => SqliteChatDb.open(fixture.path))
  const fake = new FakeMessages(fixture, options.missing ? { missing: options.missing } : {})
  const runtimeFile = join(dir.path, "runtime.json")
  const runtime = new Runtime({
    config: {
      version: 1,
      deviceId: "dev_mac",
      deviceName: "Apple MacBook Air",
      workspaceName: "Acme",
      apiBase,
      pairedAtMs: options.pairedAtMs ?? Date.now() - 1_000,
      tokenStore: "file"
    },
    apiBase,
    token: options.token ?? "sdt_good",
    store: new FileStateStore(join(dir.path, "state.json")),
    sender: fake,
    chatDb,
    system: new FakeSystemInfo(),
    runtimeFile,
    log: () => {},
    inboundPollMs: 20,
    linkOptions: { msPerSecond: 20, pingIntervalMs: 200, backoff: new Backoff(20, 100, null) }
  })
  cleanups.push(async () => {
    await runtime.stop()
    fixture.close()
    await server.close()
    dir.cleanup()
  })
  await runtime.start()
  return { server, runtime, fixture, fake, runtimeFile }
}

describe("Runtime against a fake server", () => {
  it("connects with the device token and says hello as a Mac", async () => {
    const { server, runtimeFile } = await start()
    await server.waitFor(() => server.frames.length > 0)
    expect(server.authHeaders[0]).toBe("Bearer sdt_good")
    expect(server.frames[0]).toEqual({
      type: "hello",
      protocolVersion: 1,
      appVersionCode: 1,
      sims: [],
      battery: { level: 80, charging: true },
      network: "unknown",
      platform: "macos",
      capabilities: { deliveryReports: false, channels: ["sms", "imessage"] }
    })
    expect(readRuntimeStatus(runtimeFile)?.link).toBe("connected")
  })

  it("offers only SMS while Messages isn't signed in to iMessage", async () => {
    const { server } = await start({ missing: ["iMessage"] })
    await server.waitFor(() => server.of("hello").length === 1)
    expect(server.of("hello")[0]).toMatchObject({ capabilities: { deliveryReports: false, channels: ["sms"] } })
  })

  it("answers ping, sends heartbeats at the configured interval", async () => {
    const { server } = await start()
    await server.waitFor(() => server.of("hello").length === 1)
    server.push({ type: "ping", t: 42 })
    server.push({ type: "config", sendRatePerMinute: 20, heartbeatSeconds: 1 })
    await server.waitFor(() => server.of("pong").length === 1 && server.of("heartbeat").length >= 2)
    expect(server.of("pong")[0]).toEqual({ type: "pong", t: 42 })
    expect(server.of("heartbeat")[0]).toEqual({ type: "heartbeat", battery: { level: 80, charging: true }, queueDepth: 0, signal: 0 })
  })

  it("send → ack → status sent (final), through Messages and chat.db", async () => {
    const { server, fake } = await start()
    await server.waitFor(() => server.of("hello").length === 1)
    server.push(sendFrame({ expiresAt: new Date(Date.now() + 60_000).toISOString(), channel: "sms" }))
    await server.waitFor(() => server.of("status").length === 1)
    expect(server.of("ack")).toEqual([{ type: "ack", id: "msg_01" }])
    expect(server.of("status")[0]).toMatchObject({ id: "msg_01", attempt: 1, state: "sent", parts: 1 })
    expect(fake.sent).toHaveLength(1)
    await new Promise((r) => setTimeout(r, 100))
    expect(server.of("status")).toHaveLength(1) // never `delivered`
  })

  it("forwards a new incoming text and drops it after inboundAck", async () => {
    const { server, fixture, runtime } = await start()
    await server.waitFor(() => server.of("hello").length === 1)
    fixture.insert({ handle: "+15550000001", service: "iMessage", text: "Is it open today?", attributedOnly: true, guid: "ABC-123" })
    await server.waitFor(() => server.of("inbound").length === 1)
    fixture.insert({ handle: "+15550000002", service: "SMS", text: "SMS one" })
    await server.waitFor(() => server.of("inbound").length === 2)
    expect(server.of("inbound")[1]).not.toHaveProperty("channel")
    expect(server.of("inbound")[0]).toMatchObject({
      localId: "in_ABC123",
      from: "+15550000001",
      body: "Is it open today?",
      simSlot: 0,
      channel: "imessage"
    })
    server.push({ type: "inboundAck", localId: "in_ABC123" })
    server.push({ type: "inboundAck", localId: server.of("inbound")[1]?.localId })
    await server.waitFor(() => runtime.engine.snapshot.inbound.length === 0)
  })

  it("reconnects after the socket drops and re-sends what wasn't acknowledged", async () => {
    const { server, fixture } = await start()
    await server.waitFor(() => server.of("hello").length === 1)
    fixture.insert({ handle: "+15550000001", text: "unacked" })
    await server.waitFor(() => server.of("inbound").length === 1)
    server.sockets[0]?.close(1012, "restart")
    await server.waitFor(() => server.of("hello").length === 2 && server.of("inbound").length === 2)
    expect(server.of("inbound")[1]).toMatchObject({ body: "unacked" })
  })

  it("stops for good on 401 (unpaired)", async () => {
    const { runtime, server } = await start({ token: "sdt_revoked" })
    expect(await runtime.exited).toBe("unauthorized")
    expect(runtime.link.state).toBe("unauthorized")
    const attempts = server.authHeaders.length
    await new Promise((r) => setTimeout(r, 200))
    expect(server.authHeaders.length).toBe(attempts)
  })

  it("stops on updateRequired (issue #69) instead of reconnecting, and sends its version header", async () => {
    const { runtime, server, runtimeFile } = await start()
    await server.waitFor(() => server.of("hello").length === 1)
    expect(server.versionHeaders[0]).toBe("1") // 0.0.0-dev
    const frame = { type: "updateRequired", minVersionCode: 101, latestVersionCode: 102, updateUrl: "https://simline.dev/docs/guides/iphone/", updateCommand: "npx -y https://simline.dev/mac/simline-mac-0.1.2.tgz install" }
    server.push(frame)
    server.sockets[0]?.close(4003, "update required")
    expect(await runtime.exited).toBe("update_required")
    expect(runtime.updateRequired).toEqual(frame)
    expect(runtime.link.state).toBe("update_required")
    await new Promise((r) => setTimeout(r, 200))
    expect(server.sockets).toHaveLength(1)
    expect(readRuntimeStatus(runtimeFile)?.link).toBe("update_required")
  })

  it("close 4003 alone also stops it", async () => {
    const { runtime, server } = await start()
    await server.waitFor(() => server.of("hello").length === 1)
    server.sockets[0]?.close(4003, "update required")
    expect(await runtime.exited).toBe("update_required")
    expect(runtime.updateRequired).toBeNull()
  })

  it("HTTP 426 on connect (throttled while refused) also stops it", async () => {
    const { runtime, server } = await start({ token: "sdt_outdated" })
    expect(await runtime.exited).toBe("update_required")
    await new Promise((r) => setTimeout(r, 200))
    expect(server.authHeaders).toHaveLength(1)
  })
})

describe("connectUrl", () => {
  it("maps http(s) to ws(s)", () => {
    expect(connectUrl("https://api.simline.dev")).toBe("wss://api.simline.dev/v1/device/connect")
    expect(connectUrl("http://localhost:8787/")).toBe("ws://localhost:8787/v1/device/connect")
  })
})
