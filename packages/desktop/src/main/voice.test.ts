import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { voiceHost, voiceWav } from "./voice"

// Exercise the real control pipe and worker without opening an input device or loading Whisper.
const home = join(process.env.LOCALAPPDATA ?? "", "RedSpace", "voice")
const worker = readFileSync(join(import.meta.dir, "voice-worker.py"), "utf8")
const offline = test.skipIf(process.platform !== "win32" || !process.env.REDSPACE_TEST_VOICE)

function fixture(samples: number, peak: number, text?: string) {
  return voiceHost(`import sys
sys.modules["sounddevice"] = None
__name__ = "offline"
${worker}
class Input:
    active = True
    input_overflow = False
    def __init__(self, callback, **kwargs):
        callback(np.full(${samples}, ${peak}, dtype="<i2").tobytes(), ${samples}, None, self)
    def __enter__(self):
        return self
    def __exit__(self, *args):
        self.active = False

sys.modules["sounddevice"] = type("Stub", (), {"RawInputStream": Input})

def transcribe(*args):
    ${text === undefined ? "time.sleep(4)" : `return ${JSON.stringify(text)}`}

main()
os._exit(0)`, home)
}

test("only accepts canonical, audible PCM16 from 250 ms through 45 s", () => {
  const pcm = Buffer.alloc(45 * 32000, Buffer.from([56, 255]))
  for (const size of [0, 7998, 8001, pcm.length + 2]) {
    expect(voiceWav(Buffer.alloc(size, 1).toString("base64"))).toBeUndefined()
  }
  expect(voiceWav(Buffer.alloc(8000).toString("base64"))).toBeUndefined()
  expect(voiceWav(pcm.subarray(0, 8000).toString("base64") + "!")).toBeUndefined()
  const wav = voiceWav(pcm.toString("base64"))!
  expect(wav.startsWith("data:audio/wav;base64,")).toBe(true)
  const bytes = Buffer.from(wav.split(",")[1]!, "base64")
  expect(bytes.length).toBe(44 + 45 * 32000)
  expect(bytes.toString("ascii", 0, 4)).toBe("RIFF")
  expect(bytes.readUInt32LE(4)).toBe(bytes.length - 8)
  expect(bytes.subarray(8, 40).toString("hex")).toBe("57415645666d74201000000001000100803e0000007d00000200100064617461")
  expect(bytes.readUInt32LE(40)).toBe(bytes.length - 44)
  expect(bytes.readInt16LE(44)).toBe(-200)
})

offline("delivers one bounded WAV before empty transcription, only on request", async () => {
  const host = fixture(16000 * 45 + 320, -200, "")
  const events: string[] = []
  const result = await host.record(1, "a", (phase) => {
    events.push(phase)
    if (phase === "recording") host.finish(1, "a")
  }, () => events.push("audio"))
  expect(result).toEqual({ error: "empty" })
  expect(events).toEqual(["recording", "processing", "audio"])
  const plain = fixture(4000, 200, "你好")
  expect(await plain.record(1, "b", () => plain.finish(1, "b"))).toEqual({ text: "你好" })
}, 30_000)

offline("does not offer silence or short captures", async () => {
  for (const [samples, peak] of [[0, 0], [3999, 200], [4000, 98]] as const) {
    let sent = false
    const host = fixture(samples, peak, "unexpected")
    const result = await host.record(1, "a", () => host.finish(1, "a"), () => { sent = true })
    expect(sent).toBe(false)
    expect(result).toEqual({ error: "empty" })
  }
})

offline("only the recording owner can cancel during transcription", async () => {
  const host = fixture(4000, 200)
  let delivered = false
  const result = host.record(1, "a", (phase) => {
    if (phase === "recording") host.finish(1, "a")
    else {
      host.cancel(2, "a")
      host.cancel(1, "b")
    }
  }, () => {
    delivered = true
    host.cancel(1, "a")
  })
  expect(await host.record(2, "b", () => {})).toEqual({ error: "busy" })
  expect(await result).toEqual({ error: "cancelled" })
  expect(delivered).toBe(true)
})
