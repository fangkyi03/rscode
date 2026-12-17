// Same viewboxes, four sprite layers and frame timing, with a new pixel kitten.
export const palette = ['#5b5ce2', '#b18cff', '#18204d', '#6fe7ff']
const rect = (x: number, y: number, w: number, h: number) => `M${x} ${y}h${w}v${h}h-${w}z`
function frame(i: number) {
  const nap = i >= 22 && i <= 27,
    blink = nap || [1, 2, 16, 28, 40].includes(i)
  const wave = i >= 5 && i <= 15,
    paw = wave ? [0, 1, 2][(i - 5) % 3] : 0
  const y = nap ? 3 : [1, 2, 3, 17, 18, 20, 21, 29, 34, 38, 41].includes(i) ? 1 : 0
  const shell =
    `M4 ${y}h3v1h2v2h6v-2h2v-1h3v5h1v6h-2v2H5v-2H3v-6h1z` +
    rect(5, 12 + y, 5, 4 - y) +
    rect(14, 12 + y, 5, 4 - y)
  const trim =
    rect(5, 2 + y, 2, 2) +
    rect(17, 2 + y, 2, 2) +
    rect(1, 7 + y, 2, 4) +
    rect(21, 7 + y - paw, 2, 4) +
    (wave ? rect(21, 5 + y - paw, 3, 3) : '') +
    rect(6, 14, 3, 2) +
    rect(15, 14, 3, 2)
  const face = `M6 ${5 + y}h12v1h1v5h-1v1H6v-1H5v-5h1z`
  const eyes =
    rect(8, 7 + y + (blink ? 1 : 0), 2, blink ? 1 : 3) +
    rect(14, 7 + y + (blink ? 1 : 0), 2, blink ? 1 : 3) +
    rect(11, 10 + y, 2, 1)
  return [shell, trim, face, eyes]
}
export const frames = Array.from({ length: 45 }, (_, i) => frame(i))
