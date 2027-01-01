import type { z } from 'zod'
import { TrystError } from './errors'
import type { Store } from './store'

/** Reads and writes a side's stored state, checked against its schema, one change at a time. */
export class Document<T> {
  readonly #store: Store
  readonly #schema: z.ZodType<T>
  readonly #empty: () => T
  readonly #tidy: (state: T) => void

  /** `tidy` runs before every change: it drops what has expired. */
  constructor(store: Store, schema: z.ZodType<T>, empty: () => T, tidy: (state: T) => void) {
    this.#store = store
    this.#schema = schema
    this.#empty = empty
    this.#tidy = tidy
  }

  /** Runs a synchronous change on the state and stores it. Nothing is stored if it throws. */
  async update<R>(change: (state: T) => R): Promise<R> {
    return this.#store.update((document) => {
      const state = document === null ? this.#empty() : this.#read(document)
      this.#tidy(state)
      const result = change(state)
      const next = JSON.stringify(state)
      return { next: next === document ? undefined : next, result }
    })
  }

  /** Starts again with nothing, even when what's stored can't be read. */
  async clear(): Promise<void> {
    await this.#store.update(() => ({ next: JSON.stringify(this.#empty()), result: null }))
  }

  #read(document: string): T {
    try {
      return this.#schema.parse(JSON.parse(document))
    } catch (cause) {
      throw new TrystError('STORAGE_ERROR', "Tryst's saved connections can't be read. They may be from another version: disconnect in the wallet, delete them here and connect again", { cause })
    }
  }
}
