/**
 * Text from the other side, safe to show: no control characters (a terminal
 * would obey them), and none of the invisible or direction-changing ones that
 * make text read as something it isn't. Each becomes "�", so a person sees
 * that something was there.
 */
export function plainText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}]/gu, '\uFFFD')
}

/** The same for text with lines: line breaks and tabs stay. */
export function plainLines(text: string): string {
  return text
    .split(/\r\n|\n/)
    .map((line) => line.split('\t').map(plainText).join('\t'))
    .join('\n')
}
