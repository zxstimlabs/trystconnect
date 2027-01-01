import { Database } from 'bun:sqlite'
import { chmodSync } from 'node:fs'
import { TrystError } from './errors'
import type { Store } from './store'

/**
 * Keeps the document in a SQLite file, for programs that run under Bun: each
 * command is a new process, and two may run at once. Only this user can read
 * the file. Deleted keys are overwritten in it, but not in the journal that
 * SQLite writes beside it and deletes: a disk could still hold old copies.
 */
export function sqliteStore(path: string): Store & { close: () => void } {
  let db: Database
  try {
    db = new Database(path, { create: true, strict: true })
    if (path !== ':memory:' && process.platform !== 'win32') chmodSync(path, 0o600)
    db.exec('PRAGMA busy_timeout = 10000; PRAGMA secure_delete = ON; CREATE TABLE IF NOT EXISTS tryst (id INTEGER PRIMARY KEY CHECK (id = 1), document TEXT NOT NULL)')
  } catch (cause) {
    throw new TrystError('STORAGE_ERROR', `${path} can't be opened: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
  }
  const read = db.query<{ document: string }, []>('SELECT document FROM tryst WHERE id = 1')
  const write = db.query('INSERT INTO tryst (id, document) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET document = excluded.document')
  return {
    update(change) {
      // Immediate: takes the write lock before reading, so no other process changes it in between.
      return db
        .transaction(() => {
          const { next, result } = change(read.get()?.document ?? null)
          if (next !== undefined) write.run(next)
          return result
        })
        .immediate()
    },
    close: () => db.close(),
  }
}
