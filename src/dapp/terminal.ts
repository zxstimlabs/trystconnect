import { encodeQR } from 'qr'

/**
 * A QR code for a terminal, two modules to a character with half blocks. It's
 * always black on white, with a margin, whatever the terminal's colors:
 * scanners need both. A code with a short relay name takes 45 columns and 23
 * lines or less.
 */
export function qrForTerminal(text: string): string {
  const grid = encodeQR(text, 'raw', { ecc: 'low', border: 2 })
  const size = grid.length
  const dark = (x: number, y: number) => grid[y]?.[x] === true
  const lines: string[] = []
  for (let y = 0; y < size; y += 2) {
    let line = ''
    for (let x = 0; x < size; x++) line += dark(x, y) ? (dark(x, y + 1) ? '█' : '▀') : dark(x, y + 1) ? '▄' : ' '
    lines.push(`\u001B[30;107m${line}\u001B[0m`)
  }
  return lines.join('\n')
}
