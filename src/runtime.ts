import { Schema } from "effect"
import { readFileSync } from "node:fs"
import { type ChatDb, ChatDbUnavailable } from "./chatdb/ChatDb.js"
import { cmd, updateCommandFor } from "./commands.js"
import { type ChatDbSource, Engine, type EngineTimings } from "./engine/Engine.js"
import type { StateStore } from "./engine/state.js"
import { connectUrl, GatewayLink, type GatewayLinkOptions, type LinkState } from "./link/GatewayLink.js"
import type { MessagesSender } from "./messages/MessagesApp.js"
import { hasService } from "./messages/MessagesApp.js"
import {
  MAC_CAPABILITIES,
  type MacDeviceFrame,
  type MacServerFrame,
  type MessageChannel,
  PROTOCOL_VERSION,
  type UpdateRequiredFrame,
  versionNameOf
} from "./protocol.js"
import type { PairingConfig } from "./system/config.js"
import { writePrivateFile } from "./system/config.js"
import type { Battery, SystemInfo } from "./system/SystemInfo.js"
import { APP_VERSION, APP_VERSION_CODE } from "./version.js"

export type ExitReason = "stopped" | "unauthorized" | "update_required"

/** What `run` reports for `status` (runtime.json). */
export const RuntimeStatus = Schema.Struct({
  pid: Schema.Number,
  startedAtMs: Schema.Number,
  updatedAtMs: Schema.Number,
  link: Schema.Literals(["disconnected", "connecting", "connected", "unauthorized", "update_required"]),
  retryAtMs: Schema.NullOr(Schema.Number),
  lastConnectedAtMs: Schema.NullOr(Schema.Number),
  queueDepth: Schema.Number,
  unackedInbound: Schema.Number,
  messages: Schema.Literals(["ok", "missing", "permission", "unreadable", "unknown"])
})
export type RuntimeStatus = typeof RuntimeStatus.Type

const decodeRuntimeStatus = Schema.decodeUnknownSync(Schema.fromJsonString(RuntimeStatus))

export const readRuntimeStatus = (path: string): RuntimeStatus | null => {
  try {
    return decodeRuntimeStatus(readFileSync(path, "utf8"))
  } catch {
    return null
  }
}

/** Opens chat.db lazily and reopens after errors. */
export class ReopeningChatDb implements ChatDbSource {
  private db: ChatDb | null = null
  problem: ChatDbUnavailable["problem"] | "ok" | "unknown" = "unknown"

  constructor(private readonly open: () => Promise<ChatDb>) {}

  async get(): Promise<ChatDb> {
    if (this.db) return this.db
    try {
      this.db = await this.open()
      this.problem = "ok"
      return this.db
    } catch (e) {
      this.problem = e instanceof ChatDbUnavailable ? e.problem : "unreadable"
      throw e
    }
  }

  invalidate(): void {
    this.db?.close()
    this.db = null
  }
}

export interface RuntimeDeps {
  readonly config: PairingConfig
  readonly apiBase: string
  readonly token: string
  readonly store: StateStore
  readonly sender: MessagesSender
  readonly chatDb: ReopeningChatDb
  readonly system: SystemInfo
  readonly runtimeFile: string | null
  readonly log: (message: string) => void
  readonly inboundPollMs?: number
  /** How often to re-check Messages' accounts (iMessage sign-in). */
  readonly accountsCheckMs?: number
  readonly timings?: Partial<EngineTimings>
  readonly linkOptions?: Pick<GatewayLinkOptions, "pingIntervalMs" | "msPerSecond" | "backoff">
}

const CHAT_DB_HELP: Record<string, string> = {
  permission:
    `Can't read Messages: macOS hasn't given this app Full Disk Access. Run \`${cmd("doctor")}\` for how to turn it on.`,
  missing: "Messages has no database yet. Open Messages and sign in, then keep it signed in.",
  unreadable: `Can't read the Messages database. Run \`${cmd("doctor")}\`.`
}

/** `simline-mac run`: the link, the engine, the chat.db poller and the send pump. */
export class Runtime {
  readonly engine: Engine
  readonly link: GatewayLink
  private stopped = false
  private wake: (() => void) | null = null
  private pollTimer: NodeJS.Timeout | null = null
  private statusTimer: NodeJS.Timeout | null = null
  private battery: Battery = { level: 100, charging: true }
  private lastConnectedAtMs: number | null = null
  private retryAtMs: number | null = null
  private lastChatDbProblem: string | null = null
  private accountsTimer: NodeJS.Timeout | null = null
  /** `hello.capabilities.channels`: iMessage only while Messages is signed in to iMessage. */
  private channels: ReadonlyArray<MessageChannel> = MAC_CAPABILITIES.channels
  private readonly startedAtMs = Date.now()
  private pumpDone: Promise<void> = Promise.resolve()
  private resolveExit: ((reason: ExitReason) => void) | null = null
  /** The server's `updateRequired` (issue #69), when it sent one. */
  updateRequired: UpdateRequiredFrame | null = null
  private announcedUpdate: number | null = null
  /**
   * Resolves when the runtime stops; "unauthorized" means the server unpaired this Mac,
   * "update_required" that it refused this version (see {@link updateRequired}).
   */
  readonly exited: Promise<ExitReason>

  constructor(private readonly deps: RuntimeDeps) {
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve
    })
    this.engine = new Engine({
      store: deps.store,
      sender: deps.sender,
      chatDb: deps.chatDb,
      link: () => (this.link.state === "connected" ? (frame: MacDeviceFrame) => this.link.send(frame) : null),
      pairedAtMs: deps.config.pairedAtMs,
      log: deps.log,
      ...(deps.timings ? { timings: deps.timings } : {})
    })
    this.link = new GatewayLink({
      url: connectUrl(deps.apiBase),
      token: deps.token,
      userAgent: `simline-mac/${APP_VERSION} (macOS)`,
      log: deps.log,
      onOpen: () => this.onOpen(),
      onFrame: (frame) => this.onFrame(frame),
      onUnauthorized: () => {
        deps.log(`The server says this Mac is no longer paired. Pair it again with \`${cmd("pair <CODE>")}\`.`)
        void this.stop("unauthorized")
      },
      appVersionCode: APP_VERSION_CODE,
      onUpdateRequired: (frame) => {
        this.updateRequired = frame
        void this.stop("update_required")
      },
      onState: (state, retryAtMs) => {
        this.retryAtMs = retryAtMs
        if (state === "connected") {
          this.lastConnectedAtMs = Date.now()
          deps.log(`Connected to ${deps.apiBase}`)
        }
        this.writeStatus(state)
      },
      heartbeat: () => ({
        type: "heartbeat",
        battery: this.battery,
        queueDepth: this.engine.queueDepth(),
        // A Mac has no cellular radio; the iPhone's signal isn't visible from here.
        signal: 0
      }),
      ...deps.linkOptions
    })
  }

  async start(): Promise<void> {
    this.battery = await this.deps.system.battery().catch(() => this.battery)
    await this.refreshChannels()
    this.link.start()
    this.accountsTimer = setInterval(() => void this.refreshChannels(), this.deps.accountsCheckMs ?? 5 * 60_000)
    this.pumpDone = this.pumpLoop()
    const pollMs = this.deps.inboundPollMs ?? 2_000
    const poll = async () => {
      if (this.stopped) return
      await this.pollOnce()
      this.pollTimer = setTimeout(() => void poll(), pollMs)
    }
    void poll()
    this.statusTimer = setInterval(() => {
      void this.deps.system.battery().then((b) => {
        this.battery = b
      }, () => {})
      this.writeStatus(this.link.state)
    }, 30_000)
  }

  async stop(reason: ExitReason = "stopped"): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    if (this.pollTimer) clearTimeout(this.pollTimer)
    if (this.statusTimer) clearInterval(this.statusTimer)
    if (this.accountsTimer) clearInterval(this.accountsTimer)
    this.link.stop()
    this.wake?.()
    await this.pumpDone
    this.writeStatus(reason === "stopped" ? "disconnected" : reason)
    this.deps.chatDb.invalidate()
    this.resolveExit?.(reason)
  }

  /**
   * Asks Messages which accounts it has. Without iMessage sign-in the Mac stops offering the
   * `imessage` channel, so the server stops routing iMessage here; a change reconnects so the
   * new `hello` goes out. If Messages can't be asked (e.g. no Automation permission yet), the
   * last known channels stay.
   */
  async refreshChannels(): Promise<void> {
    const result = await this.deps.sender.accounts().catch(() => null)
    if (!result?.ok) return
    const channels: ReadonlyArray<MessageChannel> = hasService(result.accounts, "iMessage") ? ["sms", "imessage"] : ["sms"]
    if (channels.join() === this.channels.join()) return
    this.channels = channels
    this.deps.log(
      channels.includes("imessage") ? "Messages is signed in to iMessage: offering iMessage." : "Messages isn't signed in to iMessage: offering SMS only."
    )
    if (this.link.state === "connected" || this.link.state === "connecting") this.link.restart()
  }

  /** Runs the send pump now. */
  poke(): void {
    this.wake?.()
  }

  private onOpen(): void {
    const hello: MacDeviceFrame = {
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      appVersionCode: APP_VERSION_CODE,
      sims: [], // the iPhone's SIM isn't visible to the Mac
      battery: this.battery,
      network: "unknown",
      platform: "macos",
      capabilities: { deliveryReports: false, channels: this.channels }
    }
    this.link.send(hello)
    void this.engine.onLinkOpen().catch((e: unknown) => this.deps.log(`Resending after connect failed: ${String(e)}`))
  }

  private onFrame(frame: MacServerFrame): void {
    const handled = (p: Promise<void>) =>
      p.then(
        () => this.poke(),
        // Not persisted ⇒ not acked; the server sends it again.
        (e: unknown) => this.deps.log(`Couldn't handle ${frame.type}: ${String(e)}`)
      )
    switch (frame.type) {
      case "send":
        void handled(this.engine.onSend(frame))
        return
      case "cancel":
        void handled(this.engine.onCancel(frame.id))
        return
      case "inboundAck":
        void handled(this.engine.onInboundAck(frame.localId))
        return
      case "config":
        if (frame.latestVersionCode !== undefined && frame.latestVersionCode > APP_VERSION_CODE && this.announcedUpdate !== frame.latestVersionCode) {
          this.announcedUpdate = frame.latestVersionCode
          this.deps.log(
            `Simline for Mac ${versionNameOf(frame.latestVersionCode)} is available (this is ${APP_VERSION}). Update: ${updateCommandFor(frame.latestVersionCode)}`
          )
        }
        void handled(this.engine.onConfig(frame.sendRatePerMinute, frame.sims))
        return
      case "updateRequired":
        return // GatewayLink stops and reports it through onUpdateRequired
      case "ping":
        this.link.send({ type: "pong", t: frame.t })
        return
    }
  }

  private async pollOnce(): Promise<void> {
    try {
      await this.engine.pollInbound()
      if (this.lastChatDbProblem !== null) this.deps.log("Reading Messages again.")
      this.lastChatDbProblem = null
    } catch (e) {
      const problem = e instanceof ChatDbUnavailable ? e.problem : "unreadable"
      if (problem !== this.lastChatDbProblem) {
        this.deps.log(CHAT_DB_HELP[problem] ?? `Can't read Messages: ${String(e)}`)
        this.lastChatDbProblem = problem
      }
    }
  }

  private async pumpLoop(): Promise<void> {
    while (!this.stopped) {
      let next: number | null
      try {
        next = await this.engine.pump()
      } catch (e) {
        this.deps.log(`Send queue error: ${String(e)}`)
        next = Date.now() + 30_000
      }
      if (this.stopped) return
      const waitMs = next === null ? null : Math.max(0, next - Date.now())
      if (waitMs === 0) continue
      await new Promise<void>((resolve) => {
        const timer = waitMs === null ? null : setTimeout(done, waitMs)
        function done() {
          if (timer) clearTimeout(timer)
          resolve()
        }
        this.wake = done
      })
      this.wake = null
    }
  }

  private writeStatus(link: LinkState): void {
    if (!this.deps.runtimeFile) return
    const snapshot = this.engine.snapshot
    const status: RuntimeStatus = {
      pid: process.pid,
      startedAtMs: this.startedAtMs,
      updatedAtMs: Date.now(),
      link,
      retryAtMs: this.retryAtMs,
      lastConnectedAtMs: this.lastConnectedAtMs,
      queueDepth: this.engine.queueDepth(),
      unackedInbound: snapshot.inbound.length,
      messages: this.deps.chatDb.problem
    }
    try {
      writePrivateFile(this.deps.runtimeFile, JSON.stringify(status))
    } catch {
      // status is best effort
    }
  }
}
