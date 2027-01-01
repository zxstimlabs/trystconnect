import { z } from 'zod'
import type { Fetch } from '../../../src/core/relay-client'
import { h } from '../shared/dom'

const Sent = z.object({ readHash: z.string(), id: z.string(), body: z.string() })
const KEPT = 6

/** Passes requests on, and lists the messages among them as the relay gets them. */
export function recorder(list: HTMLElement): Fetch {
  const seen = new Set<string>()
  list.append(h('li', { class: 'soft' }, 'Nothing yet.'))
  return (url, init) => {
    const sent = url.endsWith('/send') && typeof init.body === 'string' ? Sent.safeParse(JSON.parse(init.body)).data : undefined
    // The same message may go out again, in case the relay lost it.
    if (sent && !seen.has(sent.id)) {
      if (!seen.size) list.replaceChildren()
      seen.add(sent.id)
      const bytes = Math.floor((sent.body.length * 3) / 4).toLocaleString('en')
      list.prepend(h('li', {}, h('span', {}, `${bytes} bytes for mailbox `, h('b', {}, sent.readHash.slice(0, 8))), h('code', {}, `${sent.body.slice(0, 96)}…`)))
      while (list.children.length > KEPT) list.lastChild?.remove()
    }
    return fetch(url, init)
  }
}
