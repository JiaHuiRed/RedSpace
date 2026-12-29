"""Single utterance. Only the desktop host supplies the model path and control pipe."""
import base64
import os
import sys
import threading
import time
import wave

# On Windows, importing NumPy's native core can block behind the control
# thread's pending stdin read. Load it before the thread can enter readline().
try:
    import numpy as np
except Exception:
    print("model", flush=True)
    sys.exit(1)

RATE = 16000
LIMIT = 45


def capture():
    import sounddevice as sd

    finish = threading.Event()
    failed = threading.Event()
    audio = bytearray()
    last_frame = time.monotonic()

    def control():
        # EOF means the host went away, even if a Windows venv launcher was killed.
        if sys.stdin.readline().strip() == "finish":
            finish.set()
            sys.stdin.readline()
        os._exit(1)

    def collect(data, frames, timing, status):
        nonlocal last_frame
        if frames and len(data):
            last_frame = time.monotonic()
        if status.input_overflow:
            failed.set()
            raise sd.CallbackAbort
        remaining = RATE * LIMIT * 2 - len(audio)
        if remaining > 0:
            audio.extend(data[:remaining])

    threading.Thread(target=control, daemon=True).start()
    with sd.RawInputStream(samplerate=RATE, channels=1, dtype="int16", blocksize=320, callback=collect) as stream:
        print("ready", flush=True)
        last_frame = time.monotonic()
        deadline = last_frame + LIMIT
        while not finish.wait(0.05):
            if failed.is_set() or not stream.active or time.monotonic() - last_frame > 3:
                raise RuntimeError("device")
            if time.monotonic() >= deadline:
                break
        if failed.is_set() or not stream.active or time.monotonic() - last_frame > 3:
            raise RuntimeError("device")
    return audio


def transcribe(model_dir, audio):
    os.environ["HF_HUB_OFFLINE"] = "1"
    from faster_whisper import WhisperModel

    model = WhisperModel(model_dir, device="cpu", compute_type="int8", cpu_threads=4, local_files_only=True)
    segments, _ = model.transcribe(
        audio, language="zh", beam_size=3, vad_filter=True, condition_on_previous_text=False,
        initial_prompt="以下是普通话的简体中文转写。",
    )
    return "".join(segment.text for segment in segments).strip()


def main():
    try:
        if len(sys.argv) == 3:  # Standalone offline replay only. The renderer never supplies arguments.
            with wave.open(sys.argv[2], "rb") as source:
                if (source.getframerate(), source.getnchannels(), source.getsampwidth()) != (RATE, 1, 2):
                    raise ValueError("expected 16 kHz mono PCM16")
                audio = source.readframes(RATE * LIMIT)
        else:
            audio = capture()
    except Exception:
        print("device", flush=True)
        return
    print("processing", flush=True)
    try:
        samples = np.frombuffer(audio, dtype="<i2").astype(np.float32) / 32768.0
        if len(samples) < RATE // 4 or np.max(np.abs(samples)) < 0.003:
            print("empty", flush=True)
            return
        if len(sys.argv) == 2 and "redspace_voice_audio" in sys._xoptions:
            print("pcm " + base64.b64encode(audio).decode("ascii"), flush=True)
        text = transcribe(sys.argv[1], samples)
        print("text " + " ".join(text.splitlines()) if text else "empty", flush=True)
    except Exception:
        print("model", flush=True)


if __name__ == "__main__":
    main()
    if len(sys.argv) == 2:
        os._exit(0)  # The control thread may still be waiting on stdin.
