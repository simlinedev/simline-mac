import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
  ANDROID_CAPABILITIES,
  AppVersionPolicy,
  CLOSE_UPDATE_REQUIRED,
  decodeDeviceFrame,
  decodeServerFrame,
  defaultCapabilities,
  encodeServerFrame,
  PairingClaimRequest,
  type PlatformVersionPolicy,
  type ServerFrame,
  updateRequiredFrame,
  updateStatusOf,
  versionNameOf
} from "./index.js"

describe("device frames", () => {
  it("decodes a status frame", () => {
    const frame = decodeDeviceFrame(
      JSON.stringify({ type: "status", id: "msg_01J", attempt: 1, state: "delivered", parts: 2, at: "2026-11-27T10:00:00Z" })
    )
    expect(frame.type).toBe("status")
  })

  it("accepts alphanumeric inbound senders", () => {
    const frame = decodeDeviceFrame(
      JSON.stringify({ type: "inbound", localId: "in_7f3a", from: "MyBank", body: "Code 1234", receivedAt: "2026-11-27T10:00:00Z" })
    )
    expect(frame.type).toBe("inbound")
  })

  it("rejects an unknown state", () => {
    expect(() =>
      decodeDeviceFrame(JSON.stringify({ type: "status", id: "msg_1", attempt: 1, state: "maybe", parts: 1, at: "2026-11-27T10:00:00Z" }))
    ).toThrow()
  })

  it("decodes a hello with and without SIM subscription ids", () => {
    const frame = decodeDeviceFrame(
      JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        appVersionCode: 2,
        sims: [
          { slot: 0, carrier: "Ethio Telecom", isDefault: true, subscriptionId: 3 },
          { slot: 1, carrier: "Safaricom", isDefault: false }
        ],
        battery: { level: 50, charging: false },
        network: "lte"
      })
    )
    expect(frame.type === "hello" ? frame.sims.map((s) => s.subscriptionId) : null).toEqual([3, undefined])
  })

  it("accepts a hello exactly as Android 0.1.0-0.2.1 sends it (no protocolVersion)", () => {
    const frame = decodeDeviceFrame(
      // Captured from the Kotlin encoder (DeviceFrame.Hello(...).encode()) before the fix.
      '{"type":"hello","appVersionCode":201,"sims":[{"slot":0,"carrier":"Safaricom","isDefault":true,"subscriptionId":1}],"battery":{"level":94,"charging":false},"network":"wifi"}'
    )
    expect(frame.type).toBe("hello")
  })

  it("decodes hello.checkins (Android 0.2.2+) and treats it as optional", () => {
    const frame = decodeDeviceFrame(
      '{"type":"hello","protocolVersion":1,"appVersionCode":202,"sims":[],"battery":{"level":50,"charging":false},"network":"wifi","checkins":true}'
    )
    expect(frame.type === "hello" ? frame.checkins : null).toBe(true)
    expect(() =>
      decodeDeviceFrame('{"type":"hello","appVersionCode":202,"sims":[],"battery":{"level":50,"charging":false},"network":"wifi","checkins":"yes"}')
    ).toThrow()
  })

  it("rejects a hello from a newer protocol", () => {
    expect(() =>
      decodeDeviceFrame(
        JSON.stringify({ type: "hello", protocolVersion: 2, appVersionCode: 1, sims: [], battery: { level: 50, charging: false }, network: "wifi" })
      )
    ).toThrow()
  })
})

describe("server frames", () => {
  it("round-trips a send frame", () => {
    const send: ServerFrame = { type: "send", id: "msg_1", to: "+251911234567", body: "Hi", attempt: 1, expiresAt: "2026-11-27T10:00:00Z" }
    expect(decodeServerFrame(encodeServerFrame(send))).toEqual(send)
  })

  it("round-trips a config frame with per-SIM settings", () => {
    const config: ServerFrame = {
      type: "config",
      sendRatePerMinute: 20,
      heartbeatSeconds: 60,
      sims: [
        { slot: 0, label: "Support line", phoneNumber: "+12125550142", sendingEnabled: true, isDefaultSender: true },
        { slot: 1, sendingEnabled: false, isDefaultSender: false }
      ]
    }
    expect(decodeServerFrame(encodeServerFrame(config))).toEqual(config)
  })

  it("still accepts a config frame without sims (older servers)", () => {
    const frame = decodeServerFrame(JSON.stringify({ type: "config", sendRatePerMinute: 20, heartbeatSeconds: 60 }))
    expect(frame).toEqual({ type: "config", sendRatePerMinute: 20, heartbeatSeconds: 60 })
  })

  it("rejects a SIM label over the limit and a non-E.164 SIM number", () => {
    const base = { type: "config", sendRatePerMinute: 20, heartbeatSeconds: 60 }
    expect(() =>
      decodeServerFrame(JSON.stringify({ ...base, sims: [{ slot: 0, label: "x".repeat(65), sendingEnabled: true, isDefaultSender: true }] }))
    ).toThrow()
    expect(() =>
      decodeServerFrame(JSON.stringify({ ...base, sims: [{ slot: 0, phoneNumber: "0911", sendingEnabled: true, isDefaultSender: true }] }))
    ).toThrow()
  })

  it("round-trips a config frame with inbound filters (issue #72)", () => {
    const config: ServerFrame = {
      type: "config",
      sendRatePerMinute: 20,
      heartbeatSeconds: 60,
      inboundFilters: {
        simSlots: [0],
        blockOneTimeCodes: true,
        rules: [
          { id: "r1", action: "block", match: "sender", value: "MyBank" },
          { id: "r2", action: "allow", match: "senderPrefix", value: "+2519" },
          { id: "r3", action: "block", match: "keyword", value: "promo" }
        ],
        updatedAt: 1_790_000_000_000
      }
    }
    expect(decodeServerFrame(encodeServerFrame(config))).toEqual(config)
  })

  it("rejects inbound filter rules that are empty, too long, too many or of an unknown kind", () => {
    const base = { type: "config", sendRatePerMinute: 20, heartbeatSeconds: 60 }
    const filters = (rules: ReadonlyArray<unknown>, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ ...base, inboundFilters: { blockOneTimeCodes: false, rules, updatedAt: 0, ...extra } })
    const rule = { id: "r", action: "block", match: "keyword", value: "x" }
    expect(() => decodeServerFrame(filters([rule]))).not.toThrow()
    expect(() => decodeServerFrame(filters([{ ...rule, value: "" }]))).toThrow()
    expect(() => decodeServerFrame(filters([{ ...rule, value: "x".repeat(65) }]))).toThrow()
    expect(() => decodeServerFrame(filters([{ ...rule, match: "regex" }]))).toThrow()
    expect(() => decodeServerFrame(filters([{ ...rule, action: "mute" }]))).toThrow()
    expect(() => decodeServerFrame(filters(Array.from({ length: 51 }, (_, i) => ({ ...rule, id: `r${i}` }))))).toThrow()
    expect(() => decodeServerFrame(filters([], { simSlots: [9] }))).toThrow()
  })

  it("rejects a non-E.164 recipient", () => {
    expect(() =>
      decodeServerFrame(JSON.stringify({ type: "send", id: "msg_1", to: "0911234567", body: "Hi", attempt: 1, expiresAt: "2026-11-27T10:00:00Z" }))
    ).toThrow()
  })
})

describe("device platforms (iPhone via Simline for Mac)", () => {
  const decodeClaim = Schema.decodeUnknownSync(PairingClaimRequest)
  const mac = { model: "MacBook Air", manufacturer: "Apple", appVersion: "0.1.0", appVersionCode: 1 }

  it("accepts a Mac claim without androidVersion", () => {
    const claim = decodeClaim({ code: "KQ74XM", device: { ...mac, platform: "macos", osVersion: "15.1" } })
    expect(claim.device.platform).toBe("macos")
    expect(claim.device.androidVersion).toBeUndefined()
  })

  it("still requires androidVersion for Android (explicit or default platform)", () => {
    expect(() => decodeClaim({ code: "KQ74XM", device: mac })).toThrow(/androidVersion/)
    expect(() => decodeClaim({ code: "KQ74XM", device: { ...mac, platform: "android" } })).toThrow(/androidVersion/)
    expect(decodeClaim({ code: "KQ74XM", device: { ...mac, androidVersion: "15" } }).device.platform).toBeUndefined()
  })

  it("rejects an unknown platform", () => {
    expect(() => decodeClaim({ code: "KQ74XM", device: { ...mac, platform: "windows" } })).toThrow()
  })

  it("decodes a Mac hello with capabilities and no SIMs", () => {
    const frame = decodeDeviceFrame(
      JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        appVersionCode: 1,
        sims: [],
        battery: { level: 80, charging: true },
        network: "wifi",
        platform: "macos",
        capabilities: { deliveryReports: false, channels: ["sms", "imessage"] }
      })
    )
    expect(frame.type === "hello" ? [frame.platform, frame.capabilities] : null).toEqual([
      "macos",
      { deliveryReports: false, channels: ["sms", "imessage"] }
    ])
  })

  it("rejects capabilities with no channels or an unknown channel", () => {
    const hello = { type: "hello", protocolVersion: 1, appVersionCode: 1, sims: [], battery: { level: 80, charging: true }, network: "wifi" }
    expect(() => decodeDeviceFrame(JSON.stringify({ ...hello, capabilities: { deliveryReports: false, channels: [] } }))).toThrow()
    expect(() => decodeDeviceFrame(JSON.stringify({ ...hello, capabilities: { deliveryReports: false, channels: ["rcs"] } }))).toThrow()
  })

  it("an Android hello without the new fields still decodes and defaults to Android", () => {
    const frame = decodeDeviceFrame(
      JSON.stringify({ type: "hello", protocolVersion: 1, appVersionCode: 1, sims: [], battery: { level: 50, charging: false }, network: "lte" })
    )
    expect(frame.type === "hello" ? [frame.platform, frame.capabilities] : null).toEqual([undefined, undefined])
    expect(defaultCapabilities("android")).toEqual(ANDROID_CAPABILITIES)
    expect(defaultCapabilities("macos")).toEqual({ deliveryReports: false, channels: ["sms", "imessage"] })
  })

  it("decodes an inbound iMessage", () => {
    const frame = decodeDeviceFrame(
      JSON.stringify({ type: "inbound", localId: "in_1", from: "+14155550123", body: "Hi", channel: "imessage", receivedAt: "2026-11-27T10:00:00Z" })
    )
    expect(frame.type === "inbound" ? frame.channel : null).toBe("imessage")
  })

  it("round-trips a send frame with a channel, and rejects an unknown one", () => {
    const send: ServerFrame = {
      type: "send",
      id: "msg_1",
      to: "+14155550123",
      body: "Hi",
      attempt: 1,
      expiresAt: "2026-11-27T10:00:00Z",
      channel: "sms_or_imessage"
    }
    expect(decodeServerFrame(encodeServerFrame(send))).toEqual(send)
    expect(() => decodeServerFrame(JSON.stringify({ ...send, channel: "whatsapp" }))).toThrow()
  })
})

describe("app updates (issue #69)", () => {
  const android: PlatformVersionPolicy = {
    latestVersionCode: 203,
    recommendedVersionCode: 203,
    minSupportedVersionCode: 202,
    updateUrl: "https://play.google.com/store/apps/details?id=dev.simline.app",
    fallbackUrl: "https://simline.dev/android"
  }

  it("classifies versions against the policy", () => {
    expect(updateStatusOf(android, 201)).toBe("update_required")
    expect(updateStatusOf(android, 202)).toBe("update_available")
    expect(updateStatusOf(android, 203)).toBe("current")
    expect(updateStatusOf(android, 300)).toBe("current")
    expect(updateStatusOf({ ...android, minSupportedVersionCode: 0 }, 1)).toBe("update_available")
  })

  it("formats version codes as version names", () => {
    expect(versionNameOf(203)).toBe("0.2.3")
    expect(versionNameOf(10203)).toBe("1.2.3")
    expect(versionNameOf(100)).toBe("0.1.0")
  })

  it("round-trips an updateRequired frame built from the policy", () => {
    const frame = updateRequiredFrame({ ...android, message: "0.2.1 and older drop messages." })
    expect(frame).toEqual({
      type: "updateRequired",
      minVersionCode: 202,
      latestVersionCode: 203,
      updateUrl: android.updateUrl,
      fallbackUrl: android.fallbackUrl,
      message: "0.2.1 and older drop messages."
    })
    expect(decodeServerFrame(encodeServerFrame(frame))).toEqual(frame)
    expect(CLOSE_UPDATE_REQUIRED).toBe(4003)
  })

  it("decodes the optional update fields on config, and config without them", () => {
    const config = decodeServerFrame(
      JSON.stringify({ type: "config", sendRatePerMinute: 20, heartbeatSeconds: 60, latestVersionCode: 203, updateUrl: android.updateUrl })
    )
    expect(config.type === "config" ? config.latestVersionCode : null).toBe(203)
    expect(decodeServerFrame(JSON.stringify({ type: "config", sendRatePerMinute: 20, heartbeatSeconds: 60 }))).not.toHaveProperty(
      "latestVersionCode"
    )
  })

  it("decodes a policy document", () => {
    const decode = Schema.decodeUnknownSync(AppVersionPolicy)
    const macos = {
      latestVersionCode: 100,
      recommendedVersionCode: 100,
      minSupportedVersionCode: 0,
      updateUrl: "https://www.npmjs.com/package/simline-mac"
    }
    expect(decode({ android, macos }).macos.minSupportedVersionCode).toBe(0)
    expect(() => decode({ android: { ...android, minSupportedVersionCode: -1 }, macos })).toThrow()
  })
})
