import { Data } from "effect"
import { statSync } from "node:fs"
import type { DatabaseSync, StatementSync } from "node:sqlite"
import { appleDateToMs, msToAppleNs, msToAppleSeconds } from "./appleTime.js"
import { decodeAttributedBody } from "./attributedBody.js"

/** One `message` row, with the fields Simline for Mac uses. */
export interface ChatRow {
  readonly rowId: number
  readonly guid: string
  /** `text`, else the decoded `attributedBody`; null when neither holds text. */
  readonly text: string | null
  /** `handle.id` of the other party: an E.164 number or an email address. */
  readonly handle: string | null
  /** `chat.chat_identifier` of the row's chat (the handle for 1:1 chats). */
  readonly chatIdentifier: string | null
  /** `message.service`: "SMS", "iMessage" or "RCS". */
  readonly service: string | null
  /** Unix epoch ms. */
  readonly dateMs: number
  readonly isFromMe: boolean
  /** Messages' error code for the row; 0 = none. */
  readonly error: number
  readonly isSent: boolean
  /** Tapbacks and other reactions are non-zero. */
  readonly associatedMessageType: number
  /** Group renames, member changes etc. are non-zero. */
  readonly itemType: number
}

export type ChatDbProblem = "missing" | "permission" | "unreadable"

export class ChatDbUnavailable extends Data.TaggedError("ChatDbUnavailable")<{
  readonly problem: ChatDbProblem
  readonly path: string
  readonly detail: string
}> {}

/** Read-only view of the Messages database. */
export interface ChatDb {
  maxRowId(): number
  /** Largest ROWID of a message dated before `ms`: everything up to it predates pairing. */
  lastRowIdBefore(ms: number): number
  /** Received messages with ROWID > `afterRowId`, oldest first. */
  incomingAfter(afterRowId: number, limit: number): ReadonlyArray<ChatRow>
  /** Messages sent from this Apple ID / iPhone with ROWID > `afterRowId`, oldest first. */
  outgoingAfter(afterRowId: number, limit: number): ReadonlyArray<ChatRow>
  /** One row by ROWID (to re-check a pending send). */
  row(rowId: number): ChatRow | null
  close(): void
}

export const defaultChatDbPath = (home: string): string => `${home}/Library/Messages/chat.db`

type Sqlite = typeof import("node:sqlite")
let sqliteModule: Promise<Sqlite> | undefined
/** Loaded lazily so the CLI can silence Node's "SQLite is experimental" warning first. */
export const loadSqlite = (): Promise<Sqlite> => (sqliteModule ??= import("node:sqlite"))

const SELECT = `
SELECT m.ROWID AS rowId, m.guid AS guid, m.text AS text, m.attributedBody AS attributedBody,
       m.service AS service, m.date AS date, m.is_from_me AS isFromMe, m.error AS error,
       m.is_sent AS isSent, m.associated_message_type AS associatedMessageType,
       m.item_type AS itemType, h.id AS handle,
       (SELECT c.chat_identifier FROM chat_message_join j JOIN chat c ON c.ROWID = j.chat_id
         WHERE j.message_id = m.ROWID LIMIT 1) AS chatIdentifier
FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id`

type SqlValue = null | number | bigint | string | Uint8Array

const num = (v: SqlValue | undefined): number => (typeof v === "bigint" ? Number(v) : typeof v === "number" ? v : 0)
const str = (v: SqlValue | undefined): string | null => (typeof v === "string" ? v : null)

export const toChatRow = (r: Record<string, SqlValue>): ChatRow => {
  const raw = str(r.text)
  const blob = r.attributedBody instanceof Uint8Array ? r.attributedBody : null
  const date = r.date
  return {
    rowId: num(r.rowId),
    guid: str(r.guid) ?? "",
    text: raw !== null && raw.length > 0 ? raw : decodeAttributedBody(blob),
    handle: str(r.handle),
    chatIdentifier: str(r.chatIdentifier),
    service: str(r.service),
    dateMs: typeof date === "bigint" || typeof date === "number" ? appleDateToMs(date) : 0,
    isFromMe: num(r.isFromMe) === 1,
    error: num(r.error),
    isSent: num(r.isSent) === 1,
    associatedMessageType: num(r.associatedMessageType),
    itemType: num(r.itemType)
  }
}

const classify = (path: string, error: unknown): ChatDbUnavailable => {
  const detail = error instanceof Error ? error.message : String(error)
  try {
    statSync(path)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ENOENT") return new ChatDbUnavailable({ problem: "missing", path, detail })
    if (code === "EPERM" || code === "EACCES") return new ChatDbUnavailable({ problem: "permission", path, detail })
  }
  // macOS privacy protection (no Full Disk Access) surfaces as "unable to open" or "authorization denied".
  if (/authori[sz]ation denied|unable to open|not permitted|SQLITE_CANTOPEN|SQLITE_AUTH/i.test(detail)) {
    return new ChatDbUnavailable({ problem: "permission", path, detail })
  }
  return new ChatDbUnavailable({ problem: "unreadable", path, detail })
}

/** chat.db via node:sqlite, opened read-only. Throws [ChatDbUnavailable]. */
export class SqliteChatDb implements ChatDb {
  private readonly incoming: StatementSync
  private readonly outgoing: StatementSync
  private readonly byRowId: StatementSync
  private readonly max: StatementSync
  private readonly before: StatementSync

  private constructor(
    readonly path: string,
    private readonly db: DatabaseSync
  ) {
    const prepare = (sql: string) => {
      const s = db.prepare(sql)
      s.setReadBigInts(true) // `date` in nanoseconds is beyond Number.MAX_SAFE_INTEGER
      return s
    }
    this.incoming = prepare(`${SELECT} WHERE m.ROWID > ? AND m.is_from_me = 0 ORDER BY m.ROWID LIMIT ?`)
    this.outgoing = prepare(`${SELECT} WHERE m.ROWID > ? AND m.is_from_me = 1 ORDER BY m.ROWID LIMIT ?`)
    this.byRowId = prepare(`${SELECT} WHERE m.ROWID = ?`)
    this.max = prepare("SELECT COALESCE(MAX(ROWID), 0) AS v FROM message")
    // Modern rows are in ns (> 1e11), very old ones in seconds.
    this.before = prepare(
      "SELECT COALESCE(MAX(ROWID), 0) AS v FROM message WHERE (date > 100000000000 AND date < ?) OR (date <= 100000000000 AND date < ?)"
    )
  }

  static async open(path: string): Promise<SqliteChatDb> {
    const { DatabaseSync } = await loadSqlite()
    try {
      const db = new DatabaseSync(path, { readOnly: true })
      const chatDb = new SqliteChatDb(path, db)
      chatDb.maxRowId() // touch the file now so missing permissions show up here
      return chatDb
    } catch (e) {
      throw classify(path, e)
    }
  }

  private guard<A>(f: () => A): A {
    try {
      return f()
    } catch (e) {
      throw classify(this.path, e)
    }
  }

  maxRowId(): number {
    return this.guard(() => num((this.max.get() as Record<string, SqlValue> | undefined)?.v))
  }

  lastRowIdBefore(ms: number): number {
    return this.guard(() =>
      num((this.before.get(msToAppleNs(ms), msToAppleSeconds(ms)) as Record<string, SqlValue> | undefined)?.v)
    )
  }

  incomingAfter(afterRowId: number, limit: number): ReadonlyArray<ChatRow> {
    return this.guard(() => (this.incoming.all(afterRowId, limit) as Array<Record<string, SqlValue>>).map(toChatRow))
  }

  outgoingAfter(afterRowId: number, limit: number): ReadonlyArray<ChatRow> {
    return this.guard(() => (this.outgoing.all(afterRowId, limit) as Array<Record<string, SqlValue>>).map(toChatRow))
  }

  row(rowId: number): ChatRow | null {
    return this.guard(() => {
      const r = this.byRowId.get(rowId) as Record<string, SqlValue> | undefined
      return r ? toChatRow(r) : null
    })
  }

  close(): void {
    try {
      this.db.close()
    } catch {
      // already closed
    }
  }
}
