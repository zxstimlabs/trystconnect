/**
 * Where a side keeps its pairings, sessions and open requests: one JSON
 * document. It holds the session's keys, so keep it where only this user can
 * read it. Whoever has it can't sign anything, but can pose as this side.
 */
export type Store = {
  /**
   * Reads the document, changes it and writes it back, with no other writer in
   * between: several commands may run at once. `change` is synchronous. It
   * gets null the first time, and the document stays as it is when `next` is
   * undefined.
   */
  update<T>(change: (document: string | null) => { next?: string | undefined; result: T }): Promise<T> | T
}

/** Keeps the document in memory: for tests, and for a page that shouldn't outlive its tab. */
export function memoryStore(initial: string | null = null): Store {
  let document = initial
  return {
    update(change) {
      const { next, result } = change(document)
      if (next !== undefined) document = next
      return result
    },
  }
}
