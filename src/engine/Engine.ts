import type { ChatDb, ChatRow } from "../chatdb/ChatDb.js"
import type { MessagesSender, SendOutcome } from "../messages/MessagesApp.js"
import {
  MAC_SIM_SLOT,
  MAX_BODY_LENGTH,
  type MacDeviceFrame,
  type MacInboundFrame,
  type MacSendFrame,
  type MessageChannel,
  type StatusFrame
} from "../protocol.js"
import { emptyState, type EngineState, type OutboundMessage, type StateStore } from "./state.js"

/** `status.errorCode` values Simline for Mac reports itself (Messages' own codes are `MESSAGES_ERROR_<n>`). */
export const ErrorCodes = {
  EXPIRED: "EXPIRED",
  CANCELLED: "CANCELLED",
  EMPTY_BODY: "EMPTY_BODY",
  BODY_TOO_LONG: "BODY_TOO_LONG",
  INVALID_EXPIRES_AT: "INVALID_EXPIRES_AT",
  /** No chat.db row for the text appeared, or it never left "sending". */
  SEND_TIMEOUT: "SEND_TIMEOUT",
  /** Messages can't be read (no Full Disk Access), so the outcome could not be checked; not sent. */
  CHAT_DB_UNAVAILABLE: "CHAT_DB_UNAVAILABLE",
  /** Sending is turned off for this Mac in the dashboard (`config.sims[0].sendingEnabled: false`). */
  SIM_DISABLED: "SIM_DISABLED",
  messagesError: (n: number) => `MESSAGES_ERROR_${n}`
} as const

export interface EngineTimings {
  /** After the script returns, how long to wait for the text's row to show up in chat.db. */
  readonly rowWaitMs: number
  /** After the hand-off, how long the row may stay "sending" before the text counts as failed. */
  readonly resultWaitMs: number
  /** How often to look at chat.db while a text is in flight. */
  readonly inFlightPollMs: number
  readonly rateWindowMs: number
  /** Finished messages are remembered this long to deduplicate re-dispatched `send` frames. */
  readonly tombstoneMs: number
  /** Status frames are re-sent after a reconnect if handed to a socket less than this ago. */
  readonly statusResendWindowMs: number
  /** Unacked inbound texts are re-sent after this long. */
  readonly inboundResendMs: number
  /** Max chat.db rows read per inbound poll. */
  readonly inboundBatch: number
}

export const DEFAULT_TIMINGS: EngineTimings = {
  rowWaitMs: 60_000,
  resultWaitMs: 10 * 60_000,
  inFlightPollMs: 1_000,
  rateWindowMs: 60_000,
  tombstoneMs: 7 * 24 * 3_600_000,
  statusResendWindowMs: 10 * 60_000,
  inboundResendMs: 60_000,
  inboundBatch: 200
}

/** Opens chat.db on demand; throws `ChatDbUnavailable` when it can't. */
export interface ChatDbSource {
  get(): Promise<ChatDb>
  /** Drop the connection after an error; the next `get` reopens. */
  invalidate(): void
}

export interface EngineDeps {
  readonly store: StateStore
  readonly sender: MessagesSender
  readonly chatDb: ChatDbSource
  /** The live socket, or null. Returns false if the frame could not be written. */
  readonly link: () => ((frame: MacDeviceFrame) => boolean) | null
  /** Texts received before this (Unix ms) are history and are never uploaded. */
  readonly pairedAtMs: number
  readonly clock?: () => number
  readonly log?: (message: string) => void
  readonly timings?: Partial<EngineTimings>
}

/** Serialises async sections. */
class Lock {
  private tail: Promise<unknown> = Promise.resolve()
  run<A>(f: () => A | Promise<A>): Promise<A> {
    const result = this.tail.then(f)
    this.tail = result.catch(() => undefined)
    return result
  }
}

const omit = <T extends object, K extends keyof T>(value: T, ...keys: ReadonlyArray<K>): Omit<T, K> => {
  const copy = { ...value }
  for (const k of keys) delete copy[k]
  return copy
}

/** Handles compare by last 10 digits for numbers, case-insensitively for email addresses. */
export const sameHandle = (a: string | null, b: string): boolean => {
  if (a === null) return false
  if (a.includes("@") || b.includes("@")) return a.trim().toLowerCase() === b.trim().toLowerCase()
  const da = a.replace(/\D/g, "")
  const db = b.replace(/\D/g, "")
  if (da.length === 0 || db.length === 0) return false
  if (da.length >= 10 && db.length >= 10) return da.slice(-10) === db.slice(-10)
  return da === db
}

const normalizeText = (s: string): string => s.normalize("NFC").replace(/\r\n?/g, "\n").trim()

/** Whether an outgoing chat.db row is the text `m`. */
export const rowMatches = (m: Pick<OutboundMessage, "to" | "body">, row: ChatRow): boolean => {
  if (!row.isFromMe) return false
  if (!sameHandle(row.handle, m.to) && !sameHandle(row.chatIdentifier, m.to)) return false
  // A row whose text can't be decoded still matches on the recipient: sends are serialised.
  return row.text === null || normalizeText(row.text) === normalizeText(m.body)
}

const channelOf = (service: string | null): MessageChannel => (service === "iMessage" ? "imessage" : "sms")

/** A protocol-valid `in_…` id that is stable for one chat.db row. */
export const inboundLocalId = (row: Pick<ChatRow, "guid" | "rowId">): string => {
  const alnum = row.guid.replace(/[^A-Za-z0-9]/g, "")
  return `in_${alnum.length > 0 ? alnum : `row${row.rowId}`}`
}

/**
 * The outbound queue and inbound outbox of Simline for Mac. Mirrors the Android SmsEngine
 * guarantees (the Simline device protocol "Message lifecycle"):
 *
 *  - A `send` is acked only once it is on disk; duplicates (same id, same or older attempt)
 *    are acked again and nothing else.
 *  - A message is marked as handed to Messages *before* `osascript` runs, so a crash can never
 *    send it twice. After a restart it is resolved from chat.db, or fails with SEND_TIMEOUT.
 *  - One final status per message: `sent` once its chat.db row is sent without error, `failed`
 *    with a reason otherwise. Never `delivered`: Messages gives no delivery reports for SMS.
 *  - Texts go to Messages one at a time, within `sendRatePerMinute`.
 *  - Incoming texts are persisted with the chat.db cursor in one write, then re-sent until the
 *    server's `inboundAck`.
 */
export class Engine {
  private readonly lock = new Lock()
  private readonly clock: () => number
  private readonly log: (message: string) => void
  private readonly t: EngineTimings
  private state: EngineState | null = null

  constructor(private readonly deps: EngineDeps) {
    this.clock = deps.clock ?? Date.now
    this.log = deps.log ?? (() => {})
    this.t = { ...DEFAULT_TIMINGS, ...deps.timings }
  }

  /** Last persisted state. */
  get snapshot(): EngineState {
    return this.state ?? emptyState()
  }

  /** Texts waiting for or in Messages (for `heartbeat.queueDepth`). */
  queueDepth(): number {
    return Object.values(this.snapshot.outbound).filter((m) => m.phase !== "done").length
  }

  // ── Server frames ──────────────────────────────────────────────────────────

  onSend(frame: MacSendFrame): Promise<void> {
    return this.lock.run(() => {
      let s = this.load()
      const now = this.clock()
      const existing = s.outbound[frame.id]
      if (existing && (existing.attempt >= frame.attempt || existing.phase !== "done")) {
        // Re-dispatch of something we hold (our ack was lost), or a new attempt while the old
        // one is still with Messages: ack again, change nothing.
        this.write({ type: "ack", id: frame.id })
        return
      }
      const expiresAtMs = Date.parse(frame.expiresAt)
      const channel = frame.channel ?? "sms"
      const message: OutboundMessage = {
        id: frame.id,
        attempt: frame.attempt,
        to: frame.to,
        body: frame.body,
        channel,
        expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : 0,
        seq: s.nextSeq,
        acceptedAtMs: now,
        phase: "queued",
        service: channel === "imessage" ? "iMessage" : "SMS"
      }
      s = { ...s, nextSeq: s.nextSeq + 1, outbound: { ...s.outbound, [message.id]: message } }
      const rejection = !Number.isFinite(expiresAtMs)
        ? ErrorCodes.INVALID_EXPIRES_AT
        : frame.body.trim().length === 0
          ? ErrorCodes.EMPTY_BODY
          : frame.body.length > MAX_BODY_LENGTH
            ? ErrorCodes.BODY_TOO_LONG
            : null
      // Never a silent drop: accepted, then failed with the reason.
      if (rejection) s = this.finish(s, message, "failed", rejection, now)
      this.commit(s) // on disk before the ack
      this.write({ type: "ack", id: frame.id })
      this.flushLocked()
    })
  }

  /** Cancels a message Messages hasn't been given yet. */
  onCancel(id: string): Promise<void> {
    return this.lock.run(() => {
      const s = this.load()
      const m = s.outbound[id]
      if (!m || m.phase !== "queued") return
      this.commit(this.finish(s, m, "failed", ErrorCodes.CANCELLED, this.clock()))
      this.flushLocked()
    })
  }

  /**
   * `config`: the rate limit, and (when `sims` is present) whether the dashboard turned sending
   * off for this Mac's one SIM, slot 0. A `config` without `sims` leaves that unchanged.
   */
  onConfig(sendRatePerMinute: number, sims?: ReadonlyArray<{ readonly slot: number; readonly sendingEnabled: boolean }>): Promise<void> {
    return this.lock.run(() => {
      const s = this.load()
      const rate = Math.max(1, Math.floor(sendRatePerMinute))
      const disabled = sims === undefined ? (s.simSendingDisabled ?? false) : sims.find((c) => c.slot === MAC_SIM_SLOT)?.sendingEnabled === false
      if (s.sendRatePerMinute !== rate || (s.simSendingDisabled ?? false) !== disabled) {
        this.commit({ ...omit(s, "simSendingDisabled"), sendRatePerMinute: rate, ...(disabled ? { simSendingDisabled: true } : {}) })
      }
    })
  }

  onInboundAck(localId: string): Promise<void> {
    return this.lock.run(() => {
      const s = this.load()
      if (!s.inbound.some((p) => p.frame.localId === localId)) return
      this.commit({ ...s, inbound: s.inbound.filter((p) => p.frame.localId !== localId) })
    })
  }

  /** After every (re)connect: re-send recent statuses and every unacked inbound text. */
  onLinkOpen(): Promise<void> {
    return this.lock.run(() => {
      const s = this.load()
      const now = this.clock()
      const statusOutbox = s.statusOutbox
        .filter((p) => p.handedOffAtMs === null || p.handedOffAtMs > now - this.t.statusResendWindowMs)
        .map((p) => ({ ...p, handedOffAtMs: null }))
      this.commit({ ...s, statusOutbox, inbound: s.inbound.map((p) => ({ ...p, sentAtMs: null })) })
      this.flushLocked()
    })
  }

  // ── Outbound ───────────────────────────────────────────────────────────────

  /**
   * Expires and resolves messages, then hands the next queued one to Messages. Returns when it
   * next needs to run (Unix ms), or null when nothing waits on time. Not re-entrant: one
   * driver calls it.
   */
  async pump(): Promise<number | null> {
    const step = await this.lock.run(() => this.pumpLocked())
    if (step.handoff === null) return step.next
    const m = step.handoff
    let outcome: SendOutcome
    try {
      outcome = await this.deps.sender.send({ to: m.to, body: m.body, service: m.service })
    } catch (e) {
      outcome = { ok: false, errorCode: "SCRIPT_ERROR", uncertain: false }
      this.log(`Messages script threw for ${m.id}: ${String(e)}`)
    }
    await this.lock.run(() => this.recordScript(m, outcome))
    return this.clock() // run again now: resolve it and hand the next one
  }

  private async pumpLocked(): Promise<{ readonly next: number | null; readonly handoff: OutboundMessage | null }> {
    let s = this.load()
    const now = this.clock()
    let next: number | null = null
    const wakeAt = (t: number) => {
      next = next === null ? t : Math.min(next, t)
    }

    // Expiry and housekeeping.
    for (const m of Object.values(s.outbound)) {
      if (m.phase === "queued" && m.expiresAtMs <= now) s = this.finish(s, m, "failed", ErrorCodes.EXPIRED, now)
      if (m.phase === "done" && (m.finishedAtMs ?? now) + this.t.tombstoneMs <= now) {
        const { [m.id]: _gone, ...rest } = s.outbound
        s = { ...s, outbound: rest }
      }
    }
    s = {
      ...s,
      sendLog: s.sendLog.filter((t) => t > now - this.t.rateWindowMs),
      statusOutbox: s.statusOutbox.filter((p) => p.handedOffAtMs === null || p.handedOffAtMs > now - this.t.statusResendWindowMs)
    }

    // Messages in flight: look for their chat.db rows.
    const inFlight = Object.values(s.outbound).filter((m) => m.phase === "handed")
    if (inFlight.length > 0) {
      s = await this.resolveInFlight(s, inFlight, now)
      if (Object.values(s.outbound).some((m) => m.phase === "handed")) wakeAt(now + this.t.inFlightPollMs)
    }
    if (s !== this.state) this.commit(s)
    this.flushLocked()
    s = this.load() // includes the hand-off marks the flush wrote

    // One text at a time: wait until the previous one's row is identified.
    const unmatched = Object.values(s.outbound).some((m) => m.phase === "handed" && m.matchedRowId === undefined)
    const queued = Object.values(s.outbound)
      .filter((m) => m.phase === "queued")
      .sort((a, b) => a.seq - b.seq)
    for (const m of queued) wakeAt(m.expiresAtMs)
    const head = queued[0]
    if (head && s.simSendingDisabled) {
      // Safety net like Android: the server should not dispatch while sending is off.
      this.commit(this.finish(s, head, "failed", ErrorCodes.SIM_DISABLED, now))
      this.flushLocked()
      return { next: now, handoff: null }
    }
    if (unmatched || !head) return { next, handoff: null }
    if (s.sendLog.length >= s.sendRatePerMinute) {
      wakeAt(Math.min(...s.sendLog) + this.t.rateWindowMs)
      return { next, handoff: null }
    }

    let rowIdBefore: number
    try {
      rowIdBefore = (await this.deps.chatDb.get()).maxRowId()
    } catch (e) {
      this.deps.chatDb.invalidate()
      this.log(`Messages database unavailable; not sending ${head.id}: ${String(e)}`)
      this.commit(this.finish(s, head, "failed", ErrorCodes.CHAT_DB_UNAVAILABLE, now))
      this.flushLocked()
      return { next: now, handoff: null }
    }
    const handed: OutboundMessage = { ...head, phase: "handed", rowIdBefore, handedAtMs: now }
    // On disk BEFORE Messages sees it: a crash from here on means "unknown", never "sent twice".
    this.commit({ ...s, outbound: { ...s.outbound, [handed.id]: handed }, sendLog: [...s.sendLog, now] })
    return { next, handoff: handed }
  }

  private recordScript(m: OutboundMessage, outcome: SendOutcome): void {
    const s = this.load()
    const current = s.outbound[m.id]
    if (!current || current.attempt !== m.attempt || current.phase !== "handed") return
    const now = this.clock()
    if (outcome.ok || outcome.uncertain) {
      if (!outcome.ok) this.log(`Messages didn't confirm ${m.id} (${outcome.errorCode}); checking the Messages database`)
      this.commit({ ...s, outbound: { ...s.outbound, [m.id]: { ...current, scriptDoneAtMs: now } } })
      return
    }
    this.log(`Messages refused ${m.id} via ${m.service}: ${outcome.errorCode}`)
    this.commit(this.failOrFallBack(s, current, outcome.errorCode, now))
    this.flushLocked()
  }

  private async resolveInFlight(s0: EngineState, inFlight: ReadonlyArray<OutboundMessage>, now: number): Promise<EngineState> {
    let db: ChatDb
    try {
      db = await this.deps.chatDb.get()
    } catch {
      this.deps.chatDb.invalidate()
      // Can't look; only the overall deadline applies.
      let s = s0
      for (const m of inFlight) {
        if ((m.handedAtMs ?? now) + this.t.resultWaitMs <= now) s = this.finish(s, m, "failed", ErrorCodes.SEND_TIMEOUT, now)
      }
      return s
    }
    let s = s0
    const claimed = new Set(Object.values(s.outbound).flatMap((m) => (m.matchedRowId === undefined ? [] : [m.matchedRowId])))
    for (const m0 of [...inFlight].sort((a, b) => a.seq - b.seq)) {
      let m = m0
      let row: ChatRow | null
      try {
        if (m.matchedRowId !== undefined) {
          row = db.row(m.matchedRowId)
        } else {
          row = db.outgoingAfter(m.rowIdBefore ?? 0, 500).find((r) => !claimed.has(r.rowId) && rowMatches(m, r)) ?? null
          if (row) {
            claimed.add(row.rowId)
            m = { ...m, matchedRowId: row.rowId }
            s = { ...s, outbound: { ...s.outbound, [m.id]: m } }
          }
        }
      } catch (e) {
        this.deps.chatDb.invalidate()
        this.log(`Messages database read failed: ${String(e)}`)
        return s
      }
      if (row && row.error !== 0) {
        s = this.failOrFallBack(s, m, ErrorCodes.messagesError(row.error), now)
      } else if (row?.isSent) {
        s = this.finish(s, { ...m, sentChannel: channelOf(row.service) }, "sent", null, now)
      } else if (!row && m.scriptDoneAtMs !== undefined && m.scriptDoneAtMs + this.t.rowWaitMs <= now) {
        s = this.finish(s, m, "failed", ErrorCodes.SEND_TIMEOUT, now)
      } else if ((m.handedAtMs ?? now) + this.t.resultWaitMs <= now) {
        s = this.finish(s, m, "failed", ErrorCodes.SEND_TIMEOUT, now)
      }
    }
    return s
  }

  /** `sms_or_imessage`: an SMS that Messages refused or that failed goes again as iMessage. */
  private failOrFallBack(s: EngineState, m: OutboundMessage, errorCode: string, now: number): EngineState {
    if (m.channel === "sms_or_imessage" && m.service === "SMS" && !m.fellBack) {
      this.log(`${m.id}: SMS failed (${errorCode}); trying iMessage`)
      const retry: OutboundMessage = {
        ...omit(m, "rowIdBefore", "handedAtMs", "scriptDoneAtMs", "matchedRowId"),
        phase: "queued",
        service: "iMessage",
        fellBack: true
      }
      return { ...s, outbound: { ...s.outbound, [m.id]: retry } }
    }
    return this.finish(s, m, "failed", errorCode, now)
  }

  private finish(s: EngineState, m: OutboundMessage, state: "sent" | "failed", errorCode: string | null, now: number): EngineState {
    const done: OutboundMessage = {
      ...omit(m, "errorCode"),
      phase: "done",
      body: "",
      finalState: state,
      finishedAtMs: now,
      ...(errorCode === null ? {} : { errorCode })
    }
    const frame: StatusFrame = {
      type: "status",
      id: m.id,
      attempt: m.attempt,
      state,
      parts: 1,
      ...(errorCode === null ? {} : { errorCode }),
      at: new Date(now).toISOString()
    }
    this.log(`${m.id} attempt ${m.attempt}: ${state}${errorCode ? ` (${errorCode})` : ""}`)
    return {
      ...s,
      outbound: { ...s.outbound, [m.id]: done },
      statusOutbox: [...s.statusOutbox, { frame, handedOffAtMs: null }]
    }
  }

  // ── Inbound ────────────────────────────────────────────────────────────────

  /**
   * Reads texts received since the last poll and queues them for the server. Texts dated before
   * pairing, reactions, group events and attachment-only messages are skipped.
   */
  pollInbound(): Promise<number> {
    return this.lock.run(async () => {
      let s = this.load()
      const db = await this.deps.chatDb.get().catch((e: unknown) => {
        this.deps.chatDb.invalidate()
        throw e
      })
      let cursor = s.inboundCursor
      let rows: ReadonlyArray<ChatRow>
      try {
        // First poll after pairing: start after everything dated before pairing.
        if (cursor === null) cursor = db.lastRowIdBefore(this.deps.pairedAtMs)
        rows = db.incomingAfter(cursor, this.t.inboundBatch)
      } catch (e) {
        this.deps.chatDb.invalidate()
        throw e
      }
      const known = new Set(s.inbound.map((p) => p.frame.localId))
      const added: Array<MacInboundFrame> = []
      for (const row of rows) {
        cursor = Math.max(cursor, row.rowId)
        const frame = this.toInbound(row)
        if (!frame || known.has(frame.localId)) continue
        known.add(frame.localId)
        added.push(frame)
      }
      if (cursor !== s.inboundCursor || added.length > 0) {
        s = { ...s, inboundCursor: cursor, inbound: [...s.inbound, ...added.map((frame) => ({ frame, sentAtMs: null }))] }
        this.commit(s) // cursor and texts together: none lost, none read twice
        if (added.length > 0) this.log(`${added.length} new text${added.length === 1 ? "" : "s"} received`)
      }
      this.flushLocked()
      return added.length
    })
  }

  private toInbound(row: ChatRow): MacInboundFrame | null {
    if (row.isFromMe || row.associatedMessageType !== 0 || row.itemType !== 0) return null
    if (row.dateMs < this.deps.pairedAtMs) return null // history: never uploaded
    const from = row.handle ?? row.chatIdentifier
    // U+FFFC marks an attachment; attachments themselves are not forwarded.
    const body = (row.text ?? "").replace(/￼/g, "")
    if (!from || body.trim().length === 0) return null
    return {
      type: "inbound",
      localId: inboundLocalId(row),
      from,
      body,
      simSlot: MAC_SIM_SLOT,
      receivedAt: new Date(Math.floor(row.dateMs)).toISOString(),
      // Omitted = SMS (RCS goes as SMS too).
      ...(channelOf(row.service) === "imessage" ? { channel: "imessage" as const } : {})
    }
  }

  // ── Link ───────────────────────────────────────────────────────────────────

  /** Hands pending frames to the socket. */
  flush(): Promise<void> {
    return this.lock.run(() => {
      this.load()
      this.flushLocked()
    })
  }

  private flushLocked(): void {
    const s = this.state
    const send = this.deps.link()
    if (!s || !send) return
    const now = this.clock()
    let changed = false
    const statusOutbox = [...s.statusOutbox]
    for (let i = 0; i < statusOutbox.length; i++) {
      const p = statusOutbox[i]
      if (!p || p.handedOffAtMs !== null) continue
      if (!send(p.frame)) break
      statusOutbox[i] = { ...p, handedOffAtMs: now }
      changed = true
    }
    const inbound = [...s.inbound]
    for (let i = 0; i < inbound.length; i++) {
      const p = inbound[i]
      if (!p || (p.sentAtMs !== null && p.sentAtMs > now - this.t.inboundResendMs)) continue
      if (!send(p.frame)) break
      inbound[i] = { ...p, sentAtMs: now }
      changed = true
    }
    if (changed) this.commit({ ...s, statusOutbox, inbound })
  }

  private write(frame: MacDeviceFrame): void {
    this.deps.link()?.(frame)
  }

  // ── Persistence ────────────────────────────────────────────────────────────

  /** Loads the state once; texts that were with Messages when the app stopped are resolved from chat.db. */
  private load(): EngineState {
    if (this.state) return this.state
    const loaded = this.deps.store.read()
    const now = this.clock()
    let s = loaded
    for (const m of Object.values(loaded.outbound)) {
      // The script's outcome died with the process: start the chat.db timeout now. Never re-send.
      if (m.phase === "handed" && m.scriptDoneAtMs === undefined) {
        s = { ...s, outbound: { ...s.outbound, [m.id]: { ...m, scriptDoneAtMs: now } } }
      }
    }
    if (s !== loaded) this.deps.store.write(s)
    this.state = s
    return s
  }

  private commit(s: EngineState): void {
    this.deps.store.write(s)
    this.state = s
  }
}

