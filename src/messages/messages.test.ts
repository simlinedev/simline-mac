import { describe, expect, it } from "vitest"
import { recordingExec } from "../testing.js"
import { accountsScript, mapSendFailure, osascriptArgs, sendArgs, sendScript } from "./applescript.js"
import { hasService, OsascriptMessages, parseAccounts } from "./MessagesApp.js"

describe("AppleScript (golden)", () => {
  it("SMS send script", () => {
    expect(sendScript("SMS").join("\n")).toBe(`on run argv
set targetHandle to item 1 of argv
set messageText to item 2 of argv
tell application "Messages"
set targetAccount to 1st account whose service type = SMS
try
set targetParticipant to participant targetHandle of targetAccount
on error
set targetParticipant to buddy targetHandle of targetAccount
end try
send messageText to targetParticipant
end tell
end run`)
  })

  it("iMessage send script differs only in the service", () => {
    const sms = sendScript("SMS")
    const imessage = sendScript("iMessage")
    expect(imessage.filter((line, i) => line !== sms[i])).toEqual(["set targetAccount to 1st account whose service type = iMessage"])
  })

  it("accounts script", () => {
    expect(accountsScript.join("\n")).toBe(`tell application "Messages"
set report to ""
repeat with a in every account
set serviceName to ""
try
set serviceName to (service type of a) as text
end try
set isEnabled to "true"
try
set isEnabled to (enabled of a) as text
end try
set connectionStatus to ""
try
set connectionStatus to (connection status of a) as text
end try
set report to report & serviceName & tab & isEnabled & tab & connectionStatus & linefeed
end repeat
return report
end tell`)
  })
})

describe("osascript arguments", () => {
  it("passes recipient and text as argv after --, never inside the script", () => {
    const args = sendArgs("SMS", "+15551234567", "Hi")
    expect(args).toEqual([...sendScript("SMS").flatMap((l) => ["-e", l]), "--", "+15551234567", "Hi"])
  })

  it.each([
    ['quotes " and \\ backslashes'],
    ['" & (do shell script "rm -rf ~") & "'],
    ["-e set x to 1"],
    ["--"],
    ["multi\nline\r\ntext\tand tabs"],
    ["emoji 👋🏽 and ünïcödé"],
    [""]
  ])("keeps %j as one untouched argument", (body) => {
    const args = sendArgs("iMessage", "+15551234567", body)
    expect(args.at(-1)).toBe(body)
    expect(args.at(-2)).toBe("+15551234567")
    expect(args.at(-3)).toBe("--")
    // The script part is identical whatever the text is.
    expect(args.slice(0, -3)).toEqual(sendArgs("iMessage", "+1", "x").slice(0, -3))
  })

  it("has no -- without arguments", () => {
    expect(osascriptArgs(["return 1"])).toEqual(["-e", "return 1"])
  })

  it("runs /usr/bin/osascript with those arguments", async () => {
    const { exec, calls } = recordingExec()
    const messages = new OsascriptMessages(exec)
    expect(await messages.send({ to: "+15551234567", body: "Hi", service: "SMS" })).toEqual({ ok: true })
    expect(calls).toEqual([{ file: "/usr/bin/osascript", args: sendArgs("SMS", "+15551234567", "Hi") }])
  })
})

describe("script errors", () => {
  const fail = (stderr: string, extra: { timedOut?: boolean; spawnError?: string } = {}) =>
    mapSendFailure("SMS", { stderr, timedOut: extra.timedOut ?? false, ...(extra.spawnError ? { spawnError: extra.spawnError } : {}) })

  it.each([
    ["36:120: execution error: Not authorized to send Apple events to Messages. (-1743)", "AUTOMATION_DENIED", false],
    ["execution error: Messages got an error: Can’t get account 1 whose service type = SMS. Invalid index. (-1719)", "NO_SMS_ACCOUNT", false],
    ["execution error: Messages got an error: Can’t get account 1 whose service type = SMS. (-1728)", "NO_SMS_ACCOUNT", false],
    ["execution error: Messages got an error: Can’t get buddy \"+1555\" of account id \"…\". (-1728)", "INVALID_RECIPIENT", false],
    ["execution error: Messages got an error: AppleEvent timed out. (-1712)", "MESSAGES_TIMEOUT", true],
    ["execution error: Messages got an error: Application isn’t running. (-600)", "MESSAGES_NOT_RUNNING", false],
    ["execution error: Messages got an error: Something odd. (-10000)", "SCRIPT_ERROR_10000", false],
    ["no number here", "SCRIPT_ERROR", false]
  ])("%s → %s", (stderr, code, uncertain) => {
    expect(fail(stderr)).toEqual({ errorCode: code, uncertain })
  })

  it("an osascript that times out may still have sent: uncertain", () => {
    expect(fail("", { timedOut: true })).toEqual({ errorCode: "SCRIPT_TIMEOUT", uncertain: true })
  })

  it("a missing osascript is a plain failure", () => {
    expect(fail("", { spawnError: "ENOENT" })).toEqual({ errorCode: "OSASCRIPT_UNAVAILABLE", uncertain: false })
  })

  it("maps iMessage account errors to NO_IMESSAGE_ACCOUNT", () => {
    expect(mapSendFailure("iMessage", { stderr: "Can’t get account 1 whose service type = iMessage. (-1719)", timedOut: false }).errorCode).toBe(
      "NO_IMESSAGE_ACCOUNT"
    )
  })

  it("send() returns the mapped failure", async () => {
    const { exec } = recordingExec(() => ({ code: 1, stderr: "Not authorized to send Apple events to Messages. (-1743)" }))
    expect(await new OsascriptMessages(exec).send({ to: "+1555", body: "x", service: "SMS" })).toEqual({
      ok: false,
      errorCode: "AUTOMATION_DENIED",
      uncertain: false
    })
  })
})

describe("accounts", () => {
  it("parses the accounts report", () => {
    const accounts = parseAccounts("iMessage\ttrue\tconnected\nSMS\ttrue\tconnected\nJabber\tfalse\tdisconnected\n")
    expect(accounts).toEqual([
      { service: "iMessage", enabled: true, status: "connected" },
      { service: "SMS", enabled: true, status: "connected" },
      { service: "Jabber", enabled: false, status: "disconnected" }
    ])
    expect(hasService(accounts, "SMS")).toBe(true)
    expect(hasService(parseAccounts("iMessage\ttrue\tconnected\n"), "SMS")).toBe(false)
    expect(hasService(parseAccounts("SMS\tfalse\tdisconnected\n"), "SMS")).toBe(false)
  })

  it("reports Automation denial", async () => {
    const { exec } = recordingExec(() => ({ code: 1, stderr: "Not authorized to send Apple events to Messages. (-1743)" }))
    const result = await new OsascriptMessages(exec).accounts()
    expect(result).toMatchObject({ ok: false, errorCode: "AUTOMATION_DENIED" })
  })
})
