import { Schema } from "effect"
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs"
import { MacInboundFrame, MessageChannel, SendChannel, StatusFrameSchema } from "../protocol.js"

/**
 * Everything Simline for Mac must not lose across a crash, in one JSON document written
 * atomically (temp file + fsync + rename): the outbound queue, statuses not yet handed to the
 * socket, inbound texts the server hasn't acked, and the chat.db cursor.
 */

export const OutboundPhase = Schema.Literals(["queued", "handed", "done"])
export type OutboundPhase = typeof OutboundPhase.Type

const Int = Schema.Number.pipe(Schema.check(Schema.isInt()))
const Service = Schema.Literals(["SMS", "iMessage"])

export const OutboundMessage = Schema.Struct({
  id: Schema.String,
  attempt: Int,
  to: Schema.String,
  /** Cleared once the message is done: no copies beyond the queue. */
  body: Schema.String,
  channel: SendChannel,
  expiresAtMs: Int,
  seq: Int,
  acceptedAtMs: Int,
  phase: OutboundPhase,
  /** Service for the current (or next) hand-off. */
  service: Service,
  /** SMS was tried and failed; this is the iMessage fallback of `sms_or_imessage`. */
  fellBack: Schema.optionalKey(Schema.Boolean),
  /** chat.db MAX(ROWID) right before the hand-off: our row comes after it. */
  rowIdBefore: Schema.optionalKey(Int),
  handedAtMs: Schema.optionalKey(Int),
  /** The `osascript` call finished (or its outcome is unknown); chat.db timeouts run from here. */
  scriptDoneAtMs: Schema.optionalKey(Int),
  /** The chat.db row that is this message. */
  matchedRowId: Schema.optionalKey(Int),
  finalState: Schema.optionalKey(Schema.Literals(["sent", "failed"])),
  /** Channel it went out on, once known. */
  sentChannel: Schema.optionalKey(MessageChannel),
  errorCode: Schema.optionalKey(Schema.String),
  finishedAtMs: Schema.optionalKey(Int)
})
export type OutboundMessage = typeof OutboundMessage.Type

export const PendingStatus = Schema.Struct({
  frame: StatusFrameSchema,
  /** When it was written to a socket; null = not yet. Re-sent after reconnects for a while. */
  handedOffAtMs: Schema.NullOr(Int)
})
export type PendingStatus = typeof PendingStatus.Type

export const PendingInbound = Schema.Struct({
  frame: MacInboundFrame,
  /** Last time it was written to a socket; null = never. */
  sentAtMs: Schema.NullOr(Int)
})
export type PendingInbound = typeof PendingInbound.Type

export const EngineState = Schema.Struct({
  version: Schema.Literal(1),
  outbound: Schema.Record(Schema.String, OutboundMessage),
  nextSeq: Int,
  statusOutbox: Schema.Array(PendingStatus),
  inbound: Schema.Array(PendingInbound),
  /** Last chat.db ROWID looked at for incoming texts; null until the first poll after pairing. */
  inboundCursor: Schema.NullOr(Int),
  /** Hand-off times in the last minute, for `sendRatePerMinute`. */
  sendLog: Schema.Array(Int),
  sendRatePerMinute: Int,
  /** The dashboard turned sending off for this Mac's SIM (slot 0) in `config.sims`. */
  simSendingDisabled: Schema.optionalKey(Schema.Boolean)
})
export type EngineState = typeof EngineState.Type

export const DEFAULT_SEND_RATE_PER_MINUTE = 20

export const emptyState = (): EngineState => ({
  version: 1,
  outbound: {},
  nextSeq: 1,
  statusOutbox: [],
  inbound: [],
  inboundCursor: null,
  sendLog: [],
  sendRatePerMinute: DEFAULT_SEND_RATE_PER_MINUTE
})

export interface StateStore {
  read(): EngineState
  write(state: EngineState): void
}

export class MemoryStateStore implements StateStore {
  constructor(public state: EngineState = emptyState()) {}
  writes = 0
  read(): EngineState {
    return this.state
  }
  write(state: EngineState): void {
    this.writes++
    this.state = state
  }
}

const decodeState = Schema.decodeUnknownSync(Schema.fromJsonString(EngineState))

/** `state.json`, owner-only (0600). A corrupt file is moved aside, never silently overwritten. */
export class FileStateStore implements StateStore {
  constructor(
    readonly path: string,
    private readonly log: (message: string) => void = () => {}
  ) {}

  read(): EngineState {
    let text: string
    try {
      text = readFileSync(this.path, "utf8")
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return emptyState()
      throw e
    }
    try {
      return decodeState(text)
    } catch (e) {
      const aside = `${this.path}.corrupt-${Date.now()}`
      renameSync(this.path, aside)
      this.log(`Saved state was unreadable; moved it to ${aside} and started fresh (${String(e).slice(0, 200)})`)
      return emptyState()
    }
  }

  write(state: EngineState): void {
    const tmp = `${this.path}.tmp`
    const fd = openSync(tmp, "w", 0o600)
    try {
      writeSync(fd, JSON.stringify(state))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, this.path)
  }
}
