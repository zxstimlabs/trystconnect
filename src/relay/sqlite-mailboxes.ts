import { Database } from 'bun:sqlite'
import { randomBytes, toBase64Url } from '../core/bytes'
import type { RelayErrorCode } from '../core/wire'
import { Arrivals, type Limits, type Mailboxes, type NewMessage, type Stored } from './mailboxes'

/** Mailboxes in a file, for a relay that should remember them when it restarts. Deleted messages are overwritten (secure_delete), and nothing else about them is kept. */
export class SqliteMailboxes implements Mailboxes {
  readonly #db: Database
  readonly #limits: Limits
  readonly #arrivals = new Arrivals()

  constructor(path: string, limits: Limits) {
    this.#limits = limits
    this.#db = new Database(path, { create: true, strict: true })
    this.#db.exec(`
      PRAGMA secure_delete = ON;
      PRAGMA journal_mode = DELETE;
      CREATE TABLE IF NOT EXISTS logs (topic BLOB PRIMARY KEY, name TEXT NOT NULL, next INTEGER NOT NULL, expires INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS messages (
        topic BLOB NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, body BLOB, expires INTEGER NOT NULL,
        PRIMARY KEY (topic, seq), UNIQUE (topic, id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS message_expiry ON messages (expires);
      CREATE INDEX IF NOT EXISTS log_expiry ON logs (expires);
    `)
  }

  add(topic: Uint8Array, message: NewMessage, now: number): { duplicate: boolean } | { refused: RelayErrorCode } {
    const result = this.#db
      .transaction((): { duplicate: boolean } | { refused: RelayErrorCode } => {
        this.expire(now)
        if (this.#db.query('SELECT 1 FROM messages WHERE topic = ? AND id = ?').get(topic, message.id)) return { duplicate: true }
        const held = this.#db.query<{ ids: number; count: number; bytes: number }, [Uint8Array]>('SELECT count(*) AS ids, count(body) AS count, coalesce(sum(length(body)), 0) AS bytes FROM messages WHERE topic = ?').get(topic)
        if (held && (held.ids >= this.#limits.mailboxIds || held.count >= this.#limits.mailboxMessages || held.bytes + message.body.length > this.#limits.mailboxBytes)) return { refused: 'MAILBOX_FULL' }
        const total = this.#db.query<{ bytes: number }, []>('SELECT coalesce(sum(length(body)), 0) AS bytes FROM messages').get()
        if (total && total.bytes + message.body.length > this.#limits.totalBytes) return { refused: 'RELAY_FULL' }
        const expires = now + message.ttlSeconds * 1000
        const log = this.#db
          .query<{ next: number }, [Uint8Array, string, number]>(
            'INSERT INTO logs (topic, name, next, expires) VALUES (?, ?, 1, ?) ON CONFLICT (topic) DO UPDATE SET next = next + 1, expires = max(expires, excluded.expires) RETURNING next',
          )
          .get(topic, toBase64Url(randomBytes(9)), expires)
        this.#db.query('INSERT INTO messages (topic, seq, id, body, expires) VALUES (?, ?, ?, ?, ?)').run(topic, log?.next ?? 1, message.id, message.body, expires)
        return { duplicate: false }
      })
      .immediate()
    if ('duplicate' in result && !result.duplicate) this.#arrivals.tell(topic)
    return result
  }

  read(topic: Uint8Array, after: string | undefined, now: number, room: number): { messages: Stored[]; bytes: number; more: boolean } {
    const log = this.#db.query<{ name: string }, [Uint8Array]>('SELECT name FROM logs WHERE topic = ?').get(topic)
    if (!log) return { messages: [], bytes: 0, more: false }
    const [name, seq] = (after ?? '').split('.')
    const from = name === log.name && seq && /^\d{1,15}$/.test(seq) ? Number(seq) : 0
    const waiting = this.#db.query<{ seq: number; size: number }, [Uint8Array, number, number]>('SELECT seq, length(body) AS size FROM messages WHERE topic = ? AND seq > ? AND expires > ? AND body IS NOT NULL ORDER BY seq').all(topic, from, now)
    let bytes = 0
    const fits = waiting.filter(({ size }) => (bytes += size) <= room)
    const last = fits.at(-1)
    if (!last) return { messages: [], bytes: 0, more: waiting.length > 0 }
    const messages = this.#db
      .query<{ id: string; body: Uint8Array; seq: number }, [Uint8Array, number, number, number]>('SELECT id, body, seq FROM messages WHERE topic = ? AND seq > ? AND seq <= ? AND expires > ? AND body IS NOT NULL ORDER BY seq')
      .all(topic, from, last.seq, now)
      .map((m) => ({ id: m.id, body: m.body, cursor: `${log.name}.${m.seq}` }))
    return { messages, bytes: fits.reduce((sum, { size }) => sum + size, 0), more: fits.length < waiting.length }
  }

  ack(topic: Uint8Array, ids: readonly string[]): number {
    const drop = this.#db.query('UPDATE messages SET body = NULL WHERE topic = ? AND id = ? AND body IS NOT NULL')
    return this.#db.transaction(() => ids.reduce((sum, id) => sum + drop.run(topic, id).changes, 0)).immediate()
  }

  watch(topics: readonly Uint8Array[], wake: () => void): () => void {
    return this.#arrivals.watch(topics, wake)
  }

  expire(now: number): void {
    this.#db.query('DELETE FROM messages WHERE expires <= ?').run(now)
    this.#db.query('DELETE FROM logs WHERE expires <= ?').run(now)
  }

  close(): void {
    this.#db.close()
  }
}
