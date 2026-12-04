/**
 * The AppleScript Simline for Mac runs through `osascript`.
 *
 * User text never becomes part of a script: the scripts are fixed strings, and the
 * recipient and text reach them as `argv` items of the `run` handler:
 *
 *   osascript -e <line 1> -e <line 2> … -- <recipient> <text>
 *
 * `--` ends osascript's option parsing, so a text starting with "-" is still an argument.
 */

/** The Messages service a script sends with. */
export type MessagesService = "SMS" | "iMessage"

/**
 * Sends `item 2 of argv` to `item 1 of argv` with the first account of one service.
 * `participant` is the macOS 11+ term; `buddy` stays as a fallback for systems where
 * `participant` lookup fails for a handle Messages hasn't seen yet.
 */
export const sendScript = (service: MessagesService): ReadonlyArray<string> => [
  "on run argv",
  "set targetHandle to item 1 of argv",
  "set messageText to item 2 of argv",
  'tell application "Messages"',
  `set targetAccount to 1st account whose service type = ${service}`,
  "try",
  "set targetParticipant to participant targetHandle of targetAccount",
  "on error",
  "set targetParticipant to buddy targetHandle of targetAccount",
  "end try",
  "send messageText to targetParticipant",
  "end tell",
  "end run"
]

/**
 * Lists Messages' accounts as `service<TAB>enabled<TAB>connection status` lines (for `doctor`).
 * Each property is read in its own `try`, so one the system doesn't have can't fail the check.
 */
export const accountsScript: ReadonlyArray<string> = [
  'tell application "Messages"',
  'set report to ""',
  "repeat with a in every account",
  'set serviceName to ""',
  "try",
  "set serviceName to (service type of a) as text",
  "end try",
  'set isEnabled to "true"',
  "try",
  "set isEnabled to (enabled of a) as text",
  "end try",
  'set connectionStatus to ""',
  "try",
  "set connectionStatus to (connection status of a) as text",
  "end try",
  "set report to report & serviceName & tab & isEnabled & tab & connectionStatus & linefeed",
  "end repeat",
  "return report",
  "end tell"
]

/** `osascript` argv for a script plus its `run` handler arguments. */
export const osascriptArgs = (script: ReadonlyArray<string>, argv: ReadonlyArray<string> = []): ReadonlyArray<string> => [
  ...script.flatMap((line) => ["-e", line]),
  ...(argv.length > 0 ? ["--", ...argv] : [])
]

export const sendArgs = (service: MessagesService, to: string, body: string): ReadonlyArray<string> =>
  osascriptArgs(sendScript(service), [to, body])

// ── Errors ───────────────────────────────────────────────────────────────────

export interface ScriptFailure {
  /** For `status.errorCode`. */
  readonly errorCode: string
  /**
   * The text may still have been sent (the script timed out after handing it to Messages).
   * The caller must keep watching chat.db instead of failing or falling back.
   */
  readonly uncertain: boolean
}

/** AppleScript error numbers that osascript prints as `… (-1743)` at the end of stderr. */
const errorNumber = (stderr: string): number | null => {
  const match = /\((-?\d+)\)\s*$/.exec(stderr.trim())
  return match?.[1] ? Number(match[1]) : null
}

/** Maps a failed `osascript` run of [sendScript] to a status error code. */
export const mapSendFailure = (
  service: MessagesService,
  result: { readonly stderr: string; readonly timedOut: boolean; readonly spawnError?: string }
): ScriptFailure => {
  if (result.spawnError) return { errorCode: "OSASCRIPT_UNAVAILABLE", uncertain: false }
  if (result.timedOut) return { errorCode: "SCRIPT_TIMEOUT", uncertain: true }
  const n = errorNumber(result.stderr)
  const text = result.stderr
  switch (n) {
    case -1743: // errAEEventNotPermitted: Automation permission for Messages is off
      return { errorCode: "AUTOMATION_DENIED", uncertain: false }
    case -1712: // errAETimeout: Messages took too long to answer; it may still send
      return { errorCode: "MESSAGES_TIMEOUT", uncertain: true }
    case -600: // procNotFound
    case -609: // connectionInvalid
      return { errorCode: "MESSAGES_NOT_RUNNING", uncertain: false }
    case -1719: // errAEIllegalIndex
    case -1728: // errAENoSuchObject
      if (/account/i.test(text) && !/participant|buddy/i.test(text)) {
        return { errorCode: service === "SMS" ? "NO_SMS_ACCOUNT" : "NO_IMESSAGE_ACCOUNT", uncertain: false }
      }
      return { errorCode: "INVALID_RECIPIENT", uncertain: false }
    case -1700: // errAECoercionFail
    case -1708: // errAEEventNotHandled
      return { errorCode: "INVALID_RECIPIENT", uncertain: false }
    case null:
      return { errorCode: "SCRIPT_ERROR", uncertain: false }
    default:
      return { errorCode: `SCRIPT_ERROR_${Math.abs(n)}`, uncertain: false }
  }
}
