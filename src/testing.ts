/** Test helpers (not part of the bundle). */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SqliteChatDb } from "./chatdb/ChatDb.js"
import { FixtureChatDb } from "./chatdb/fixture.js"
import { Engine, type EngineTimings } from "./engine/Engine.js"
import { FileStateStore } from "./engine/state.js"
import { FakeMessages, type MessagesSender } from "./messages/MessagesApp.js"
import type { MacDeviceFrame, MacSendFrame } from "./protocol.js"
import { ReopeningChatDb } from "./runtime.js"
import type { ExecResult } from "./system/exec.js"

export const tempDir = (): { readonly path: string; readonly cleanup: () => void } => {
  const path = mkdtempSync(join(tmpdir(), "simline-mac-test-"))
  return { path, cleanup: () => rmSync(path, { recursive: true, force: true }) }
}

export const T0 = Date.UTC(2026, 10, 28, 12, 0, 0)

export const sendFrame = (overrides: Partial<MacSendFrame> = {}): MacSendFrame => ({
  type: "send",
  id: "msg_01",
  to: "+15551234567",
  body: "Hello from Simline",
  attempt: 1,
  expiresAt: new Date(T0 + 3_600_000).toISOString(),
  ...overrides
})

/** An Exec that records calls and answers from a script. */
export const recordingExec = (answer: (file: string, args: ReadonlyArray<string>) => Partial<ExecResult> = () => ({})) => {
  const calls: Array<{ readonly file: string; readonly args: ReadonlyArray<string> }> = []
  const exec = async (file: string, args: ReadonlyArray<string>): Promise<ExecResult> => {
    calls.push({ file, args })
    return { code: 0, stdout: "", stderr: "", timedOut: false, ...answer(file, args) }
  }
  return { exec, calls }
}

export interface Harness {
  readonly dir: string
  readonly fixture: FixtureChatDb
  readonly chatDb: ReopeningChatDb
  readonly frames: Array<MacDeviceFrame>
  readonly fake: FakeMessages
  engine: Engine
  now: number
  connected: boolean
  /** A new Engine on the same state file: a process restart. */
  restart(sender?: MessagesSender): Engine
  statuses(): Array<Extract<MacDeviceFrame, { type: "status" }>>
  /** Runs the pump until it has nothing to do right now. */
  drain(): Promise<void>
  close(): void
}

export const harness = async (
  options: {
    readonly sender?: (fixture: FixtureChatDb) => MessagesSender
    readonly fakeOptions?: ConstructorParameters<typeof FakeMessages>[1]
    readonly timings?: Partial<EngineTimings>
    readonly pairedAtMs?: number
  } = {}
): Promise<Harness> => {
  const dir = tempDir()
  const fixture = await FixtureChatDb.create(join(dir.path, "chat.db"))
  const chatDb = new ReopeningChatDb(() => SqliteChatDb.open(fixture.path))
  const fake = new FakeMessages(fixture, options.fakeOptions)
  const frames: Array<MacDeviceFrame> = []
  const make = (sender: MessagesSender): Engine =>
    new Engine({
      store: new FileStateStore(join(dir.path, "state.json")),
      sender,
      chatDb,
      link: () => (h.connected ? (frame) => (frames.push(frame), true) : null),
      pairedAtMs: options.pairedAtMs ?? T0 - 60_000,
      clock: () => h.now,
      ...(options.timings ? { timings: options.timings } : {})
    })
  const h: Harness = {
    dir: dir.path,
    fixture,
    chatDb,
    frames,
    fake,
    now: T0,
    connected: true,
    engine: undefined as unknown as Engine,
    restart(sender) {
      chatDb.invalidate()
      h.engine = make(sender ?? options.sender?.(fixture) ?? fake)
      return h.engine
    },
    statuses: () => frames.filter((f): f is Extract<MacDeviceFrame, { type: "status" }> => f.type === "status"),
    async drain() {
      for (let i = 0; i < 50; i++) {
        const next = await h.engine.pump()
        if (next === null || next > h.now) return
      }
      throw new Error("pump did not settle")
    },
    close() {
      chatDb.invalidate()
      fixture.close()
      dir.cleanup()
    }
  }
  h.engine = make(options.sender?.(fixture) ?? fake)
  return h
}
