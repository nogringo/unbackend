import type { FileValue, Space } from 'unbackend'
import { h } from './dom.js'

const MAX_SIDE = 1200

/** Smaller, and without the place where it was taken. */
export async function shrink(photo: File): Promise<Blob> {
  const image = await createImageBitmap(photo)
  const scale = Math.min(1, MAX_SIDE / Math.max(image.width, image.height))
  const canvas = h('canvas', { width: Math.round(image.width * scale), height: Math.round(image.height * scale) })
  canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height)
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('This photo cannot be read'))), 'image/jpeg', 0.8))
}

/** Its address on this page, by hash. */
const urls = new Map<string, string>()

export async function loadPhoto(list: Space, photo: FileValue): Promise<string> {
  const { sha256 } = photo.$file as { sha256: string }
  if (!urls.has(sha256)) urls.set(sha256, URL.createObjectURL(await list.files.get(photo)))
  return urls.get(sha256)!
}
