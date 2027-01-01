/** A body's text, or null once it's longer than `most`. Whoever sends it may lie about its length, and a small compressed one can unpack to gigabytes. */
export async function textOf(body: ReadableStream<Uint8Array> | null, most: number): Promise<string | null> {
  const reader = body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const chunk = await reader.read()
    const value: unknown = chunk.value
    if (chunk.done || !(value instanceof Uint8Array)) return text + decoder.decode()
    text += decoder.decode(value, { stream: true })
    if (text.length > most) {
      await reader.cancel()
      return null
    }
  }
}
