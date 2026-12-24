/**
 * A small looping GIF of the photos, made in the browser (the booth's server makes its own with
 * Pillow). One fixed palette (6 levels of each colour) with ordered dithering.
 */
const LEVELS = 6
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]

function indexed(image: ImageData): Uint8Array {
  const { width, height, data } = image
  const out = new Uint8Array(width * height)
  for (let i = 0; i < out.length; i++) {
    const x = i % width
    const y = (i - x) / width
    const nudge = ((BAYER[(y % 4) * 4 + (x % 4)] ?? 0) + 0.5) / 16
    const level = (offset: number) =>
      Math.floor(((data[i * 4 + offset] ?? 0) / 255) * (LEVELS - 1) + nudge)
    out[i] = level(0) * 36 + level(1) * 6 + level(2)
  }
  return out
}

/** GIF's LZW, 8-bit pixels. */
export function lzw(pixels: Uint8Array): number[] {
  const CLEAR = 256
  const END = 257
  const bytes: number[] = []
  let bits = 0
  let held = 0
  let size = 9
  let next = END + 1
  let table = new Map<number, number>()
  const put = (code: number) => {
    bits |= code << held
    held += size
    while (held >= 8) {
      bytes.push(bits & 255)
      bits >>= 8
      held -= 8
    }
  }
  put(CLEAR)
  let prefix = pixels[0] ?? 0
  for (let i = 1; i < pixels.length; i++) {
    const pixel = pixels[i] ?? 0
    const key = prefix * 256 + pixel
    const known = table.get(key)
    if (known !== undefined) {
      prefix = known
      continue
    }
    put(prefix)
    if (next < 4096) {
      table.set(key, next)
      if (next === 1 << size && size < 12) size += 1
      next += 1
    } else {
      put(CLEAR)
      table = new Map()
      next = END + 1
      size = 9
    }
    prefix = pixel
  }
  put(prefix)
  put(END)
  if (held > 0) bytes.push(bits & 255)
  return bytes
}

export function photoGif(frames: ImageData[], delayMs = 700): Uint8Array<ArrayBuffer> {
  const { width, height } = frames[0] ?? { width: 1, height: 1 }
  const short = (n: number) => [n & 255, n >> 8]
  const out: number[] = [...'GIF89a'].map((c) => c.charCodeAt(0))
  out.push(...short(width), ...short(height), 0xf7, 0, 0)
  for (let i = 0; i < 256; i++) {
    const at = i < 216 ? i : 0
    for (const level of [Math.floor(at / 36), Math.floor(at / 6) % 6, at % 6]) {
      out.push(Math.round((level * 255) / (LEVELS - 1)))
    }
  }
  out.push(0x21, 0xff, 11, ...[...'NETSCAPE2.0'].map((c) => c.charCodeAt(0)), 3, 1, 0, 0, 0)
  for (const frame of frames) {
    out.push(0x21, 0xf9, 4, 8, ...short(Math.round(delayMs / 10)), 0, 0)
    out.push(0x2c, 0, 0, 0, 0, ...short(width), ...short(height), 0, 8)
    const packed = lzw(indexed(frame))
    for (let i = 0; i < packed.length; i += 255) {
      const block = packed.slice(i, i + 255)
      out.push(block.length, ...block)
    }
    out.push(0)
  }
  out.push(0x3b)
  return new Uint8Array(out)
}
