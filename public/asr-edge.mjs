/*
 * ถอดเสียงภาษาไทยในเครื่องลูกค้า ด้วยโมเดล Typhoon ASR Edge (33M พารามิเตอร์, CC-BY-SA-4.0)
 *   เสียงไม่ออกจากเครื่องลูกค้า ไม่ต้องใช้ Groq · โมเดลโหลดครั้งแรกครั้งเดียว (~40 MB) แล้วเก็บไว้ในเครื่อง
 *
 *   เสียง 16 kHz → mel spectrogram (เหมือน NeMo) → encoder (ONNX) → ถอดแบบ TDT ทีละเฟรม (decoder_joint ONNX)
 *   → ชิ้นคำ (SentencePiece) พร้อมเวลา → คำ [{ text, start, end }] รูปแบบเดียวกับผลจาก Groq
 *
 * ใช้ได้ทั้งในเบราว์เซอร์ (render-ui.js) และในเทสต์ (Node ส่ง ort กับตัวอ่านไฟล์มาเอง)
 */

export const MODEL_BASE = '/asr/edge/';
export const ORT_URL = '/vendor/ort/ort.wasm.min.mjs';
const CACHE = 'aksorn-asr-edge-v1';

// ---------- mel spectrogram แบบ NeMo AudioToMelSpectrogramPreprocessor ----------

// FFT แบบ radix-2 (in-place) · re, im: Float64Array ยาว n (กำลังของ 2)
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

function windowOf(type, len) {
  const w = new Float64Array(len);
  // torch.hann_window(periodic=False) แบบที่ NeMo ใช้: w[n] = 0.5 - 0.5 cos(2πn / (len-1))
  for (let i = 0; i < len; i++) {
    const x = (2 * Math.PI * i) / (len - 1);
    w[i] = type === 'hamming' ? 0.54 - 0.46 * Math.cos(x) : type === 'ones' || type === 'none' ? 1 : 0.5 - 0.5 * Math.cos(x);
  }
  return w;
}

/*
 * pcm: Float32Array (-1..1) · pre: preproc.json · fb: mel filterbank [n_mels][n_fft/2+1]
 * → { data: Float32Array [n_mels * T] (แถวละ mel), T, valid }
 */
export function melFeatures(pcm, pre, fb) {
  const nFft = pre.n_fft, hop = pre.hop_length, winLen = pre.win_length, nMels = pre.n_mels;
  const bins = nFft / 2 + 1;
  // pre-emphasis
  const x = new Float64Array(pcm.length);
  const pe = pre.preemph || 0;
  for (let i = 0; i < pcm.length; i++) x[i] = pe ? pcm[i] - (i ? pe * pcm[i - 1] : 0) : pcm[i];
  if (pe) x[0] = pcm[0];
  // center=True เติมศูนย์หัวท้าย n_fft/2 (pad_mode constant)
  const half = nFft >> 1;
  const T = 1 + Math.floor(x.length / hop);
  const valid = Math.min(T, Math.floor(x.length / hop) + 1);
  const win = windowOf(/hamming/.test(pre.window || '') ? 'hamming' : 'hann', winLen);
  const wOff = (nFft - winLen) >> 1; // หน้าต่างสั้นกว่า n_fft = วางกลาง (เหมือน torch.stft)
  const power = pre.mag_power ?? 2;
  const guard = pre.log_zero_guard_value ?? 2 ** -24;
  const out = new Float32Array(nMels * T);
  const re = new Float64Array(nFft), im = new Float64Array(nFft), mag = new Float64Array(bins);
  for (let t = 0; t < T; t++) {
    re.fill(0); im.fill(0);
    const s = t * hop - half;
    for (let k = 0; k < winLen; k++) {
      const idx = s + wOff + k;
      re[wOff + k] = idx >= 0 && idx < x.length ? x[idx] * win[k] : 0;
    }
    fft(re, im);
    for (let b = 0; b < bins; b++) {
      const m = Math.sqrt(re[b] * re[b] + im[b] * im[b]);
      mag[b] = power === 2 ? m * m : power === 1 ? m : m ** power;
    }
    for (let m = 0; m < nMels; m++) {
      const row = fb[m];
      let v = 0;
      for (let b = 0; b < bins; b++) v += row[b] * mag[b];
      out[m * T + t] = pre.log === false ? v : Math.log(v + guard);
    }
  }
  // per_feature: ปรับแต่ละ mel ให้ค่าเฉลี่ย 0 ส่วนเบี่ยงเบน 1 (คิดเฉพาะเฟรมที่มีเสียงจริง)
  if (pre.normalize === 'per_feature') {
    for (let m = 0; m < nMels; m++) {
      let mean = 0;
      for (let t = 0; t < valid; t++) mean += out[m * T + t];
      mean /= valid;
      let v = 0;
      for (let t = 0; t < valid; t++) { const d = out[m * T + t] - mean; v += d * d; }
      const std = Math.sqrt(v / Math.max(1, valid - 1)) + 1e-5;
      for (let t = 0; t < T; t++) out[m * T + t] = t < valid ? (out[m * T + t] - mean) / std : 0;
    }
  }
  return { data: out, T, valid };
}

// ---------- ชิ้นคำ → คำพร้อมเวลา ----------
const SP = '▁';
/*
 * toks: [{ id, frame, dur }] · pieces: id → ข้อความ (▁ = เว้นวรรคหน้าชิ้น) · sec: วินาทีต่อเฟรมของ encoder
 * → [{ text, start, end }] (text มีช่องว่างนำหน้าถ้าก่อนคำนี้มีเว้นวรรค) แบบเดียวกับผลของ Groq
 *   ชิ้นคำของโมเดลตัดกลางคำไทยได้ (เช่น "แจนิ|วอลแล") จึงต่อชิ้นในวลีเดียวกันแล้วตัดคำใหม่ด้วย Intl.Segmenter
 *   เวลาของแต่ละคำ = เวลาของชิ้นที่ตัวอักษรแรก/สุดท้ายของคำนั้นอยู่
 */
export function piecesToWords(toks, pieces, sec, { offset = 0 } = {}) {
  const phrases = [];
  let cur = null;
  for (const t of toks) {
    let p = pieces[t.id];
    if (p === undefined || /^<.*>$/.test(p)) continue;
    const lead = p.startsWith(SP);
    p = p.split(SP).join('');
    if (!p) { if (lead && cur) cur.closed = true; continue; }
    if (lead || !cur || cur.closed) { cur = { text: '', at: [], lead: lead && phrases.length > 0 }; phrases.push(cur); }
    const start = offset + t.frame * sec, end = offset + (t.frame + Math.max(1, t.dur || 1)) * sec;
    for (let k = 0; k < p.length; k++) cur.at.push([start, end]);
    cur.text += p;
  }
  const seg = typeof Intl === 'object' && Intl.Segmenter ? new Intl.Segmenter('th', { granularity: 'word' }) : null;
  const r3 = (x) => Math.round(x * 1000) / 1000;
  const words = [];
  for (const ph of phrases) {
    const parts = seg ? Array.from(seg.segment(ph.text), (x) => ({ s: x.segment, i: x.index })) : [{ s: ph.text, i: 0 }];
    let first = true;
    for (const { s, i } of parts) {
      if (!s.trim()) { first = false; continue; }
      const a = ph.at[i][0], b = ph.at[i + s.length - 1][1];
      words.push({ text: (first && ph.lead ? ' ' : '') + s, start: r3(a), end: r3(Math.max(b, a + 0.02)) });
      first = false;
    }
  }
  return words;
}

// ---------- โหลดไฟล์ (เก็บไว้ในเครื่อง ใช้ซ้ำครั้งต่อไปไม่ต้องโหลดใหม่) ----------
async function cachedBytes(url, onProgress) {
  let cache = null;
  try { cache = await caches.open(CACHE); } catch (e) { cache = null; }
  let res = cache ? await cache.match(url) : null;
  if (!res) {
    const r = await fetch(url, { credentials: 'same-origin' });
    if (!r.ok) throw new Error(`โหลดโมเดลไม่สำเร็จ (${r.status})`);
    const total = Number(r.headers.get('content-length')) || 0;
    const reader = r.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      if (total) onProgress(got / total);
    }
    const buf = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) { buf.set(c, o); o += c.length; }
    if (cache) cache.put(url, new Response(buf, { headers: { 'content-type': 'application/octet-stream' } })).catch(() => {});
    return buf;
  }
  onProgress(1);
  return new Uint8Array(await res.arrayBuffer());
}

/*
 * สร้างตัวถอดเสียง
 *   opts.ort: โมดูล onnxruntime (เทสต์ส่งมาเอง) · opts.read(name) → Uint8Array | string (เทสต์อ่านไฟล์เอง)
 */
export async function createEdgeAsr({ ort = null, read = null, base = MODEL_BASE, onProgress = () => {} } = {}) {
  if (!ort) {
    ort = await import(ORT_URL);
    ort.env.wasm.wasmPaths = new URL('/vendor/ort/', location.href).href;
    ort.env.wasm.numThreads = (globalThis.crossOriginIsolated && navigator.hardwareConcurrency > 2) ? Math.min(4, navigator.hardwareConcurrency - 1) : 1;
  }
  const meta = read ? null : await (await fetch(base + 'manifest.json', { credentials: 'same-origin' })).json();
  const file = async (name, w) => {
    if (read) return read(name);
    const ver = meta && meta.files && meta.files[name] ? `?v=${meta.files[name]}` : '';
    return cachedBytes(base + name + ver, (p) => onProgress(w * p));
  };
  const json = async (name) => { const b = await file(name, 0); return JSON.parse(typeof b === 'string' ? b : new TextDecoder().decode(b)); };
  const pre = await json('preproc.json');
  const fbj = await json('mel_fb.json');
  const fb = fbj.fb || fbj;
  const tok = await json('tokens.json');
  const encBytes = await file('encoder.int8.onnx', 0.53);
  const decBytes = await file('decoder_joint.onnx', 0.47);
  const so = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  const enc = await ort.InferenceSession.create(encBytes, so);
  const dec = await ort.InferenceSession.create(decBytes, so);
  const skip = new Set(tok.control_ids || []);
  const pieces = tok.pieces.map((p, i) => (skip.has(i) ? '<ctl>' : p));
  const blank = tok.blank_id ?? pieces.length;
  const durations = tok.durations || [0, 1, 2, 3, 4];
  const maxSym = tok.max_symbols_per_frame || 10;
  const sec = (pre.hop_length / pre.sample_rate) * (pre.encoder_subsampling || 8);
  const H = 640;

  // เฟรมของ encoder → ชิ้นคำ (TDT greedy แบบเดียวกับ scripts/edge/reference_onnx.py)
  //   สถานะ LSTM (h, c) = ก่อนป้อน last · เก็บสถานะใหม่เฉพาะตอนได้ชิ้นคำ (ไม่ใช่ blank)
  async function decode(enc, D, T) {
    let h = new ort.Tensor('float32', new Float32Array(H), [1, 1, H]);
    let c = new ort.Tensor('float32', new Float32Array(H), [1, 1, H]);
    let last = blank;
    const toks = [];
    let t = 0;
    while (t < T) {
      const frame = new ort.Tensor('float32', enc.slice(t * D, (t + 1) * D), [1, D]);
      for (let n = 1; ; n++) {
        const r = await dec.run({ enc_frame: frame, token: new ort.Tensor('int64', BigInt64Array.from([BigInt(last)]), [1]), h, c });
        const tl = r.token_logits.data, dl = r.duration_logits.data;
        let k = 0;
        for (let i = 1; i < tl.length; i++) if (tl[i] > tl[k]) k = i;
        let dk = 0;
        for (let i = 1; i < dl.length; i++) if (dl[i] > dl[dk]) dk = i;
        let step = durations[dk];
        if (k !== blank) {
          toks.push({ id: k, frame: t, dur: Math.max(1, step) });
          last = k; h = r.h_out; c = r.c_out;
        } else if (step === 0) step = 1;
        if (step > 0) { t += step; break; }
        if (n >= maxSym) { t += 1; break; }
      }
    }
    return toks;
  }

  /*
   * pcm: Int16Array หรือ Float32Array โมโน 16 kHz → { words, text, ms }
   *   offset: วินาทีเริ่มของท่อนนี้ในคลิป · keep: { a, b } เก็บเฉพาะคำที่กึ่งกลางอยู่ในช่วงนี้
   */
  async function transcribe(pcm, { offset = 0, keep = null } = {}) {
    const t0 = Date.now();
    const f = pcm instanceof Float32Array ? pcm : Float32Array.from(pcm, (v) => v / 32768);
    const { data, T, valid } = melFeatures(f, pre, fb);
    const r = await enc.run({
      features: new ort.Tensor('float32', data, [1, pre.n_mels, T]),
      length: new ort.Tensor('int64', BigInt64Array.from([BigInt(valid)]), [1]),
    });
    const out = r.enc; // [1, T', 640]
    const toks = await decode(out.data, out.dims[2], out.dims[1]);
    const words0 = piecesToWords(toks, pieces, sec, { offset });
    const words = keep ? words0.filter((w) => { const m = (w.start + w.end) / 2; return m >= keep.a && m < keep.b; }) : words0;
    return { words, text: words.map((w) => w.text).join('').trim(), ids: toks.map((x) => x.id), ms: Date.now() - t0 };
  }
  return { transcribe, pre, sec };
}

/*
 * ผลที่น่าสงสัย → ให้ Groq ถอดท่อนนี้แทน
 *   - ท่อนมีเสียงดังพอแต่ถอดไม่ได้สักคำ
 *   - ข้อความวนซ้ำ (ไปไปไปไป…) หรือพูดเร็วเกินคนจริง (> 25 ตัวอักษร/วินาที)
 */
export function looksWrong(words, sec) {
  const text = words.map((w) => w.text).join('').replace(/\s/g, '');
  if (!text) return sec > 2;
  if (/(.{1,6}?)\1{4,}/u.test(text)) return true;
  return text.length / Math.max(1, sec) > 25;
}
