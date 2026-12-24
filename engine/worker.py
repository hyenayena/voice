"""The speech worker of yena's voice module: Parakeet TDT 0.6B v3 (speech to text) and liltts (Ukrainian text to
speech) through ONNX Runtime, on the CPU, offline. One process, one request at a time.

Frames both ways: a line of JSON, then `bytes` bytes of payload. Audio is 16 kHz mono 16-bit little-endian PCM.
  -> {"id", "op": "warm", "what": "stt"|"tts"}            <- {"id", "done": true}
  -> {"id", "op": "stt", "bytes"} + PCM                   <- {"id", "done": true, "text"}
  -> {"id", "op": "tts", "text", "voice"}                 <- {"id", "bytes"} + PCM for each sentence, {"id", "done": true}
  a failed request                                        <- {"id", "error"}
The end of stdin ends the worker."""
import gzip
import json
import os
import re
import sys
from pathlib import Path

# the worker runs with -I, which leaves its own folder out of the import path
sys.path.insert(0, str(Path(__file__).resolve().parent))

RATE = 16000
MODEL_RATE = 24000
PAD = RATE // 4
MAX_TOKENS_PER_STEP = 10
MARGIN = 12


def session(path, threads):
    import onnxruntime
    options = onnxruntime.SessionOptions()
    options.intra_op_num_threads = threads
    options.inter_op_num_threads = 1
    options.log_severity_level = 3
    return onnxruntime.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])


class Listener:
    """Greedy TDT decoding, as in NVIDIA NeMo and onnx-asr."""

    def __init__(self, models, threads):
        folder = Path(models) / "parakeet-v3"
        self.features = session(folder / "nemo128.onnx", threads)
        self.encoder = session(folder / "encoder-model.int8.onnx", threads)
        self.decoder = session(folder / "decoder_joint-model.int8.onnx", 1)
        self.vocab = {}
        for line in (folder / "vocab.txt").read_text(encoding="utf-8").splitlines():
            token, _, number = line.rpartition(" ")
            self.vocab[int(number)] = token
        self.blank = next(i for i, token in self.vocab.items() if token == "<blk>")
        self.shapes = {x.name: x.shape for x in self.decoder.get_inputs()}

    def state(self, name):
        import numpy as np
        shape = self.shapes[name]
        return np.zeros((shape[0], 1, shape[2]), dtype=np.float32)

    def hear(self, pcm):
        import numpy as np
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
        if len(samples) < RATE // 10:
            return ""
        # a little silence around: words at the very edges of a recording got lost
        samples = np.pad(samples, (PAD, PAD))[None]
        features, lengths = self.features.run(["features", "features_lens"],
                                              {"waveforms": samples, "waveforms_lens": np.array([samples.shape[1]], dtype=np.int64)})
        encoded, counts = self.encoder.run(["outputs", "encoded_lengths"], {"audio_signal": features, "length": lengths})
        frames, total = encoded[0].T, int(counts[0])
        tokens, last = [], self.blank
        one, two = self.state("input_states_1"), self.state("input_states_2")
        at = emitted = 0
        while at < total:
            out, next_one, next_two = self.decoder.run(
                ["outputs", "output_states_1", "output_states_2"],
                {"encoder_outputs": frames[at][None, :, None], "targets": [[last]],
                 "target_length": [1], "input_states_1": one, "input_states_2": two})
            scores = out.reshape(-1)
            token = int(scores[:len(self.vocab)].argmax())
            step = int(scores[len(self.vocab):].argmax())
            if token != self.blank:
                tokens.append(token)
                last, one, two = token, next_one, next_two
                emitted += 1
            if step == 0 and (token == self.blank or emitted >= MAX_TOKENS_PER_STEP):
                step = 1
            if step:
                emitted = 0
            at += step
        words = (self.vocab[t] for t in tokens)
        text = "".join(w for w in words if not re.fullmatch(r"<.*>", w)).replace("\u2581", " ")
        return re.sub(r"\s+([,.?!;:…])", r"\1", re.sub(r"\s+", " ", text)).strip()


def low_pass():
    """24 kHz to 16 kHz: up by 2, this filter (cut at 7.6 kHz of the 48 kHz between), down by 3."""
    import numpy as np
    n = np.arange(-60, 61)
    cut = 7600 / (2 * MODEL_RATE)
    taps = 2 * cut * np.sinc(2 * cut * n) * np.blackman(len(n))
    return (2 * taps / taps.sum()).astype(np.float32)


class Speaker:
    def __init__(self, models, threads):
        from liltts import stress_lite
        folder = Path(models) / "liltts"
        self.config = json.loads((Path(__file__).parent / "liltts.json").read_text(encoding="utf-8"))
        self.net = session(folder / "model.onnx", threads)
        self.taps = low_pass()
        stress_lite.install(gzip.decompress((folder / "stress.bin.gz").read_bytes()))

    def wave(self, phonemes, voice):
        import numpy as np
        feed = {
            "tokens": np.array([phonemes.ids], dtype=np.int64), "stress": np.array([phonemes.stress], dtype=np.int64),
            "voice": np.array([self.config["voices"].index(voice)], dtype=np.int64),
            "speed": np.ones(1, dtype=np.float32), "pitch_shift": np.zeros(1, dtype=np.float32),
            "pitch_range": np.ones(1, dtype=np.float32), "style": np.zeros(1, dtype=np.int64),
            "style_strength": np.ones(1, dtype=np.float32),
            "style_weights": np.zeros((1, self.config["styles"] + 1), dtype=np.float32),
        }
        names = [x.name for x in self.net.get_inputs()]
        return self.net.run(["audio"], {name: feed[name] for name in names})[0].reshape(-1)

    def pcm(self, wave):
        import numpy as np
        up = np.zeros(len(wave) * 2, dtype=np.float32)
        up[::2] = wave
        low = np.convolve(up, self.taps, mode="same")[::3]
        loudest = float(np.abs(low).max(initial=0.0))
        if loudest > 0.99:
            low = low * (0.99 / loudest)
        return (low * 32767).astype("<i2").tobytes()

    def say(self, text, voice):
        """PCM of the text, a sentence at a time; what has nothing to pronounce is left out."""
        from cut import add_final_mark, cut_piece, split_sentences
        from liltts.text import UnreadableText, phonemize
        todo = split_sentences(add_final_mark(text))
        while todo:
            piece = todo.pop(0)
            if not piece.strip():
                continue
            try:
                phonemes = phonemize(piece)
            except UnreadableText:
                continue
            if len(phonemes) > self.config["max_tokens"] - MARGIN:
                todo[:0] = cut_piece(piece)
                continue
            yield self.pcm(self.wave(phonemes, voice))


def main():
    models = sys.argv[1]
    threads = max(1, min(4, (os.cpu_count() or 2) - 1))
    # stdout carries frames only: whatever a library prints goes to stderr
    out = os.fdopen(os.dup(1), "wb")
    os.dup2(2, 1)
    parts = {}

    def part(name):
        if name not in parts:
            parts[name] = (Listener if name == "stt" else Speaker)(models, threads)
        return parts[name]

    def send(head, payload=b""):
        if payload:
            head["bytes"] = len(payload)
        out.write(json.dumps(head, ensure_ascii=False).encode("utf-8") + b"\n" + payload)
        out.flush()

    while line := sys.stdin.buffer.readline():
        request = json.loads(line)
        payload = sys.stdin.buffer.read(request.get("bytes", 0))
        number = request["id"]
        try:
            if request["op"] == "stt":
                send({"id": number, "done": True, "text": part("stt").hear(payload)})
                continue
            if request["op"] == "tts":
                for pcm in part("tts").say(request["text"], request["voice"]):
                    send({"id": number}, pcm)
            else:
                part(request["what"])
            send({"id": number, "done": True})
        except BrokenPipeError:
            return
        except Exception as error:  # one bad request must not end the worker
            # the kind only: a message could carry what was said
            send({"id": number, "error": type(error).__name__})
            print(f"{request['op']}: {type(error).__name__}", file=sys.stderr, flush=True)


if __name__ == "__main__":
    main()
