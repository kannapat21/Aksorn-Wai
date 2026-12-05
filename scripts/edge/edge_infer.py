"""Minimal PyTorch inference for typhoon-ai/typhoon-asr-edge (NeMo FastConformer hybrid TDT+CTC),
written because NeMo needs Python >= 3.10 (+triton) and this Mac only has Python 3.9 and no Rust toolchain.
Reads the unpacked .nemo (model_weights.ckpt + tokenizer.model). Greedy TDT (default) or greedy CTC.

usage: bench/v2/.venv/bin/python bench/v2/edge_infer.py <model_dir> a.wav [b.wav ...] [--ctc]
"""
import glob
import math
import os
import sys
import wave

import numpy as np
import sentencepiece as spm
import torch
import torch.nn.functional as F

DURATIONS = [0, 1, 2, 3, 4]
D, H, NL = 256, 4, 16


class Edge:
    def __init__(self, d):
        self.sd = torch.load(os.path.join(d, "model_weights.ckpt"), map_location="cpu")
        self.sp = spm.SentencePieceProcessor(model_file=glob.glob(os.path.join(d, "*tokenizer.model"))[0])
        self.V = 2048  # blank = 2048
        p = self.sd
        self.lstm = torch.nn.LSTM(640, 640, 1, batch_first=True)
        self.lstm.load_state_dict({k.split("lstm.")[1]: v for k, v in p.items() if "dec_rnn.lstm" in k})
        self.lstm.eval()

    # ---------- features (NeMo AudioToMelSpectrogramPreprocessor, eval mode) ----------
    def features(self, x):
        p = self.sd
        x = torch.cat([x[:1], x[1:] - 0.97 * x[:-1]])  # preemph
        s = torch.stft(x, n_fft=512, hop_length=160, win_length=400, window=p["preprocessor.featurizer.window"],
                       center=True, pad_mode="constant", return_complex=True)
        s = s.abs().pow(2)
        m = torch.matmul(p["preprocessor.featurizer.fb"][0], s)
        m = torch.log(m + 2 ** -24)
        n = x.shape[0] // 160 + 1
        m = m[:, :n]
        mean = m.mean(1, keepdim=True)
        std = m.std(1, keepdim=True)  # unbiased, as NeMo
        return (m - mean) / (std + 1e-5)  # (80, T)

    # ---------- encoder ----------
    def encode(self, feat):
        p, P = self.sd, "encoder."
        x = feat.T[None, None]  # (1,1,T,80)
        x = F.relu(F.conv2d(x, p[P + "pre_encode.conv.0.weight"], p[P + "pre_encode.conv.0.bias"], 2, 1))
        for a, b in ((2, 3), (5, 6)):
            x = F.conv2d(x, p[P + f"pre_encode.conv.{a}.weight"], p[P + f"pre_encode.conv.{a}.bias"], 2, 1, groups=D)
            x = F.relu(F.conv2d(x, p[P + f"pre_encode.conv.{b}.weight"], p[P + f"pre_encode.conv.{b}.bias"]))
        b_, c, t, f = x.shape
        x = x.transpose(1, 2).reshape(1, t, c * f)
        x = F.linear(x, p[P + "pre_encode.out.weight"], p[P + "pre_encode.out.bias"])
        x = x * math.sqrt(D)  # xscaling
        T = x.shape[1]
        pos = torch.arange(T - 1, -T, -1, dtype=torch.float32)[:, None]
        div = torch.exp(torch.arange(0, D, 2, dtype=torch.float32) * -(math.log(10000.0) / D))
        pe = torch.zeros(2 * T - 1, D)
        pe[:, 0::2] = torch.sin(pos * div)
        pe[:, 1::2] = torch.cos(pos * div)
        pe = pe[None]
        for i in range(NL):
            x = self.layer(x, pe, f"{P}layers.{i}.")
        return x[0]  # (T, D)

    def ln(self, x, k):
        return F.layer_norm(x, (D,), self.sd[k + ".weight"], self.sd[k + ".bias"], 1e-5)

    def lin(self, x, k, bias=True):
        return F.linear(x, self.sd[k + ".weight"], self.sd[k + ".bias"] if bias else None)

    def ff(self, x, k):
        return self.lin(F.silu(self.lin(x, k + ".linear1")), k + ".linear2")

    def layer(self, x, pe, k):
        p = self.sd
        r = x + 0.5 * self.ff(self.ln(x, k + "norm_feed_forward1"), k + "feed_forward1")
        # rel-pos self attention
        y = self.ln(r, k + "norm_self_att")
        T, dk = y.shape[1], D // H
        q = self.lin(y, k + "self_attn.linear_q").view(1, T, H, dk)
        kk = self.lin(y, k + "self_attn.linear_k").view(1, T, H, dk).transpose(1, 2)
        v = self.lin(y, k + "self_attn.linear_v").view(1, T, H, dk).transpose(1, 2)
        pp = self.lin(pe, k + "self_attn.linear_pos", bias=False).view(1, -1, H, dk).transpose(1, 2)
        qu = (q + p[k + "self_attn.pos_bias_u"]).transpose(1, 2)
        qv = (q + p[k + "self_attn.pos_bias_v"]).transpose(1, 2)
        ac = qu @ kk.transpose(-2, -1)
        bd = qv @ pp.transpose(-2, -1)  # (1,H,T,2T-1)
        b, h, ql, pl = bd.shape
        bd = F.pad(bd, (1, 0)).view(b, h, -1, ql)[:, :, 1:].reshape(b, h, ql, pl)[:, :, :, :T]  # rel_shift
        att = torch.softmax((ac + bd) / math.sqrt(dk), -1)
        y = (att @ v).transpose(1, 2).reshape(1, T, D)
        r = r + self.lin(y, k + "self_attn.linear_out")
        # conv module
        y = self.ln(r, k + "norm_conv").transpose(1, 2)
        y = F.conv1d(y, p[k + "conv.pointwise_conv1.weight"], p[k + "conv.pointwise_conv1.bias"])
        y = F.glu(y, dim=1)
        y = F.conv1d(y, p[k + "conv.depthwise_conv.weight"], p[k + "conv.depthwise_conv.bias"], padding=4, groups=D)
        y = F.batch_norm(y, p[k + "conv.batch_norm.running_mean"], p[k + "conv.batch_norm.running_var"],
                         p[k + "conv.batch_norm.weight"], p[k + "conv.batch_norm.bias"], False, 0.0, 1e-5)
        y = F.silu(y)
        y = F.conv1d(y, p[k + "conv.pointwise_conv2.weight"], p[k + "conv.pointwise_conv2.bias"]).transpose(1, 2)
        r = r + y
        r = r + 0.5 * self.ff(self.ln(r, k + "norm_feed_forward2"), k + "feed_forward2")
        return self.ln(r, k + "norm_out")

    # ---------- decoders ----------
    def ctc(self, enc):
        p = self.sd
        lg = F.linear(enc, p["ctc_decoder.decoder_layers.0.weight"][:, :, 0], p["ctc_decoder.decoder_layers.0.bias"])
        ids = lg.argmax(-1).tolist()
        out, prev = [], None
        for i in ids:
            if i != prev and i != self.V:
                out.append(i)
            prev = i
        return out

    def pred(self, tok, state):
        e = self.sd["decoder.prediction.embed.weight"][tok][None, None]
        g, state = self.lstm(e, state)
        return self.lin(g[0, 0], "joint.pred"), state

    def tdt(self, enc, max_symbols=10):
        fe = self.lin(enc, "joint.enc")  # (T,640)
        T = fe.shape[0]
        g, state = self.pred(self.V, None)  # start symbol = blank (pad, zero embedding)
        out, t = [], 0
        while t < T:
            n = 0
            while True:
                lg = self.lin(F.relu(fe[t] + g), "joint.joint_net.2")
                k = int(lg[: self.V + 1].argmax())
                skip = DURATIONS[int(lg[self.V + 1:].argmax())]
                if k != self.V:
                    out.append(k)
                    g, state = self.pred(k, state)
                elif skip == 0:
                    skip = 1
                n += 1
                if skip > 0:
                    t += skip
                    break
                if n >= max_symbols:
                    t += 1
                    break
        return out

    @torch.inference_mode()
    def transcribe(self, path, use_ctc=False):
        with wave.open(path) as w:
            assert w.getframerate() == 16000 and w.getnchannels() == 1 and w.getsampwidth() == 2
            x = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
        enc = self.encode(self.features(torch.from_numpy(x)))
        ids = self.ctc(enc) if use_ctc else self.tdt(enc)
        return self.sp.decode(ids)


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    m = Edge(args[0])
    for f in args[1:]:
        print(f, "|", m.transcribe(f, "--ctc" in sys.argv))
