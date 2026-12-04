import { execFile } from "node:child_process"

export interface ExecResult {
  /** Exit code; null when the process could not start or was killed. */
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  /** Set when the program could not be started at all (e.g. ENOENT). */
  readonly spawnError?: string
}

export interface ExecOptions {
  readonly timeoutMs?: number
}

/** Runs a program with an argv array (never through a shell). */
export type Exec = (file: string, args: ReadonlyArray<string>, options?: ExecOptions) => Promise<ExecResult>

export const nodeExec: Exec = (file, args, options) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { encoding: "utf8", timeout: options?.timeoutMs ?? 30_000, maxBuffer: 4 * 1024 * 1024, killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        if (!error) return resolve({ code: 0, stdout, stderr, timedOut: false })
        const e = error as NodeJS.ErrnoException & { killed?: boolean; code?: number | string; signal?: string | null }
        if (typeof e.code === "string") {
          return resolve({ code: null, stdout, stderr, timedOut: false, spawnError: e.code })
        }
        resolve({
          code: typeof e.code === "number" ? e.code : null,
          stdout,
          stderr,
          timedOut: e.killed === true && e.signal === "SIGKILL"
        })
      }
    )
  })
