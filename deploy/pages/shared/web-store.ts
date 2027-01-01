import type { Store } from '../../../src/core/store'

/**
 * Keeps a side's document in localStorage. Two tabs may have the same wallet
 * open, and localStorage alone doesn't stop one from writing over the other,
 * so each change waits for a lock that all tabs share.
 */
export const webStore = (key: string): Store => ({
  update: async (change) =>
    navigator.locks.request(key, () => {
      const { next, result } = change(localStorage.getItem(key))
      if (next !== undefined) localStorage.setItem(key, next)
      return result
    }),
})
