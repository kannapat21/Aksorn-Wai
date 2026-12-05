"""Reference decoder for the exported typhoon-asr-edge ONNX files: numpy features + onnxruntime + greedy TDT.
Written to be ported line by line to JavaScript (onnxruntime-web). Needs only numpy and onnxruntime.

usage: python reference_onnx.py <model_dir> a.wav [b.wav ...] [--fp32]
  <model_dir> holds encoder.int8.onnx (or encoder.onnx with --fp32), decoder_joint.onnx, tokens.json, mel_fb.json
"""
import json
import os
import sys
import wave

import numpy as np
import onnxruntime as ort

SR, N_FFT, WIN, HOP, PREEMPH, GUARD, EPS = 16000, 512, 400, 160, 0.97, 2.0 ** -24, 1e-5


def read_wav(path):
    """16 kHz mono int16 wav -> float32 in [-1, 1]."""
    with wave.open(path) as w:
        assert w.getframerate() == SR and w.getnchannels() == 1 and w.getsampwidth() == 2
        return np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0


def features(x, fb):
    """x: float32 samples. fb: (80, 257) mel filterbank. Returns float32 (80, T), T = len(x)//160 + 1."""
    x = x.astype(np.float64)
    y = np.empty_like(x)  # preemphasis
    y[0] = x[0]
    y[1:] = x[1:] - PREEMPH * x[:-1]
    n = np.arange(WIN)
    win = 0.5 - 0.5 * np.cos(2 * np.pi * n / (WIN - 1))  # symmetric hann(400)
    w512 = np.zeros(N_FFT)
    w512[(N_FFT - WIN) // 2:(N_FFT - WIN) // 2 + WIN] = win  # centered in 512
    yp = np.concatenate([np.zeros(N_FFT // 2), y, np.zeros(N_FFT // 2)])  # center=True, zero padding
    T = len(x) // HOP + 1
    frames = np.stack([yp[t * HOP:t * HOP + N_FFT] for t in range(T)]) * w512  # (T, 512)
    spec = np.abs(np.fft.rfft(frames, axis=1)) ** 2  # (T, 257) power
    mel = np.log(spec @ fb.T.astype(np.float64) + GUARD).T  # (80, T)
    mean = mel.mean(1, keepdims=True)
    std = np.sqrt(((mel - mean) ** 2).sum(1, keepdims=True) / (T - 1))  # unbiased
    return ((mel - mean) / (std + EPS)).astype(np.float32)


class EdgeOnnx:
    def __init__(self, d, fp32=False):
        so = ort.SessionOptions()
        self.enc = ort.InferenceSession(os.path.join(d, "encoder.onnx" if fp32 else "encoder.int8.onnx"), so,
                                        providers=["CPUExecutionProvider"])
        self.dec = ort.InferenceSession(os.path.join(d, "decoder_joint.onnx"), so, providers=["CPUExecutionProvider"])
        self.tok = json.load(open(os.path.join(d, "tokens.json"), encoding="utf-8"))
        self.fb = np.array(json.load(open(os.path.join(d, "mel_fb.json")))["fb"], dtype=np.float32)
        self.blank = self.tok["blank_id"]
        self.durations = self.tok["durations"]
        self.max_symbols = self.tok["max_symbols_per_frame"]
        self.skip_ids = set(self.tok["control_ids"])

    def encode(self, feat):
        enc, enc_len = self.enc.run(None, {"features": feat[None], "length": np.array([feat.shape[1]], dtype=np.int64)})
        return enc[0], int(enc_len[0])  # (T', 640)

    def step(self, frame, token, h, c):
        return self.dec.run(None, {"enc_frame": frame[None], "token": np.array([token], dtype=np.int64), "h": h, "c": c})

    def tdt(self, enc):
        """Greedy TDT. State (h, c) is the LSTM state BEFORE feeding `last`; the step feeds `last` every call
        and its h_out/c_out are kept only when a non-blank token is emitted."""
        T = enc.shape[0]
        h = np.zeros((1, 1, 640), np.float32)
        c = np.zeros((1, 1, 640), np.float32)
        last = self.blank  # start symbol = blank (its embedding is all zeros)
        out, t = [], 0
        while t < T:
            n = 0
            while True:
                tl, dl, h2, c2 = self.step(enc[t], last, h, c)
                k = int(np.argmax(tl[0]))
                skip = self.durations[int(np.argmax(dl[0]))]
                if k != self.blank:
                    out.append(k)
                    last, h, c = k, h2, c2
                elif skip == 0:
                    skip = 1
                n += 1
                if skip > 0:
                    t += skip
                    break
                if n >= self.max_symbols:
                    t += 1
                    break
        return out

    def detok(self, ids):
        s = "".join(self.tok["pieces"][i] for i in ids if i not in self.skip_ids)
        return s.replace(self.tok["word_marker"], " ").lstrip(" ")

    def transcribe(self, path):
        feat = features(read_wav(path), self.fb)
        enc, _ = self.encode(feat)
        ids = self.tdt(enc)
        return self.detok(ids), ids, feat, enc


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    m = EdgeOnnx(args[0], "--fp32" in sys.argv)
    for f in args[1:]:
        print(f, "|", m.transcribe(f)[0])
