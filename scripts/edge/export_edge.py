"""Export typhoon-ai/typhoon-asr-edge (NeMo FastConformer hybrid TDT+CTC, CC-BY-SA-4.0) to ONNX for onnxruntime-web.

Reads the unpacked .nemo (model_weights.ckpt, *tokenizer.model, model_config.yaml) and writes into OUT:
  encoder.onnx         fp32 encoder: features [1,80,T] float32 + length [1] int64
                       -> enc [1,T',640] (encoder output already projected by joint.enc) + enc_len [1] int64
  encoder.int8.onnx    same, MatMul weights dynamically quantized to int8 (per-channel)
  decoder_joint.onnx   one TDT step: enc_frame [1,640], token [1] int64, h [1,1,640], c [1,1,640]
                       -> token_logits [1,2049], duration_logits [1,5], h_out, c_out
  tokens.json, preproc.json, mel_fb.json

The graph is the same math as edge_infer.py (the PyTorch port), except that every 1x1 conv of the conformer
conv module is written as a Linear so that it becomes a MatMul the quantizer can handle (identical math).

usage: .venv/bin/python export_edge.py <unpacked_nemo_dir> <out_dir>
"""
import glob
import json
import math
import os
import sys

import numpy as np
import sentencepiece as spm
import torch
import torch.nn.functional as F

D, H, NL, V = 256, 4, 16, 2048
DURATIONS = [0, 1, 2, 3, 4]


class Encoder(torch.nn.Module):
    def __init__(self, sd):
        super().__init__()
        self.names = {}
        for k, v in sd.items():
            if k.startswith("encoder.") or k.startswith("joint.enc"):
                n = k.replace(".", "__")
                self.names[k] = n
                self.register_buffer(n, v.clone().float())

    def w(self, k):
        return getattr(self, self.names[k])

    def lin(self, x, k, bias=True):
        return F.linear(x, self.w(k + ".weight"), self.w(k + ".bias") if bias else None)

    def ln(self, x, k):
        return F.layer_norm(x, (D,), self.w(k + ".weight"), self.w(k + ".bias"), 1e-5)

    def ff(self, x, k):
        return self.lin(F.silu(self.lin(x, k + ".linear1")), k + ".linear2")

    def forward(self, features, length):
        P = "encoder."
        feat = features[:, :, : length[0]]
        x = feat.transpose(1, 2)[:, None]  # (1,1,T,80)
        x = F.relu(F.conv2d(x, self.w(P + "pre_encode.conv.0.weight"), self.w(P + "pre_encode.conv.0.bias"), 2, 1))
        for a, b in ((2, 3), (5, 6)):
            x = F.conv2d(x, self.w(P + f"pre_encode.conv.{a}.weight"), self.w(P + f"pre_encode.conv.{a}.bias"), 2, 1, groups=D)
            x = F.relu(F.conv2d(x, self.w(P + f"pre_encode.conv.{b}.weight"), self.w(P + f"pre_encode.conv.{b}.bias")))
        x = x.permute(0, 2, 1, 3)  # (1,t,c,f)
        x = x.reshape(1, x.shape[1], -1)
        x = self.lin(x, P + "pre_encode.out") * math.sqrt(D)
        T = x.shape[1]
        pos = torch.arange(T - 1, -T, -1, dtype=torch.float32)[:, None]
        div = torch.exp(torch.arange(0, D, 2, dtype=torch.float32) * -(math.log(10000.0) / D))
        ang = pos * div  # (2T-1, D/2)
        pe = torch.stack([torch.sin(ang), torch.cos(ang)], -1).reshape(1, -1, D)
        for i in range(NL):
            x = self.layer(x, pe, f"{P}layers.{i}.")
        enc = self.lin(x, "joint.enc")  # (1,T',640)
        enc_len = torch.tensor([0], dtype=torch.int64) + T
        return enc, enc_len

    def layer(self, x, pe, k):
        r = x + 0.5 * self.ff(self.ln(x, k + "norm_feed_forward1"), k + "feed_forward1")
        y = self.ln(r, k + "norm_self_att")
        T, dk = y.shape[1], D // H
        q = self.lin(y, k + "self_attn.linear_q").reshape(1, T, H, dk)
        kk = self.lin(y, k + "self_attn.linear_k").reshape(1, T, H, dk).transpose(1, 2)
        v = self.lin(y, k + "self_attn.linear_v").reshape(1, T, H, dk).transpose(1, 2)
        pp = self.lin(pe, k + "self_attn.linear_pos", bias=False).reshape(1, -1, H, dk).transpose(1, 2)
        qu = (q + self.w(k + "self_attn.pos_bias_u")).transpose(1, 2)
        qv = (q + self.w(k + "self_attn.pos_bias_v")).transpose(1, 2)
        ac = qu @ kk.transpose(-2, -1)
        bd = qv @ pp.transpose(-2, -1)  # (1,H,T,2T-1)
        pl = bd.shape[3]
        bd = F.pad(bd, (1, 0)).reshape(1, H, -1, T)[:, :, 1:].reshape(1, H, T, pl)[:, :, :, :T]  # rel_shift
        att = torch.softmax((ac + bd) / math.sqrt(dk), -1)
        y = (att @ v).transpose(1, 2).reshape(1, T, D)
        r = r + self.lin(y, k + "self_attn.linear_out")
        # conv module; pointwise convs as Linear (same math)
        y = self.ln(r, k + "norm_conv")
        y = F.linear(y, self.w(k + "conv.pointwise_conv1.weight")[:, :, 0], self.w(k + "conv.pointwise_conv1.bias"))
        y = F.glu(y, dim=-1).transpose(1, 2)
        y = F.conv1d(y, self.w(k + "conv.depthwise_conv.weight"), self.w(k + "conv.depthwise_conv.bias"), padding=4, groups=D)
        y = F.batch_norm(y, self.w(k + "conv.batch_norm.running_mean"), self.w(k + "conv.batch_norm.running_var"),
                         self.w(k + "conv.batch_norm.weight"), self.w(k + "conv.batch_norm.bias"), False, 0.0, 1e-5)
        y = F.silu(y).transpose(1, 2)
        y = F.linear(y, self.w(k + "conv.pointwise_conv2.weight")[:, :, 0], self.w(k + "conv.pointwise_conv2.bias"))
        r = r + y
        r = r + 0.5 * self.ff(self.ln(r, k + "norm_feed_forward2"), k + "feed_forward2")
        return self.ln(r, k + "norm_out")


class DecoderJoint(torch.nn.Module):
    """One TDT greedy step. Feeds `token` to the prediction LSTM from state (h, c), then joins with enc_frame."""

    def __init__(self, sd):
        super().__init__()
        self.embed = torch.nn.Parameter(sd["decoder.prediction.embed.weight"].clone())
        self.lstm = torch.nn.LSTM(640, 640, 1, batch_first=True)
        self.lstm.load_state_dict({k.split("lstm.")[1]: v for k, v in sd.items() if "dec_rnn.lstm" in k})
        self.pred = torch.nn.Linear(640, 640)
        self.pred.load_state_dict({"weight": sd["joint.pred.weight"], "bias": sd["joint.pred.bias"]})
        self.out = torch.nn.Linear(640, V + 1 + len(DURATIONS))
        self.out.load_state_dict({"weight": sd["joint.joint_net.2.weight"], "bias": sd["joint.joint_net.2.bias"]})

    def forward(self, enc_frame, token, h, c):
        e = self.embed[token][:, None]  # (1,1,640)
        g, (h2, c2) = self.lstm(e, (h, c))
        lg = self.out(torch.relu(enc_frame + self.pred(g[:, 0])))
        return lg[:, : V + 1], lg[:, V + 1:], h2, c2


def sig7(a):
    return [float(f"{x:.7g}") for x in a]


def main(src, out):
    os.makedirs(out, exist_ok=True)
    sd = torch.load(os.path.join(src, "model_weights.ckpt"), map_location="cpu")

    enc = Encoder(sd).eval()
    T = 900
    feats, length = torch.randn(1, 80, T), torch.tensor([T], dtype=torch.int64)
    torch.onnx.export(enc, (feats, length), os.path.join(out, "encoder.onnx"), opset_version=17, dynamo=False,
                      input_names=["features", "length"], output_names=["enc", "enc_len"],
                      dynamic_axes={"features": {2: "T"}, "enc": {1: "T_out"}}, do_constant_folding=True)

    dj = DecoderJoint(sd).eval()
    z = torch.zeros(1, 1, 640)
    torch.onnx.export(dj, (torch.zeros(1, 640), torch.tensor([V]), z, z), os.path.join(out, "decoder_joint.onnx"),
                      opset_version=17, dynamo=False, input_names=["enc_frame", "token", "h", "c"],
                      output_names=["token_logits", "duration_logits", "h_out", "c_out"], do_constant_folding=True)

    from onnxruntime.quantization import QuantType, quantize_dynamic
    quantize_dynamic(os.path.join(out, "encoder.onnx"), os.path.join(out, "encoder.int8.onnx"),
                     weight_type=QuantType.QInt8, per_channel=True, op_types_to_quantize=["MatMul", "Gemm"])

    sp = spm.SentencePieceProcessor(model_file=glob.glob(os.path.join(src, "*tokenizer.model"))[0])
    pieces = [sp.id_to_piece(i) for i in range(sp.get_piece_size())]
    json.dump({"pieces": pieces, "vocab_size": len(pieces), "blank_id": V,
               "control_ids": [i for i in range(len(pieces)) if sp.is_control(i) or sp.is_unknown(i)],
               "byte_ids": [i for i in range(len(pieces)) if sp.is_byte(i)],
               "word_marker": "▁", "durations": DURATIONS, "max_symbols_per_frame": 10,
               "decode": "join pieces of non-control ids, replace ▁ with a space, strip leading space (SentencePiece decode)"},
              open(os.path.join(out, "tokens.json"), "w"), ensure_ascii=False)

    fb = sd["preprocessor.featurizer.fb"][0].numpy()  # (80, 257)
    json.dump({"shape": list(fb.shape), "fb": [sig7(r) for r in fb]}, open(os.path.join(out, "mel_fb.json"), "w"))
    json.dump({
        "source": "NeMo AudioToMelSpectrogramPreprocessor (FilterbankFeatures), eval mode, values from model_config.yaml + NeMo defaults",
        "sample_rate": 16000, "input": "mono float32 in [-1,1] (int16 / 32768)",
        "dither": 0.0, "preemph": 0.97, "preemph_formula": "y[0]=x[0]; y[i]=x[i]-0.97*x[i-1]",
        "n_fft": 512, "win_length": 400, "hop_length": 160,
        "window": "hann, symmetric (torch.hann_window(400, periodic=False)): w[n]=0.5-0.5*cos(2*pi*n/399)",
        "window_placement": "400-sample window zero-padded to 512, centered (56 zeros on each side), as torch.stft does",
        "center": True, "center_pad": 256, "pad_mode": "constant (zeros)",
        "n_frames": "floor(num_samples / 160) + 1", "mag_power": 2.0, "spectrum": "|rfft(512)|^2, 257 bins",
        "n_mels": 80, "fmin": 0.0, "fmax": 8000.0, "mel_scale": "slaney (librosa htk=False)", "mel_norm": "slaney",
        "mel_fb_file": "mel_fb.json (80 x 257, exact matrix from the checkpoint, mel = fb @ power_spectrum)",
        "log": True, "log_zero_guard_type": "add", "log_zero_guard_value": 2 ** -24, "log_formula": "ln(mel + 2^-24)",
        "normalize": "per_feature", "normalize_formula": "per mel bin over time: (x - mean) / (std + 1e-5), std unbiased (divide by T-1)",
        "normalize_eps": 1e-5, "frame_splicing": 1, "pad_to": 0,
        "feature_layout": "[1, 80, T] float32, row-major (mel bin major)",
        "encoder_subsampling": 8, "encoder_out_len": "3x: L = floor((L - 1) / 2) + 1", "encoder_out_dim": 640,
    }, open(os.path.join(out, "preproc.json"), "w"), indent=1)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
