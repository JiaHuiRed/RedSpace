import { imageDimensions, MAX_SOURCE_PIXELS } from "@/util/media"
import { loadPhoton } from "./photon"

const maxWidth = 320
const maxHeight = 240
const maxBytes = 96 * 1024

export async function thumbnail(bytes: Uint8Array, mime: string) {
  if (mime === "image/gif") {
    if (bytes.byteLength < 10 || bytes.byteLength > maxBytes) return
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const width = view.getUint16(6, true)
    const height = view.getUint16(8, true)
    if (width > 0 && height > 0 && width <= maxWidth && height <= maxHeight) return { bytes, mime }
    return
  }
  if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/webp") return
  const size = imageDimensions(bytes, mime)
  if (!size || size.width * size.height > MAX_SOURCE_PIXELS) return
  if (size.width <= maxWidth && size.height <= maxHeight && bytes.byteLength <= maxBytes) return { bytes, mime }
  if (size.animated) return

  const photon = await loadPhoton()
  const image = photon.PhotonImage.new_from_byteslice(bytes)
  try {
    const scale = Math.min(1, maxWidth / size.width, maxHeight / size.height)
    const preview = photon.resize(
      image,
      Math.max(1, Math.floor(size.width * scale)),
      Math.max(1, Math.floor(size.height * scale)),
      photon.SamplingFilter.Triangle,
    )
    try {
      const webp = preview.get_bytes_webp()
      if (webp.byteLength <= maxBytes) return { bytes: webp, mime: "image/webp" }
      const jpeg = preview.get_bytes_jpeg(72)
      if (jpeg.byteLength <= maxBytes) return { bytes: jpeg, mime: "image/jpeg" }
    } finally {
      preview.free()
    }
  } finally {
    image.free()
  }
}
