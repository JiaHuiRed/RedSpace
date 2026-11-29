import { createEffect, createSignal, onCleanup } from "solid-js"

export type ImageSource = { src: string } | { load: (signal: AbortSignal) => Promise<Blob | undefined> }

export function createImageSource(source: () => ImageSource | undefined) {
  const [result, setResult] = createSignal<{ source: ImageSource; url?: string }>()

  createEffect(() => {
    const image = source()
    if (!image || "src" in image) return
    const abort = new AbortController()
    let url: string | undefined
    onCleanup(() => {
      abort.abort()
      if (url) URL.revokeObjectURL(url)
    })

    void image
      .load(abort.signal)
      .then((blob) => {
        if (abort.signal.aborted) return
        if (blob?.size) url = URL.createObjectURL(blob)
        setResult({ source: image, url })
      })
      .catch(() => {
        if (!abort.signal.aborted) setResult({ source: image })
      })
  })

  return {
    url: () => {
      const image = source()
      if (!image) return
      if ("src" in image) return image.src
      const loaded = result()
      if (loaded?.source === image) return loaded.url
    },
    failed: () => {
      const loaded = result()
      return !!loaded && loaded.source === source() && !loaded.url
    },
  }
}
