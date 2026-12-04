import { chmodSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { tempDir } from "../testing.js"
import { APPLE_EPOCH_MS, appleDateToIso, appleDateToMs, msToAppleNs, msToAppleSeconds } from "./appleTime.js"
import { decodeAttributedBody, encodeAttributedBody } from "./attributedBody.js"
import { ChatDbUnavailable, SqliteChatDb } from "./ChatDb.js"
import { FixtureChatDb } from "./fixture.js"

const hex = (s: string) => Uint8Array.from(Buffer.from(s.replace(/\s+/g, ""), "hex"))

describe("Apple time", () => {
  it("converts nanoseconds (macOS 10.13+) and seconds (older) since 2001-01-01", () => {
    // 2024-01-01T00:00:00Z = 725760000 s after the Apple epoch.
    expect(appleDateToIso(725_760_000_000_000_000n)).toBe("2024-01-01T00:00:00.000Z")
    expect(appleDateToIso(725_760_000)).toBe("2024-01-01T00:00:00.000Z")
    expect(appleDateToMs(725_760_000_123_456_789n)).toBeCloseTo(Date.UTC(2024, 0, 1) + 123.456789, 3)
    expect(appleDateToMs(0)).toBe(APPLE_EPOCH_MS)
  })

  it("round-trips", () => {
    const ms = Date.UTC(2026, 10, 28, 9, 30, 15, 250)
    expect(appleDateToMs(msToAppleNs(ms))).toBe(ms)
    expect(appleDateToMs(msToAppleSeconds(ms))).toBe(ms - 250)
  })
})

describe("attributedBody", () => {
  // A blob as Messages writes it for "Hello" (macOS 14), byte for byte.
  const REAL_HELLO = hex(`
    040b 73747265616d7479706564 81e8 03 8401 40 848484 12 4e5341747472696275746564537472696e67 00
    8484 08 4e534f626a656374 00 85 92 848484 08 4e53537472696e67 01 94 8401 2b 05 48656c6c6f
    86 8402 6949 01 05 92 848484 0c 4e5344696374696f6e617279 00 94 8401 69 01 92 8496 96 1d
    5f5f6b494d4d657373616765506172744174747269627574654e616d65 86 92 848484 08 4e534e756d626572
    00 8484 07 4e5356616c7565 00 94 8401 2a 8499 99 00 868686`)

  it("decodes a real-shaped blob", () => {
    expect(decodeAttributedBody(REAL_HELLO)).toBe("Hello")
    expect(encodeAttributedBody("Hello")).toEqual(REAL_HELLO)
  })

  it("decodes one-byte, two-byte and four-byte lengths", () => {
    for (const text of ["", "a", "x".repeat(127), "y".repeat(128), "z".repeat(300), "w".repeat(70_000)]) {
      expect(decodeAttributedBody(encodeAttributedBody(text))).toBe(text)
    }
    // 0x81 prefix: 128 bytes as 81 80 00
    const blob = encodeAttributedBody("y".repeat(128))
    const at = Buffer.from(blob).indexOf(Buffer.from("NSString"))
    expect(Array.from(blob.subarray(at + 8, at + 8 + 8))).toEqual([0x01, 0x94, 0x84, 0x01, 0x2b, 0x81, 0x80, 0x00])
  })

  it("counts UTF-8 bytes, not characters", () => {
    const text = "Grüße 👋🏽 — 你好\nline two"
    expect(decodeAttributedBody(encodeAttributedBody(text))).toBe(text)
  })

  it("handles NSMutableString bodies", () => {
    const blob = Buffer.from(encodeAttributedBody("mutable")).toString("latin1").replace("NSString", "NSMutableString")
    expect(decodeAttributedBody(Uint8Array.from(Buffer.from(blob, "latin1")))).toBe("mutable")
  })

  it("returns null for empty, truncated or unrelated blobs", () => {
    expect(decodeAttributedBody(null)).toBeNull()
    expect(decodeAttributedBody(new Uint8Array())).toBeNull()
    expect(decodeAttributedBody(REAL_HELLO.subarray(0, Buffer.from(REAL_HELLO).indexOf("Hello") + 3))).toBeNull()
    expect(decodeAttributedBody(new TextEncoder().encode("NSString but no type tag"))).toBeNull()
    expect(decodeAttributedBody(hex("040b73747265616d7479706564"))).toBeNull()
  })

  it("rejects invalid UTF-8", () => {
    const blob = encodeAttributedBody("ab")
    const at = Buffer.from(blob).indexOf(Buffer.from("ab"))
    blob[at] = 0xff
    expect(decodeAttributedBody(blob)).toBeNull()
  })
})

describe("SqliteChatDb", () => {
  let cleanup = () => {}
  afterEach(() => cleanup())

  const setup = async () => {
    const dir = tempDir()
    const fixture = await FixtureChatDb.create(join(dir.path, "chat.db"))
    const db = await SqliteChatDb.open(fixture.path)
    cleanup = () => {
      db.close()
      fixture.close()
      dir.cleanup()
    }
    return { fixture, db, dir }
  }

  it("reads received and sent rows with handle, chat, service, date and decoded text", async () => {
    const { fixture, db } = await setup()
    const t = Date.UTC(2026, 10, 28, 10, 0, 0)
    const a = fixture.insert({ handle: "+15550000001", text: "text column", dateMs: t, guid: "GUID-A" })
    const b = fixture.insert({ handle: "friend@example.com", service: "iMessage", text: "only attributed", attributedOnly: true, dateMs: t + 1 })
    const c = fixture.insert({ handle: "+15550000002", text: "mine", isFromMe: true, error: 22, isSent: false, dateMs: t + 2 })

    expect(db.maxRowId()).toBe(c)
    expect(db.incomingAfter(0, 10)).toEqual([
      {
        rowId: a, guid: "GUID-A", text: "text column", handle: "+15550000001", chatIdentifier: "+15550000001", service: "SMS",
        dateMs: t, isFromMe: false, error: 0, isSent: false, associatedMessageType: 0, itemType: 0
      },
      expect.objectContaining({ rowId: b, text: "only attributed", handle: "friend@example.com", service: "iMessage" })
    ])
    expect(db.incomingAfter(a, 10).map((r) => r.rowId)).toEqual([b])
    expect(db.outgoingAfter(0, 10)).toEqual([expect.objectContaining({ rowId: c, isFromMe: true, error: 22, isSent: false, text: "mine" })])
    expect(db.row(c)?.error).toBe(22)
    expect(db.row(9999)).toBeNull()
  })

  it("sees rows written after it was opened (WAL)", async () => {
    const { fixture, db } = await setup()
    expect(db.incomingAfter(0, 10)).toEqual([])
    fixture.insert({ handle: "+15550000001", text: "later" })
    expect(db.incomingAfter(0, 10).map((r) => r.text)).toEqual(["later"])
  })

  it("finds the pairing baseline in ns and seconds rows", async () => {
    const { fixture, db } = await setup()
    const t = Date.UTC(2026, 10, 28, 10, 0, 0)
    const old1 = fixture.insert({ handle: "+1555", text: "old", dateMs: t - 1000, dateInSeconds: true })
    const old2 = fixture.insert({ handle: "+1555", text: "old", dateMs: t - 1000 })
    fixture.insert({ handle: "+1555", text: "new", dateMs: t + 1000 })
    expect(db.lastRowIdBefore(t)).toBe(Math.max(old1, old2))
    expect(db.lastRowIdBefore(t - 10_000)).toBe(0)
  })

  it("is read-only", async () => {
    const { db } = await setup()
    const inner = (db as unknown as { db: { exec: (sql: string) => void } }).db
    expect(() => inner.exec("DELETE FROM message")).toThrow(/readonly/i)
  })

  it("reports a missing database", async () => {
    const dir = tempDir()
    cleanup = dir.cleanup
    const error = await SqliteChatDb.open(join(dir.path, "nope.db")).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ChatDbUnavailable)
    expect((error as ChatDbUnavailable).problem).toBe("missing")
  })

  it.skipIf(process.getuid?.() === 0)("reports a database it may not read as a permission problem (like missing Full Disk Access)", async () => {
    const dir = tempDir()
    cleanup = dir.cleanup
    const path = join(dir.path, "chat.db")
    writeFileSync(path, "")
    chmodSync(path, 0o000)
    const error = await SqliteChatDb.open(path).catch((e: unknown) => e)
    expect((error as ChatDbUnavailable).problem).toBe("permission")
  })
})
