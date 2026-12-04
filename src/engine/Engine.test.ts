import { decodeDeviceFrame } from "@simline/protocol"
import { afterEach, describe, expect, it } from "vitest"
import type { FixtureChatDb } from "../chatdb/fixture.js"
import type { MessagesSender, SendOutcome } from "../messages/MessagesApp.js"
import { encodeMacDeviceFrame } from "../protocol.js"
import { type Harness, harness, sendFrame, T0 } from "../testing.js"
import { inboundLocalId, rowMatches, sameHandle } from "./Engine.js"

let h: Harness
afterEach(() => h?.close())

/** The server's own decoder must accept everything the Mac sends. */
const serverAccepts = (frames: ReadonlyArray<Parameters<typeof encodeMacDeviceFrame>[0]>) => {
  for (const f of frames) expect(() => decodeDeviceFrame(encodeMacDeviceFrame(f))).not.toThrow()
}

/** A sender that records requests and answers from a list (default: like Messages). */
const scriptedSender = (fixture: FixtureChatDb, answers: Array<SendOutcome | "row-error" | "hang">) => {
  const calls: Array<{ to: string; body: string; service: string }> = []
  const sender: MessagesSender = {
    async send(r) {
      calls.push(r)
      const a = answers.shift() ?? { ok: true }
      if (a === "hang") return new Promise<SendOutcome>(() => {})
      if (a === "row-error") {
        fixture.insert({ handle: r.to, service: r.service, text: r.body, isFromMe: true, error: 22, isSent: false })
        return { ok: true }
      }
      if (a.ok) fixture.insert({ handle: r.to, service: r.service, text: r.body, attributedOnly: true, isFromMe: true })
      return a
    },
    async accounts() {
      return { ok: true, accounts: [] }
    }
  }
  return { sender, calls }
}

describe("outbound", () => {
  it("acks only after the send is on disk, then reports sent from the chat.db row", async () => {
    h = await harness()
    await h.engine.onSend(sendFrame())
    expect(h.frames).toEqual([{ type: "ack", id: "msg_01" }])
    expect(h.engine.snapshot.outbound.msg_01?.phase).toBe("queued")

    await h.drain()
    expect(h.fake.sent).toEqual([{ to: "+15551234567", body: "Hello from Simline", service: "SMS" }])
    const [status] = h.statuses()
    expect(status).toMatchObject({ type: "status", id: "msg_01", attempt: 1, state: "sent", parts: 1 })
    expect(status?.errorCode).toBeUndefined()
    expect(h.engine.snapshot.outbound.msg_01).toMatchObject({ phase: "done", finalState: "sent", body: "", sentChannel: "sms" })
    serverAccepts(h.frames)
  })

  it("never reports delivered", async () => {
    h = await harness()
    for (let i = 1; i <= 3; i++) await h.engine.onSend(sendFrame({ id: `msg_${i}`, body: `Text ${i}` }))
    await h.drain()
    h.now += 3_600_000
    await h.drain()
    expect(h.statuses().map((s) => s.state)).toEqual(["sent", "sent", "sent"])
  })

  it("is idempotent by id: a re-dispatched send is acked again and sent once, also after a restart", async () => {
    h = await harness()
    await h.engine.onSend(sendFrame())
    await h.engine.onSend(sendFrame())
    await h.drain()
    h.restart()
    await h.engine.onSend(sendFrame())
    await h.drain()
    expect(h.fake.sent).toHaveLength(1)
    expect(h.frames.filter((f) => f.type === "ack")).toHaveLength(3)
    expect(h.statuses()).toHaveLength(1)
  })

  it("keeps the queue across a restart", async () => {
    h = await harness()
    h.connected = false
    await h.engine.onSend(sendFrame({ id: "msg_a" }))
    await h.engine.onSend(sendFrame({ id: "msg_b", body: "Second" }))
    h.restart()
    h.connected = true
    await h.engine.onLinkOpen()
    await h.drain()
    expect(h.fake.sent.map((s) => s.body)).toEqual(["Hello from Simline", "Second"])
    expect(h.statuses().map((s) => s.id)).toEqual(["msg_a", "msg_b"])
  })

  it("never sends twice when the app dies while Messages has the text", async () => {
    h = await harness({ sender: (f) => scriptedSender(f, ["hang"]).sender })
    await h.engine.onSend(sendFrame())
    void h.engine.pump() // hands it to Messages, which never answers: the process "dies" here
    await new Promise((r) => setTimeout(r, 20))
    expect(h.engine.snapshot.outbound.msg_01?.phase).toBe("handed")

    // Messages did send it before the crash.
    h.fixture.insert({ handle: "+15551234567", text: "Hello from Simline", isFromMe: true, attributedOnly: true })
    const second = scriptedSender(h.fixture, [])
    h.restart(second.sender)
    await h.drain()
    expect(second.calls).toHaveLength(0)
    expect(h.statuses()).toMatchObject([{ id: "msg_01", state: "sent" }])
  })

  it("fails with SEND_TIMEOUT when no row appears after a restart", async () => {
    h = await harness({ sender: (f) => scriptedSender(f, ["hang"]).sender })
    await h.engine.onSend(sendFrame())
    void h.engine.pump()
    await new Promise((r) => setTimeout(r, 20))
    const second = scriptedSender(h.fixture, [])
    h.restart(second.sender)
    await h.drain()
    expect(h.statuses()).toEqual([])
    h.now += 61_000
    await h.drain()
    expect(second.calls).toHaveLength(0)
    expect(h.statuses()).toMatchObject([{ id: "msg_01", state: "failed", errorCode: "SEND_TIMEOUT" }])
  })

  it("reports failed with Messages' error code when the row has an error", async () => {
    h = await harness({ sender: (f) => scriptedSender(f, ["row-error"]).sender })
    await h.engine.onSend(sendFrame())
    await h.drain()
    expect(h.statuses()).toMatchObject([{ state: "failed", errorCode: "MESSAGES_ERROR_22" }])
    serverAccepts(h.frames)
  })

  it("waits while the row is still sending, then reports what it became", async () => {
    let rowId = 0
    h = await harness({
      sender: (f) => ({
        async send(r) {
          rowId = f.insert({ handle: r.to, service: r.service, text: r.body, isFromMe: true, isSent: false })
          return { ok: true }
        },
        async accounts() {
          return { ok: true, accounts: [] }
        }
      })
    })
    await h.engine.onSend(sendFrame())
    await h.drain()
    expect(h.statuses()).toEqual([])
    h.now += 5_000
    h.fixture.update(rowId, { isSent: true })
    await h.drain()
    expect(h.statuses()).toMatchObject([{ state: "sent" }])
  })

  it("fails with SEND_TIMEOUT when the row never leaves sending", async () => {
    h = await harness({
      sender: (f) => ({
        async send(r) {
          f.insert({ handle: r.to, service: r.service, text: r.body, isFromMe: true, isSent: false })
          return { ok: true }
        },
        async accounts() {
          return { ok: true, accounts: [] }
        }
      })
    })
    await h.engine.onSend(sendFrame())
    await h.drain()
    h.now += 9 * 60_000
    await h.drain()
    expect(h.statuses()).toEqual([])
    h.now += 2 * 60_000
    await h.drain()
    expect(h.statuses()).toMatchObject([{ state: "failed", errorCode: "SEND_TIMEOUT" }])
  })

  it("reports a script failure as failed without retrying", async () => {
    const s = { calls: [] as Array<unknown> }
    h = await harness({
      sender: (f) => {
        const x = scriptedSender(f, [{ ok: false, errorCode: "AUTOMATION_DENIED", uncertain: false }])
        s.calls = x.calls
        return x.sender
      }
    })
    await h.engine.onSend(sendFrame())
    await h.drain()
    expect(s.calls).toHaveLength(1)
    expect(h.statuses()).toMatchObject([{ state: "failed", errorCode: "AUTOMATION_DENIED" }])
  })

  it("keeps watching chat.db when the script's outcome is unknown", async () => {
    h = await harness({
      sender: (f) => ({
        async send(r) {
          f.insert({ handle: r.to, service: r.service, text: r.body, isFromMe: true })
          return { ok: false, errorCode: "SCRIPT_TIMEOUT", uncertain: true }
        },
        async accounts() {
          return { ok: true, accounts: [] }
        }
      })
    })
    await h.engine.onSend(sendFrame())
    await h.drain()
    expect(h.statuses()).toMatchObject([{ state: "sent" }])
  })

  it("sends iMessage for channel imessage", async () => {
    h = await harness()
    await h.engine.onSend(sendFrame({ channel: "imessage" }))
    await h.drain()
    expect(h.fake.sent[0]?.service).toBe("iMessage")
    expect(h.engine.snapshot.outbound.msg_01?.sentChannel).toBe("imessage")
  })

  it("sms_or_imessage falls back to iMessage when there is no SMS account", async () => {
    h = await harness({ fakeOptions: { missing: ["SMS"] } })
    await h.engine.onSend(sendFrame({ channel: "sms_or_imessage" }))
    await h.drain()
    expect(h.fake.sent.map((s) => s.service)).toEqual(["iMessage"])
    expect(h.statuses()).toMatchObject([{ state: "sent" }])
  })

  it("sms_or_imessage falls back to iMessage when the SMS row fails, and reports one final status", async () => {
    const x: { calls: Array<{ service: string }> } = { calls: [] }
    h = await harness({
      sender: (f) => {
        const s = scriptedSender(f, ["row-error", { ok: true }])
        x.calls = s.calls
        return s.sender
      }
    })
    await h.engine.onSend(sendFrame({ channel: "sms_or_imessage" }))
    await h.drain()
    expect(x.calls.map((c) => c.service)).toEqual(["SMS", "iMessage"])
    expect(h.statuses()).toMatchObject([{ state: "sent" }])
  })

  it("plain sms does not fall back", async () => {
    h = await harness({ fakeOptions: { missing: ["SMS"] } })
    await h.engine.onSend(sendFrame())
    await h.drain()
    expect(h.fake.sent).toEqual([])
    expect(h.statuses()).toMatchObject([{ state: "failed", errorCode: "NO_SMS_ACCOUNT" }])
  })

  it("respects sendRatePerMinute", async () => {
    h = await harness()
    await h.engine.onConfig(2)
    for (let i = 1; i <= 3; i++) await h.engine.onSend(sendFrame({ id: `msg_${i}`, body: `Text ${i}` }))
    await h.drain()
    expect(h.fake.sent).toHaveLength(2)
    h.now += 59_000
    await h.drain()
    expect(h.fake.sent).toHaveLength(2)
    h.now += 2_000
    await h.drain()
    expect(h.fake.sent).toHaveLength(3)
  })

  it("cancels a queued message but not one Messages already has", async () => {
    h = await harness({ sender: (f) => scriptedSender(f, ["hang"]).sender })
    await h.engine.onSend(sendFrame({ id: "msg_a" }))
    await h.engine.onSend(sendFrame({ id: "msg_b" }))
    void h.engine.pump()
    await new Promise((r) => setTimeout(r, 20))
    await h.engine.onCancel("msg_a")
    await h.engine.onCancel("msg_b")
    expect(h.engine.snapshot.outbound.msg_a?.phase).toBe("handed")
    expect(h.statuses()).toMatchObject([{ id: "msg_b", state: "failed", errorCode: "CANCELLED" }])
  })

  it("expires a message that waited too long, and rejects empty or bad ones", async () => {
    h = await harness()
    h.connected = false
    await h.engine.onSend(sendFrame({ id: "msg_old", expiresAt: new Date(T0 - 1).toISOString() }))
    await h.engine.onSend(sendFrame({ id: "msg_empty", body: "  " }))
    h.connected = true
    await h.drain()
    expect(h.fake.sent).toEqual([])
    expect(h.statuses().map((s) => [s.id, s.errorCode])).toEqual([
      ["msg_empty", "EMPTY_BODY"],
      ["msg_old", "EXPIRED"]
    ])
  })

  it("refuses sends while the dashboard has sending turned off (config.sims), like Android", async () => {
    h = await harness()
    await h.engine.onConfig(20, [{ slot: 0, sendingEnabled: false }])
    await h.engine.onSend(sendFrame({ id: "msg_off" }))
    await h.drain()
    expect(h.fake.sent).toEqual([])
    expect(h.statuses()).toMatchObject([{ id: "msg_off", state: "failed", errorCode: "SIM_DISABLED" }])

    h.restart() // the setting survives a restart
    await h.engine.onSend(sendFrame({ id: "msg_off2" }))
    await h.drain()
    expect(h.statuses().map((s) => s.errorCode)).toEqual(["SIM_DISABLED", "SIM_DISABLED"])

    await h.engine.onConfig(20) // no sims: unchanged
    await h.engine.onSend(sendFrame({ id: "msg_off3" }))
    await h.drain()
    expect(h.fake.sent).toEqual([])

    await h.engine.onConfig(20, [{ slot: 0, sendingEnabled: true }])
    await h.engine.onSend(sendFrame({ id: "msg_on" }))
    await h.drain()
    expect(h.fake.sent).toHaveLength(1)
    expect(h.statuses().at(-1)).toMatchObject({ id: "msg_on", state: "sent" })
  })

  it("does not send when Messages can't be read, so the outcome could never be checked", async () => {
    h = await harness()
    h.fixture.close()
    h.chatDb.invalidate()
    const broken = { ...h.chatDb, get: () => Promise.reject(new Error("unable to open database file")), invalidate() {} }
    const { Engine } = await import("./Engine.js")
    const { MemoryStateStore } = await import("./state.js")
    const frames: Array<unknown> = []
    const engine = new Engine({
      store: new MemoryStateStore(),
      sender: h.fake,
      chatDb: broken,
      link: () => (f) => (frames.push(f), true),
      pairedAtMs: T0,
      clock: () => T0
    })
    await engine.onSend(sendFrame())
    await engine.pump()
    expect(h.fake.sent).toEqual([])
    expect(frames).toContainEqual(expect.objectContaining({ type: "status", state: "failed", errorCode: "CHAT_DB_UNAVAILABLE" }))
    h = await harness() // fresh one for afterEach
  })

  it("keeps statuses until a socket takes them and re-sends recent ones after reconnecting", async () => {
    h = await harness()
    h.connected = false
    await h.engine.onSend(sendFrame())
    await h.drain()
    expect(h.statuses()).toEqual([])
    h.connected = true
    await h.engine.onLinkOpen()
    expect(h.statuses()).toHaveLength(1)
    await h.engine.onLinkOpen() // the server may have missed it: send again (it ignores duplicates)
    expect(h.statuses()).toHaveLength(2)
    h.now += 11 * 60_000
    await h.drain()
    await h.engine.onLinkOpen()
    expect(h.statuses()).toHaveLength(2)
  })
})

describe("inbound", () => {
  const minute = 60_000

  it("forwards only texts received after pairing, with channel and decoded attributedBody", async () => {
    h = await harness({ pairedAtMs: T0 })
    h.fixture.insert({ handle: "+15550000001", text: "old history", dateMs: T0 - 10 * minute })
    h.fixture.insert({ handle: "+15550000001", text: "older history", dateMs: T0 - 1 * minute, service: "iMessage" })
    await h.engine.pollInbound()
    expect(h.frames).toEqual([])

    h.fixture.insert({ handle: "+15550000002", text: "Plain text column", dateMs: T0 + minute, guid: "AAAA-1111" })
    h.fixture.insert({ handle: "user@example.com", text: "Only in attributedBody ✓ 👋", attributedOnly: true, service: "iMessage", dateMs: T0 + 2 * minute })
    h.fixture.insert({ handle: "+15550000003", text: "RCS one", service: "RCS", dateMs: T0 + 3 * minute })
    h.fixture.insert({ handle: "+15550000002", text: "Loved “Plain text column”", associatedMessageType: 2000, dateMs: T0 + 4 * minute })
    h.fixture.insert({ handle: "+15550000002", text: "￼", dateMs: T0 + 5 * minute })
    h.fixture.insert({ handle: "+15550000004", text: "sent by me", isFromMe: true, dateMs: T0 + 6 * minute })
    expect(await h.engine.pollInbound()).toBe(3)

    expect(h.frames).toEqual([
      // SMS: no channel (omitted = sms)
      { type: "inbound", localId: "in_AAAA1111", from: "+15550000002", body: "Plain text column", simSlot: 0, receivedAt: new Date(T0 + minute).toISOString() },
      expect.objectContaining({ from: "user@example.com", body: "Only in attributedBody ✓ 👋", channel: "imessage" }),
      expect.objectContaining({ from: "+15550000003", body: "RCS one" })
    ])
    expect(h.frames[2]).not.toHaveProperty("channel")
    serverAccepts(h.frames)
  })

  it("skips rows dated before pairing even when they arrive later (e.g. a history sync)", async () => {
    h = await harness({ pairedAtMs: T0 })
    await h.engine.pollInbound()
    h.fixture.insert({ handle: "+15550000001", text: "synced history", dateMs: T0 - 24 * 60 * minute })
    h.fixture.insert({ handle: "+15550000001", text: "new", dateMs: T0 + minute })
    await h.engine.pollInbound()
    expect(h.frames.map((f) => (f.type === "inbound" ? f.body : f.type))).toEqual(["new"])
  })

  it("reads old-style dates in seconds", async () => {
    h = await harness({ pairedAtMs: T0 })
    h.fixture.insert({ handle: "+15550000001", text: "seconds", dateMs: T0 + 5_000, dateInSeconds: true })
    await h.engine.pollInbound()
    expect(h.frames).toMatchObject([{ body: "seconds", receivedAt: new Date(T0 + 5_000).toISOString() }])
  })

  it("persists the cursor and unacked texts: re-sent after a restart until inboundAck, never read twice", async () => {
    h = await harness({ pairedAtMs: T0 })
    h.connected = false
    h.fixture.insert({ handle: "+15550000001", text: "one", dateMs: T0 + minute })
    h.fixture.insert({ handle: "+15550000001", text: "two", dateMs: T0 + 2 * minute })
    await h.engine.pollInbound()
    expect(h.frames).toEqual([])

    h.restart()
    h.connected = true
    await h.engine.onLinkOpen()
    await h.engine.pollInbound() // nothing new in chat.db, nothing due again yet
    const sent = h.frames.filter((f) => f.type === "inbound")
    expect(sent.map((f) => (f.type === "inbound" ? f.body : ""))).toEqual(["one", "two"])

    const first = sent[0]
    if (first?.type !== "inbound") throw new Error("expected inbound")
    await h.engine.onInboundAck(first.localId)
    expect(h.engine.snapshot.inbound.map((p) => p.frame.body)).toEqual(["two"])

    h.frames.length = 0
    h.restart()
    await h.engine.onLinkOpen()
    expect(h.frames).toMatchObject([{ type: "inbound", body: "two" }])
  })

  it("re-sends an unacked text after a minute while connected", async () => {
    h = await harness({ pairedAtMs: T0 })
    h.fixture.insert({ handle: "+15550000001", text: "hi", dateMs: T0 + minute })
    await h.engine.pollInbound()
    await h.engine.pollInbound()
    expect(h.frames).toHaveLength(1)
    h.now += 61_000
    await h.engine.pollInbound()
    expect(h.frames).toHaveLength(2)
  })
})

describe("matching", () => {
  it("compares phone numbers by their last 10 digits and emails case-insensitively", () => {
    expect(sameHandle("+15551234567", "+1 (555) 123-4567")).toBe(true)
    expect(sameHandle("5551234567", "+15551234567")).toBe(true)
    expect(sameHandle("+15551234568", "+15551234567")).toBe(false)
    expect(sameHandle("Me@Example.com", "me@example.com")).toBe(true)
    expect(sameHandle(null, "+15551234567")).toBe(false)
    expect(sameHandle("12345", "+12345")).toBe(true)
  })

  it("matches an outgoing row by recipient and normalised text", () => {
    const row = {
      rowId: 1, guid: "G", handle: "+15551234567", chatIdentifier: "+15551234567", service: "SMS", dateMs: 0,
      isFromMe: true, error: 0, isSent: true, associatedMessageType: 0, itemType: 0, text: "Hi\r\nthere "
    }
    expect(rowMatches({ to: "+15551234567", body: "Hi\nthere" }, row)).toBe(true)
    expect(rowMatches({ to: "+15551234567", body: "Other" }, row)).toBe(false)
    expect(rowMatches({ to: "+15551234567", body: "Other" }, { ...row, text: null })).toBe(true)
    expect(rowMatches({ to: "+15559999999", body: "Hi\nthere" }, row)).toBe(false)
    expect(rowMatches({ to: "+15551234567", body: "Hi\nthere" }, { ...row, isFromMe: false })).toBe(false)
  })

  it("derives protocol-valid inbound ids from the row guid", () => {
    expect(inboundLocalId({ guid: "5C1E0E2B-2F8B-4E2A-9C7E-1A2B3C4D5E6F", rowId: 9 })).toBe("in_5C1E0E2B2F8B4E2A9C7E1A2B3C4D5E6F")
    expect(inboundLocalId({ guid: "", rowId: 9 })).toBe("in_row9")
  })
})
