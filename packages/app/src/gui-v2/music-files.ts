// The desktop bridge returns playable URLs only for files in user-selected folders.
export interface MusicFolder {
  id: string
  name: string
  tracks: { path: string; url: string; lyrics?: string }[]
  unavailable?: boolean
}

export interface MusicLibrary {
  list(): Promise<MusicFolder[]>
  choose(): Promise<MusicFolder | undefined>
  lyrics(url: string): Promise<Uint8Array | undefined>
  remove(id: string): Promise<void>
}

const formats: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  m4b: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
}

export function musicMime(path: string) {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase()
  return extension && Object.hasOwn(formats, extension) ? formats[extension] : undefined
}

export { lyricKey, lyricLimit } from "./music-lyrics"
