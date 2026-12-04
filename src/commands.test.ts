import { describe, expect, it } from "vitest"
import { cmd, packageUrl, updateCommandFor } from "./commands.js"
import { updateRequiredLines } from "./updates.js"

describe("commands people type", () => {
  it("runs the package from simline.dev", () => {
    expect(packageUrl()).toBe("https://simline.dev/mac/simline-mac.tgz")
    expect(packageUrl("0.2.0")).toBe("https://simline.dev/mac/simline-mac-0.2.0.tgz")
    expect(cmd("doctor")).toBe("npx -y https://simline.dev/mac/simline-mac.tgz doctor")
  })

  it("updates name the version, because npx reuses what it downloaded for a URL before", () => {
    expect(updateCommandFor(200)).toBe("npx -y https://simline.dev/mac/simline-mac-0.2.0.tgz install")
    expect(updateCommandFor(undefined)).toBe("npx -y https://simline.dev/mac/simline-mac.tgz install")
    expect(updateCommandFor(0)).toBe("npx -y https://simline.dev/mac/simline-mac.tgz install")
  })

  it("update-required text falls back to the pinned command when the server sends none", () => {
    const text = updateRequiredLines({ minVersionCode: 200, latestVersionCode: 201 }).join("\n")
    expect(text).toContain("npx -y https://simline.dev/mac/simline-mac-0.2.1.tgz install")
    expect(text).toContain("npx -y https://simline.dev/mac/simline-mac-0.2.1.tgz run")
  })
})
