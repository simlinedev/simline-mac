import { describe, expect, it } from "vitest"
import { cmd, updateCommandFor } from "./commands.js"
import { updateRequiredLines } from "./updates.js"

describe("commands people type", () => {
  it("runs the newest package from npm", () => {
    expect(cmd("doctor")).toBe("npx @simline/mac@latest doctor")
    expect(cmd("pair KQ74XM")).toBe("npx @simline/mac@latest pair KQ74XM")
  })

  it("updates name the version", () => {
    expect(updateCommandFor(200)).toBe("npx @simline/mac@0.2.0 install")
    expect(updateCommandFor(undefined)).toBe("npx @simline/mac@latest install")
    expect(updateCommandFor(0)).toBe("npx @simline/mac@latest install")
  })

  it("update-required text falls back to the pinned command when the server sends none", () => {
    const text = updateRequiredLines({ minVersionCode: 200, latestVersionCode: 201 }).join("\n")
    expect(text).toContain("npx @simline/mac@0.2.1 install")
    expect(text).toContain("npx @simline/mac@0.2.1 run")
  })
})
