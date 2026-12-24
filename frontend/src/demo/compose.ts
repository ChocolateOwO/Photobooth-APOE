/** The finished photo, drawn the way the server draws it (backend rendering/renderer.py). */
import type { DecorateOutput, DecorationRequest } from '../shared/api/client'
import { photoGif } from './gif'

export interface ComposeJob {
  output: DecorateOutput
  mirror: boolean
  matrix: number[] | null
  frame: Blob
  photos: Map<string, Blob>
  stickers: { placed: NonNullable<DecorationRequest['stickers']>[number]; art: Blob }[]
}

function canvasOf(width: number, height: number) {
  const canvas = new OffscreenCanvas(width, height)
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('this browser can not draw the photos')
  return { canvas, context }
}

/** Fill a box with the middle of the picture (cover). */
function cover(
  context: OffscreenCanvasRenderingContext2D,
  picture: ImageBitmap,
  width: number,
  height: number,
) {
  const scale = Math.max(width / picture.width, height / picture.height)
  const w = width / scale
  const h = height / scale
  context.drawImage(
    picture, (picture.width - w) / 2, (picture.height - h) / 2, w, h, 0, 0, width, height,
  )
}

export async function compose(job: ComposeJob): Promise<Blob> {
  const { width: W, height: H } = job.output
  const { canvas, context } = canvasOf(W, H)
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, W, H)
  for (const slot of job.output.slots) {
    const photo = job.photos.get(slot.capture_id)
    if (!photo) throw new Error('a photo is missing')
    const picture = await createImageBitmap(photo)
    const part = canvasOf(slot.width, slot.height)
    if (job.mirror) part.context.setTransform(-1, 0, 0, 1, slot.width, 0)
    cover(part.context, picture, slot.width, slot.height)
    picture.close()
    if (job.matrix) {
      const m = job.matrix
      const pixels = part.context.getImageData(0, 0, slot.width, slot.height)
      const d = pixels.data
      for (let i = 0; i < d.length; i += 4) {
        const [r, g, b] = [d[i] ?? 0, d[i + 1] ?? 0, d[i + 2] ?? 0]
        for (let row = 0; row < 3; row++) {
          const at = row * 4
          d[i + row] =
            (m[at] ?? 0) * r + (m[at + 1] ?? 0) * g + (m[at + 2] ?? 0) * b + (m[at + 3] ?? 0) * 255
        }
      }
      part.context.putImageData(pixels, 0, 0)
    }
    context.drawImage(part.canvas, slot.x, slot.y)
  }
  context.drawImage(await createImageBitmap(job.frame), 0, 0, W, H)
  for (const { placed, art } of job.stickers) {
    const picture = await createImageBitmap(art)
    const w = placed.size * W
    const h = (w * picture.height) / picture.width
    context.save()
    context.translate(placed.x * W, placed.y * H)
    context.rotate((placed.rotation * Math.PI) / 180)
    context.drawImage(picture, -w / 2, -h / 2, w, h)
    context.restore()
  }
  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.95 })
}

export async function animate(photos: Blob[]): Promise<Blob> {
  let size: { w: number; h: number } | null = null
  const frames: ImageData[] = []
  for (const photo of photos) {
    const picture = await createImageBitmap(photo)
    const scale = Math.min(1, 480 / Math.max(picture.width, picture.height))
    size ??= { w: Math.round(picture.width * scale), h: Math.round(picture.height * scale) }
    const { context } = canvasOf(size.w, size.h)
    cover(context, picture, size.w, size.h)
    frames.push(context.getImageData(0, 0, size.w, size.h))
  }
  return new Blob([photoGif(frames)], { type: 'image/gif' })
}

export async function sizeOf(picture: Blob): Promise<{ width: number; height: number }> {
  const bitmap = await createImageBitmap(picture)
  const size = { width: bitmap.width, height: bitmap.height }
  bitmap.close()
  return size
}
