"""Check the ONNX export against the PyTorch port (edge_infer.py) and write ref/expected.json.

usage: .venv/bin/python eval_edge.py <unpacked_nemo_dir> <onnx_dir> <manifest.json> <ref_dir>
manifest.json: list of {"file", "ref", "chunks": [{"path"}]} (the bench/v2 manifest); the first 30 entries are FLEURS.
"""
import json
import os
import re
import shutil
import statistics
import sys
import time
import unicodedata

import numpy as np
import torch

from edge_infer import Edge
from reference_onnx import EdgeOnnx, features, read_wav


def norm(s):
    s = unicodedata.normalize("NFC", s).lower()
    return re.sub(r"[^฀-๿a-z0-9]", "", s)


def cer(ref, hyp):
    r, h = norm(ref), norm(hyp)
    if not r:
        return 0.0 if not h else 1.0
    prev = list(range(len(h) + 1))
    for i, rc in enumerate(r, 1):
        cur = [i] + [0] * len(h)
        for j, hc in enumerate(h, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (rc != hc))
        prev = cur
    return prev[-1] / len(r)


def main(src, onnx_dir, manifest, ref_dir):
    pt = Edge(src)
    q8 = EdgeOnnx(onnx_dir)
    f32 = EdgeOnnx(onnx_dir, fp32=True)
    items = json.load(open(manifest))[:30]
    os.makedirs(ref_dir, exist_ok=True)

    rows, refs, tq8, tpt = [], [], 0.0, 0.0
    for idx, it in enumerate(items):
        assert len(it["chunks"]) == 1
        path = it["chunks"][0]["path"]
        x = read_wav(path)
        with torch.inference_mode():
            t = time.time()
            ft = pt.features(torch.from_numpy(x))
            et = pt.encode(ft)
            ids_pt = pt.tdt(et)
            tpt += time.time() - t
            et_proj = pt.lin(et, "joint.enc").numpy()
        txt_pt = pt.sp.decode(ids_pt)
        t = time.time()
        txt_q8, ids_q8, fn, enc_q8 = q8.transcribe(path)
        tq8 += time.time() - t
        txt_f32, ids_f32, _, enc_f32 = f32.transcribe(path)
        row = {"file": it["file"], "ref": it["ref"], "pt": txt_pt, "onnx_fp32": txt_f32, "onnx_int8": txt_q8,
               "feat_maxabs_diff": float(np.abs(fn - ft.numpy()).max()),
               "enc_fp32_maxabs_diff": float(np.abs(enc_f32 - et_proj).max()),
               "enc_int8_maxabs_diff": float(np.abs(enc_q8 - et_proj).max()),
               "cer_int8_vs_pt": cer(txt_pt, txt_q8), "cer_fp32_vs_pt": cer(txt_pt, txt_f32),
               "cer_pt_vs_ref": cer(it["ref"], txt_pt), "cer_int8_vs_ref": cer(it["ref"], txt_q8)}
        rows.append(row)
        print(idx, it["file"], round(row["cer_int8_vs_pt"], 4), round(row["feat_maxabs_diff"], 6), flush=True)
        if idx < 3:
            name = f"ref{idx + 1}.wav"
            shutil.copy(path, os.path.join(ref_dir, name))
            refs.append({"wav": name, "source": "google/fleurs th_th test, " + it["file"], "num_samples": int(len(x)),
                         "reference_text": it["ref"],
                         "features_shape": list(fn.shape), "features_first5x5": np.round(fn[:5, :5], 6).tolist(),
                         "features_first5x5_pytorch": np.round(ft.numpy()[:5, :5], 6).tolist(),
                         "encoder_out_shape": [1] + list(enc_q8.shape),
                         "encoder_out_first5_frame0_int8": np.round(enc_q8[0, :5], 5).tolist(),
                         "encoder_out_first5_frame0_pytorch": np.round(et_proj[0, :5], 5).tolist(),
                         "pytorch": {"ids": ids_pt, "text": txt_pt},
                         "onnx_int8": {"ids": ids_q8, "text": txt_q8},
                         "onnx_fp32": {"ids": ids_f32, "text": txt_f32}})

    def stats(key):
        v = [r[key] for r in rows]
        return {"mean": round(statistics.mean(v), 5), "median": round(statistics.median(v), 5), "max": round(max(v), 5)}

    def corpus(hyp_key, ref_key):
        tot = sum(len(norm(r[ref_key])) for r in rows)
        return round(sum(cer(r[ref_key], r[hyp_key]) * len(norm(r[ref_key])) for r in rows) / tot, 5)

    summary = {"clips": len(rows),
               "cer_int8_vs_pytorch": stats("cer_int8_vs_pt"), "cer_fp32_vs_pytorch": stats("cer_fp32_vs_pt"),
               "exact_text_match_int8": sum(r["pt"] == r["onnx_int8"] for r in rows),
               "exact_text_match_fp32": sum(r["pt"] == r["onnx_fp32"] for r in rows),
               "corpus_cer_vs_reference": {"pytorch": corpus("pt", "ref"), "onnx_int8": corpus("onnx_int8", "ref"),
                                           "onnx_fp32": corpus("onnx_fp32", "ref")},
               "max_feature_diff_numpy_vs_torch": max(r["feat_maxabs_diff"] for r in rows),
               "max_encoder_diff_fp32": max(r["enc_fp32_maxabs_diff"] for r in rows),
               "max_encoder_diff_int8": max(r["enc_int8_maxabs_diff"] for r in rows),
               "seconds_total_pytorch": round(tpt, 2), "seconds_total_onnx_int8": round(tq8, 2),
               "file_bytes": {f: os.path.getsize(os.path.join(onnx_dir, f)) for f in sorted(os.listdir(onnx_dir))}}
    json.dump({"note": "features_first5x5 = features[0:5 mel bins, 0:5 frames] of the [80, T] matrix (numpy path in "
                       "reference_onnx.py); encoder_out = encoder.int8.onnx output 'enc' (already projected by joint.enc, dim 640)",
               "refs": refs, "summary": summary},
              open(os.path.join(ref_dir, "expected.json"), "w"), ensure_ascii=False, indent=1)
    json.dump(rows, open(os.path.join(ref_dir, "fleurs30_rows.json"), "w"), ensure_ascii=False, indent=1)
    print(json.dumps(summary, indent=1))


if __name__ == "__main__":
    main(*sys.argv[1:5])
