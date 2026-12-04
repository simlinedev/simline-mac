import { randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { msToAppleNs, msToAppleSeconds } from "./appleTime.js"
import { encodeAttributedBody } from "./attributedBody.js"
import { loadSqlite } from "./ChatDb.js"
import { CHAT_DB_SCHEMA } from "./schema.js"

export interface FixtureMessage {
  /** Other party: E.164 number or email. */
  readonly handle: string
  readonly service?: "SMS" | "iMessage" | "RCS"
  readonly text: string | null
  /** Store the text only in `attributedBody` (`text` NULL), like macOS 13+ often does. */
  readonly attributedOnly?: boolean
  readonly isFromMe?: boolean
  readonly error?: number
  readonly isSent?: boolean
  readonly dateMs?: number
  /** Write `date` in seconds, like macOS 10.12 and earlier. */
  readonly dateInSeconds?: boolean
  readonly associatedMessageType?: number
  readonly itemType?: number
  readonly guid?: string
}

/**
 * A writable chat.db with the real schema: the fixture for tests, and the Messages database
 * that `SIMLINE_MAC_FAKE=1` sends into and receives from.
 */
export class FixtureChatDb {
  private constructor(
    readonly path: string,
    private readonly db: DatabaseSync
  ) {}

  static async create(path: string): Promise<FixtureChatDb> {
    const { DatabaseSync } = await loadSqlite()
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(path)
    db.exec("PRAGMA journal_mode = WAL") // chat.db is a WAL database
    db.exec(CHAT_DB_SCHEMA)
    return new FixtureChatDb(path, db)
  }

  private handleRowId(id: string, service: string): number {
    this.db.prepare("INSERT OR IGNORE INTO handle (id, country, service, uncanonicalized_id) VALUES (?, 'us', ?, ?)").run(id, service, id)
    const row = this.db.prepare("SELECT ROWID AS r FROM handle WHERE id = ? AND service = ?").get(id, service) as { r: number }
    return row.r
  }

  private chatRowId(id: string, service: string, handleRowId: number): number {
    const guid = `${service};-;${id}`
    this.db
      .prepare("INSERT OR IGNORE INTO chat (guid, style, state, chat_identifier, service_name) VALUES (?, 45, 3, ?, ?)")
      .run(guid, id, service)
    const row = this.db.prepare("SELECT ROWID AS r FROM chat WHERE guid = ?").get(guid) as { r: number }
    this.db.prepare("INSERT OR IGNORE INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)").run(row.r, handleRowId)
    return row.r
  }

  /** Appends a message as Messages would; returns its ROWID. */
  insert(m: FixtureMessage): number {
    const service = m.service ?? "SMS"
    const handle = this.handleRowId(m.handle, service)
    const chat = this.chatRowId(m.handle, service, handle)
    const ms = m.dateMs ?? Date.now()
    const date = m.dateInSeconds ? msToAppleSeconds(ms) : msToAppleNs(ms)
    const isFromMe = m.isFromMe ?? false
    const result = this.db
      .prepare(
        `INSERT INTO message (guid, text, attributedBody, handle_id, service, account, error, date, date_delivered,
           is_delivered, is_finished, is_from_me, is_sent, is_read, associated_message_type, item_type, part_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 1, ?, ?, 0, ?, ?, 1)`
      )
      .run(
        m.guid ?? randomUUID().toUpperCase(),
        m.attributedOnly ? null : m.text,
        m.text === null ? null : encodeAttributedBody(m.text),
        handle,
        service,
        service === "iMessage" ? "E:me@example.com" : "P:+15555550100",
        m.error ?? 0,
        date,
        isFromMe ? 0 : 1,
        isFromMe ? 1 : 0,
        (m.isSent ?? isFromMe) ? 1 : 0,
        m.associatedMessageType ?? 0,
        m.itemType ?? 0
      )
    const rowId = Number(result.lastInsertRowid)
    this.db.prepare("INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)").run(chat, rowId, date)
    return rowId
  }

  /** Changes a sent row's outcome, like Messages does once the iPhone reports back. */
  update(rowId: number, fields: { readonly error?: number; readonly isSent?: boolean }): void {
    if (fields.error !== undefined) this.db.prepare("UPDATE message SET error = ? WHERE ROWID = ?").run(fields.error, rowId)
    if (fields.isSent !== undefined) this.db.prepare("UPDATE message SET is_sent = ? WHERE ROWID = ?").run(fields.isSent ? 1 : 0, rowId)
  }

  close(): void {
    if (this.db.isOpen) this.db.close()
  }
}
