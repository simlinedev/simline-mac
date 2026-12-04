import WebSocket from "ws"
import {
  APP_VERSION_HEADER,
  CLOSE_UPDATE_REQUIRED,
  decodeMacServerFrame,
  encodeMacDeviceFrame,
  type MacDeviceFrame,
  type MacServerFrame,
  type UpdateRequiredFrame
} from "../protocol.js"
import { Backoff } from "./Backoff.js"

export type LinkState = "disconnected" | "connecting" | "connected" | "unauthorized" | "update_required"

export interface GatewayLinkOptions {
  /** `wss://…/v1/device/connect` */
  readonly url: string
  readonly token: string
  readonly onFrame: (frame: MacServerFrame) => void
  /** The socket is open; send `hello` first. */
  readonly onOpen: () => void
  /** The server answered 401: this Mac was unpaired. The link has stopped for good. */
  readonly onUnauthorized: () => void
  /**
   * Issue #69: the server refused this version (`updateRequired`, close 4003 or HTTP 426). The
   * link has stopped; the frame is null when only the close code or status said so.
   */
  readonly onUpdateRequired?: (frame: UpdateRequiredFrame | null) => void
  /** Sent as the `Simline-App-Version` header, so an updated app isn't throttled. */
  readonly appVersionCode?: number
  readonly heartbeat: () => MacDeviceFrame
  readonly onState?: (state: LinkState, retryAtMs: number | null) => void
  readonly backoff?: Backoff
  readonly log?: (message: string) => void
  /** WebSocket-level ping; a socket that misses one pong is dead (sleep, network change). */
  readonly pingIntervalMs?: number
  readonly connectTimeoutMs?: number
  readonly userAgent?: string
  /** Tests shrink time; production heartbeats are whole seconds. */
  readonly msPerSecond?: number
}

/** "https://api.simline.dev" → "wss://api.simline.dev/v1/device/connect" */
export const connectUrl = (apiBase: string): string =>
  `${apiBase.replace(/\/+$/, "").replace(/^https:/, "wss:").replace(/^http:/, "ws:")}/v1/device/connect`

/**
 * The live WebSocket to the device's server session, like the Android GatewayLink:
 * at most one socket; every connect bumps a generation and events from older sockets are
 * ignored; capped jittered backoff; `401` stops the link for good; `heartbeat` every
 * `config.heartbeatSeconds`.
 */
export class GatewayLink {
  private generation = 0
  private socket: WebSocket | null = null
  private stopped = true
  private reconnectTimer: NodeJS.Timeout | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private pingTimer: NodeJS.Timeout | null = null
  private heartbeatSeconds: number | null = null
  private readonly backoff: Backoff
  private readonly log: (message: string) => void
  state: LinkState = "disconnected"

  constructor(private readonly options: GatewayLinkOptions) {
    this.backoff = options.backoff ?? new Backoff()
    this.log = options.log ?? (() => {})
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.backoff.reset()
    this.connect()
  }

  stop(): void {
    this.stopped = true
    this.generation++
    this.clearTimers()
    this.socket?.close(1000, "stopped")
    this.socket = null
    if (this.state !== "unauthorized" && this.state !== "update_required") this.setState("disconnected", null)
  }

  /** Connect now instead of waiting for the backoff timer. */
  reconnectNow(): void {
    if (this.stopped || this.state === "unauthorized" || this.state === "update_required" || this.state === "connected" || this.state === "connecting") return
    this.backoff.reset()
    this.connect()
  }

  /** Drop the current socket and connect again now (e.g. so a changed `hello` goes out). */
  restart(): void {
    if (this.stopped || this.state === "unauthorized" || this.state === "update_required") return
    this.backoff.reset()
    this.connect()
  }

  /** False when the socket isn't open; callers keep the frame for the next connect. */
  send(frame: MacDeviceFrame): boolean {
    const s = this.socket
    if (!s || this.state !== "connected" || s.readyState !== WebSocket.OPEN) return false
    try {
      s.send(encodeMacDeviceFrame(frame))
      return true
    } catch (e) {
      this.log(`Could not send ${frame.type}: ${String(e)}`)
      return false
    }
  }

  private setState(state: LinkState, retryAtMs: number | null): void {
    this.state = state
    this.options.onState?.(state, retryAtMs)
  }

  private clearTimers(): void {
    for (const t of [this.reconnectTimer, this.heartbeatTimer, this.pingTimer]) if (t) clearTimeout(t)
    this.reconnectTimer = this.heartbeatTimer = this.pingTimer = null
  }

  private connect(): void {
    this.clearTimers()
    this.socket?.terminate()
    const gen = ++this.generation
    this.setState("connecting", null)
    const ws = new WebSocket(this.options.url, {
      headers: {
        Authorization: `Bearer ${this.options.token}`,
        ...(this.options.appVersionCode === undefined ? {} : { [APP_VERSION_HEADER]: String(this.options.appVersionCode) }),
        ...(this.options.userAgent ? { "User-Agent": this.options.userAgent } : {})
      },
      handshakeTimeout: this.options.connectTimeoutMs ?? 10_000
    })
    this.socket = ws
    const current = () => gen === this.generation

    ws.on("unexpected-response", (_req, res) => {
      if (!current()) return
      if (res.statusCode === 401) {
        this.unauthorized()
        ws.terminate()
        this.options.onUnauthorized()
        return
      }
      if (res.statusCode === 426) {
        ws.terminate()
        this.updateRequired(null)
        return
      }
      this.log(`Connection refused (HTTP ${res.statusCode})`)
      ws.terminate()
      this.disconnected()
    })
    ws.on("open", () => {
      if (!current()) return
      this.setState("connected", null)
      this.startPing(ws, gen)
      this.startHeartbeat()
      this.options.onOpen()
    })
    ws.on("message", (data, isBinary) => {
      if (!current() || isBinary) return
      let frame: MacServerFrame
      try {
        frame = decodeMacServerFrame(data.toString())
      } catch {
        this.log("Ignoring an unknown frame from the server")
        return
      }
      if (frame.type === "updateRequired") {
        this.updateRequired(frame)
        ws.close(1000, "update required")
        return
      }
      // The server talked to us: the next drop starts from the shortest delay.
      this.backoff.reset()
      if (frame.type === "config" && frame.heartbeatSeconds !== this.heartbeatSeconds) {
        this.heartbeatSeconds = frame.heartbeatSeconds
        this.startHeartbeat()
      }
      this.options.onFrame(frame)
    })
    ws.on("close", (code) => {
      if (!current()) return
      this.log(`Connection closed (${code})`)
      if (code === CLOSE_UPDATE_REQUIRED) this.updateRequired(null)
      else this.disconnected()
    })
    ws.on("error", (e) => {
      if (!current()) return
      this.log(`Connection failed: ${e.message}`)
      this.disconnected()
    })
  }

  private startPing(ws: WebSocket, gen: number): void {
    const interval = this.options.pingIntervalMs ?? 20_000
    let alive = true
    ws.on("pong", () => {
      alive = true
    })
    const tick = () => {
      if (gen !== this.generation) return
      if (!alive) {
        this.log("No answer from the server; reconnecting")
        ws.terminate()
        this.disconnected()
        return
      }
      alive = false
      try {
        ws.ping()
      } catch {
        // closing; the close event follows
      }
      this.pingTimer = setTimeout(tick, interval)
    }
    this.pingTimer = setTimeout(tick, interval)
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer)
    this.heartbeatTimer = null
    const seconds = this.heartbeatSeconds
    if (seconds === null || seconds <= 0 || this.state !== "connected") return
    const ms = seconds * (this.options.msPerSecond ?? 1_000)
    const tick = () => {
      try {
        this.send(this.options.heartbeat())
      } catch (e) {
        this.log(`Heartbeat failed: ${String(e)}`)
      }
      this.heartbeatTimer = setTimeout(tick, ms)
    }
    this.heartbeatTimer = setTimeout(tick, ms)
  }

  private disconnected(): void {
    this.generation++ // ignore anything else from this socket
    this.socket = null
    this.clearTimers()
    if (this.stopped) {
      this.setState("disconnected", null)
      return
    }
    const delay = this.backoff.next()
    const retryAt = Date.now() + delay
    this.setState("disconnected", retryAt)
    this.log(`Reconnecting in ${Math.round(delay / 1000)}s`)
    this.reconnectTimer = setTimeout(() => {
      if (!this.stopped && this.state === "disconnected") this.connect()
    }, delay)
  }

  private updateRequired(frame: UpdateRequiredFrame | null): void {
    this.stopped = true
    this.generation++
    this.clearTimers()
    this.socket = null
    this.setState("update_required", null)
    this.options.onUpdateRequired?.(frame)
  }

  private unauthorized(): void {
    this.stopped = true
    this.generation++
    this.clearTimers()
    this.socket = null
    this.setState("unauthorized", null)
  }
}
