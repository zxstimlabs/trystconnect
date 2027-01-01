type Child = Node | string | null | false
type Props = { onclick?: () => void; [attribute: string]: string | number | boolean | undefined | (() => void) }

/** Makes an element. Text always goes in as text, never as HTML: much of it comes from the other side. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag)
  for (const [name, value] of Object.entries(props)) {
    if (typeof value === 'function' || value === undefined || value === false) continue
    element.setAttribute(name, value === true ? '' : String(value))
  }
  if (props.onclick) element.addEventListener('click', props.onclick)
  element.append(...children.filter((child) => child !== null && child !== false))
  return element
}

/** The element a page is built into. */
export function byId(id: string): HTMLElement {
  const element = document.getElementById(id)
  if (!element) throw new Error(`The page has no #${id}`)
  return element
}

export const link = (href: string, text: string) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text)

/** A button that copies a text, and says so. */
export function copyButton(text: string, label: string): HTMLButtonElement {
  const button = h('button', { type: 'button', class: 'quiet' }, label)
  button.addEventListener('click', () => {
    void navigator.clipboard.writeText(text).then(
      () => (button.textContent = 'Copied'),
      () => (button.textContent = "Couldn't copy"),
    )
    setTimeout(() => (button.textContent = label), 2000)
  })
  return button
}

/** Minutes and seconds until a moment, such as 4:05. */
export function timeLeft(until: number): string {
  const seconds = Math.max(0, Math.round((until - Date.now()) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/** Keeps every `[data-until]` on the page counting down. */
export function countDown(): void {
  setInterval(() => {
    for (const element of document.querySelectorAll<HTMLElement>('[data-until]')) element.textContent = timeLeft(Number(element.dataset.until))
  }, 1000)
}
export const countdown = (until: number) => h('span', { class: 'number', 'data-until': until }, timeLeft(until))

/**
 * Runs something while the page can be seen, and again each time it comes
 * back: a phone cuts a hidden page's connections without telling it.
 */
export function whileVisible(run: (signal: AbortSignal) => Promise<void>): void {
  let stop: AbortController | null = null
  const update = () => {
    if (document.visibilityState === 'hidden') {
      stop?.abort()
      stop = null
    } else if (!stop) {
      const mine = new AbortController()
      stop = mine
      void run(mine.signal).finally(() => {
        if (stop === mine) stop = null
      })
    }
  }
  document.addEventListener('visibilitychange', update)
  addEventListener('pageshow', update)
  update()
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
