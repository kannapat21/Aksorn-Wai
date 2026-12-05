// โหมด serverless: ปุ่มและแถบความคืบหน้าของงานที่เบราว์เซอร์ลูกค้าทำเอง (แอนิเมชันปรับแต่ง · ฟังเสียง · เบิร์นซับ)
import { renderAnimation, burnSubtitles, extractSpeech, wavePeaks, probeClip, playableClip, saveBlob, keepClip, loadClip, dropOldClips, supportInfo } from './render-engine.js';

const $ = (sel, el) => (el || document).querySelector(sel);
const csrfOf = (el) => el.getAttribute('data-csrf') || (document.querySelector('meta[name="csrf"]') || {}).content || '';
const fmtMB = (n) => `${(n / 1048576).toFixed(n > 104857600 ? 0 : 1)} MB`;

async function postJson(url, csrf, body) {
  const r = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify(body || {}) });
  let j = {};
  try { j = await r.json(); } catch (e) { j = {}; }
  if (!r.ok) throw new Error(j.error || `ร้านตอบกลับผิดปกติ (${r.status})`);
  return j;
}
async function getJson(url) {
  const r = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
  let j = {};
  try { j = await r.json(); } catch (e) { j = {}; }
  if (!r.ok) throw new Error(j.error || `ร้านตอบกลับผิดปกติ (${r.status})`);
  return j;
}

// แถบความคืบหน้า: [data-bar] [data-pct] [data-stage] [data-err] · ใส่เวลาที่เหลือ (จากความเร็วจริง) และปุ่มยกเลิกได้
const fmtEta = (s) => (s < 60 ? `${Math.max(1, s)} วินาที` : `${Math.floor(s / 60)} นาที ${s % 60 ? `${s % 60} วินาที` : ''}`.trim());
function progressUi(box) {
  const bar = $('[data-bar]', box), pct = $('[data-pct]', box), stage = $('[data-stage]', box), err = $('[data-err]', box);
  let last = 0, cancelBtn = null;
  return {
    set(p, text, info) {
      p = Math.max(last, Math.min(100, Math.round(p)));
      last = p;
      if (bar) bar.style.width = `${p}%`;
      if (pct) pct.textContent = `${p}%`;
      if (stage && text) stage.textContent = info && info.eta ? `${text} · เหลือประมาณ ${fmtEta(info.eta)}` : text;
    },
    reset() { last = 0; this.set(0); },
    error(t) { if (err) { err.textContent = t || ''; err.hidden = !t; } },
    // ปุ่มยกเลิก: คืนตัวควบคุม (AbortController) · เรียก done() เมื่อจบงาน
    cancelable() {
      const ctl = new AbortController();
      if (stage && stage.parentNode) {
        cancelBtn = document.createElement('button');
        cancelBtn.type = 'button'; cancelBtn.className = 'btn light small'; cancelBtn.textContent = 'ยกเลิก'; cancelBtn.style.marginLeft = '.6rem';
        cancelBtn.addEventListener('click', () => { cancelBtn.disabled = true; cancelBtn.textContent = 'กำลังยกเลิก…'; ctl.abort(); });
        stage.parentNode.appendChild(cancelBtn);
      }
      return { signal: ctl.signal, done: () => { if (cancelBtn) { cancelBtn.remove(); cancelBtn = null; } } };
    },
  };
}

function guardLeave(on) {
  const h = (e) => { e.preventDefault(); e.returnValue = ''; };
  if (on) window.addEventListener('beforeunload', h);
  return () => window.removeEventListener('beforeunload', h);
}

const unsupported = () => {
  const s = supportInfo();
  return !s.wasm || !s.offscreen ? 'เบราว์เซอร์นี้สร้างไฟล์ไม่ได้ ลองเปิดด้วย Chrome / Edge / Safari รุ่นใหม่' : '';
};

// ---------- 1) แอนิเมชันที่ปรับแต่ง (หน้าเวอร์ชันของฉัน) ----------
const job = $('[data-browser-job]');
if (job) {
  const ui = progressUi(job);
  const btn = $('[data-go]', job);
  const after = $('[data-after]', job);
  const csrf = csrfOf(job);
  const base = job.getAttribute('data-base');
  const mode = job.getAttribute('data-mode'); // create | download
  let busy = false;
  const go = async () => {
    if (busy) return;
    const bad = unsupported();
    if (bad) { ui.error(bad); return; }
    busy = true; ui.error(''); ui.reset();
    if (btn) { btn.disabled = true; btn.classList.add('loading'); }
    const release = guardLeave(true);
    const cancel = ui.cancelable();
    try {
      ui.set(1, 'กำลังเตรียม');
      const spec = await getJson(`${base}/spec${mode === 'download' ? '?download=1' : ''}`);
      const r = await renderAnimation(spec, (p, s, i) => ui.set(p, s, i), { signal: cancel.signal });
      saveBlob(r.blob, spec.fileName);
      if (mode !== 'download') await postJson(`${base}/finished`, csrf, { bytes: r.blob.size, ms: r.ms });
      ui.set(100, `บันทึกไฟล์ลงเครื่องแล้ว · ${fmtMB(r.blob.size)} (ถ้าไม่เห็นไฟล์ ดูในโฟลเดอร์ดาวน์โหลด)`);
      if (after) after.hidden = false;
      if (btn) { btn.hidden = true; }
    } catch (e) {
      const stopped = e && e.name === 'AbortError';
      ui.error(stopped ? 'ยกเลิกแล้ว กดสร้างใหม่ได้เมื่อพร้อม' : (e.message || 'สร้างไฟล์ไม่สำเร็จ'));
      if (!stopped && mode !== 'download') postJson(`${base}/failed`, csrf, { error: String(e.message || e) }).catch(() => {});
      ui.reset();
      if (btn) { btn.disabled = false; btn.classList.remove('loading'); btn.hidden = false; btn.textContent = stopped ? 'สร้างอีกครั้ง' : 'ลองอีกครั้ง'; }
    } finally {
      cancel.done();
      release();
      busy = false;
    }
  };
  if (btn) btn.addEventListener('click', go);
  if (job.hasAttribute('data-auto')) go();
}

// ---------- 2) ใส่ซับ: เลือกคลิป → แยกเสียงในเครื่อง → ส่งเสียงทีละท่อนให้ร้านถอด ----------
// โมเดลถอดเสียงของร้าน (Typhoon ASR Edge) โหลดครั้งเดียวต่อหน้า · โหลด/รันไม่ได้ = ใช้ Groq แทน
let edgeAsr = null;
function loadEdge(onProgress) {
  if (!edgeAsr) {
    edgeAsr = (async () => {
      if (typeof WebAssembly !== 'object' || (navigator.deviceMemory && navigator.deviceMemory < 2)) throw new Error('เครื่องนี้ไม่รองรับ');
      const m = await import('./asr-edge.mjs');
      return { ...(await m.createEdgeAsr({ onProgress })), looksWrong: m.looksWrong };
    })();
    edgeAsr.catch((e) => console.warn('[ใส่ซับ] ใช้ตัวถอดเสียงในเครื่องไม่ได้ ส่งให้ Groq แทน:', e));
  }
  return edgeAsr;
}

async function transcribeClip(id, file, csrf, ui, { edge = false } = {}) {
  ui.set(3, 'กำลังแยกเสียงพูดจากคลิป (ทำในเครื่องคุณ)');
  const parts = await extractSpeech(file, (p) => ui.set(3 + 22 * p, 'กำลังแยกเสียงพูดจากคลิป (ทำในเครื่องคุณ)'));
  const n = parts.length;
  let asr = null;
  if (edge) {
    try {
      asr = await loadEdge((p) => ui.set(25, `กำลังเตรียมตัวถอดเสียง (ครั้งแรกเท่านั้น) ${Math.round(p * 100)}%`));
    } catch (e) { asr = null; }
  }
  // ถอดในเครื่องทีละท่อน (ไม่แย่งเครื่องกัน) · ผลดี = ส่งแค่คำ · ผลน่าสงสัย/ถอดไม่ได้ = ส่งเสียงให้ Groq ตามเดิม
  let edgeLock = Promise.resolve();
  const local = (p) => {
    const run = edgeLock.then(async () => {
      try {
        const r = await asr.transcribe(p.pcm, { offset: p.start, keep: p.keepA !== undefined ? { a: p.keepA, b: p.keepB } : null });
        if (asr.looksWrong(r.words, (p.keepB ?? p.end) - (p.keepA ?? p.start))) { console.warn('[ใส่ซับ] ผลจากเครื่องน่าสงสัย ส่งให้ Groq:', r.text); return null; }
        return r.words;
      } catch (e) { console.warn('[ใส่ซับ] ถอดในเครื่องไม่สำเร็จ ส่งให้ Groq:', e); return null; }
    });
    edgeLock = run.catch(() => {});
    return run;
  };
  const t0 = Date.now();
  let done = 0;
  let note = ''; // สถานะพิเศษ เช่น รอคิว (ให้ลูกค้าเห็นว่ายังทำงานอยู่ ไม่ใช่ค้าง/error)
  // ความคืบหน้าตามจริง: ท่อนที่ถอดเสร็จแล้ว + เวลาที่ผ่านไป (ไม่ค้างเงียบๆ ที่เลขเดิม)
  const show = () => {
    const s = Math.floor((Date.now() - t0) / 1000);
    ui.set(25 + 73 * (done / n), `${note || 'กำลังฟังเสียงพูด'}${n > 1 ? ` (เสร็จ ${done}/${n} ท่อน)` : ''} · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
  };
  show();
  const ticker = setInterval(show, 1000);
  let stopped = null; // ท่อนไหนล้มถาวร = หยุดส่งท่อนที่เหลือ (ไม่เปลืองโควตา)
  // ส่งทีละท่อน · รอได้ 150 วินาทีต่อครั้ง · เน็ตหลุด/ร้านยุ่ง/คิวเต็ม: รอนานขึ้นเรื่อยๆ แล้วลองใหม่เอง (รวมราว 6 นาทีต่อท่อน)
  // ไม่มีท่อนไหนถูกข้าม: ถ้าลองครบแล้วยังไม่ได้ จะหยุดทั้งงานพร้อมบอกเหตุผล (ไม่ได้ซับที่ขาดเป็นช่วงๆ)
  const send = async (i) => {
    const waits = [3, 6, 12, 20, 30, 45, 60, 60, 60];
    const p = parts[i];
    const keep = p.keepA !== undefined ? `&a=${p.keepA.toFixed(3)}&b=${p.keepB.toFixed(3)}` : '';
    const words = asr ? await local(p) : null;
    for (let attempt = 0; ; attempt++) {
      if (stopped) throw stopped;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 150000);
      let r = null, j = {}, netErr = false;
      try {
        r = words
          ? await fetch(`/subtitles/${id}/words`, {
            method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify({ i, n, words }), signal: ctl.signal,
          })
          : await fetch(`/subtitles/${id}/audio?i=${i}&n=${n}&start=${p.start.toFixed(3)}${keep}`, {
            method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'audio/wav', 'x-csrf-token': csrf }, body: p.blob, signal: ctl.signal,
          });
        try { j = await r.json(); } catch (e) { j = {}; }
      } catch (e) { netErr = true; } finally { clearTimeout(timer); }
      if (r && r.ok) { note = ''; return; }
      const again = netErr || j.retry || r.status >= 500 || r.status === 429 || r.status === 408;
      if (!again || attempt >= waits.length) {
        throw new Error((r && j.error) || 'การเชื่อมต่อขาดระหว่างฟังเสียง ลองใหม่อีกครั้ง (แนะนำใช้ Wi-Fi)');
      }
      const ra = r && Number(r.headers.get('retry-after'));
      const sec = Math.min(90, Math.max(ra > 0 ? ra : 0, waits[attempt])) + Math.random() * 2;
      console.warn(`[ใส่ซับ] ท่อน ${i + 1}/${n} ยังไม่สำเร็จ (${netErr ? 'เน็ตสะดุด' : r.status}) รอ ${Math.round(sec)} วินาทีแล้วลองใหม่`);
      const until = Date.now() + sec * 1000;
      const why = netErr ? 'เน็ตสะดุด' : r.status === 429 ? 'ระบบถอดเสียงคิวเต็ม' : 'ระบบถอดเสียงตอบช้า';
      while (Date.now() < until) {
        if (stopped) throw stopped;
        note = `${why} รอคิว ${Math.ceil((until - Date.now()) / 1000)} วินาทีแล้วลองใหม่ให้เอง`;
        await new Promise((ok) => setTimeout(ok, 500));
      }
      note = '';
    }
  };
  try {
    // ส่งพร้อมกัน 2 ท่อน (เร็วขึ้น แต่ไม่ชนเพดานจำนวนครั้งต่อนาทีของ Groq)
    let next = 0;
    const worker = async () => {
      while (next < n && !stopped) {
        const i = next++;
        try { await send(i); } catch (e) { stopped = stopped || e; throw e; }
        done++; show();
      }
    };
    await Promise.all([worker(), worker()].slice(0, Math.min(2, n)));
  } finally {
    clearInterval(ticker);
  }
  ui.set(100, 'เรียบร้อย กำลังเปิดหน้าตรวจคำ…');
}

const subForm = document.querySelector('[data-sub-new][data-browser]');
if (subForm) {
  dropOldClips();
  const fileIn = $('[data-file]', subForm), startBtn = $('[data-start]', subForm), up = $('[data-up]', subForm), errEl = $('[data-up-err]', subForm);
  const drop = $('[data-drop]', subForm);
  if (drop) drop.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files[0]) subForm._picked = e.dataTransfer.files[0]; });
  fileIn.addEventListener('change', () => { subForm._picked = fileIn.files[0] || null; });
  const mapUi = { set: (p, s) => { $('[data-up-bar]', up).style.width = `${Math.round(p)}%`; $('[data-up-pct]', up).textContent = `${Math.round(p)}%`; if (s) $('[data-up-text]', up).textContent = s; } };
  const showErr = (t) => { errEl.textContent = t || ''; errEl.hidden = !t; };
  // ทำงานแทนปุ่มอัปโหลดเดิม (subtitles.js) ทั้งหมด
  startBtn.addEventListener('click', async (e) => {
    e.stopImmediatePropagation();
    const file = fileIn.files && fileIn.files[0] ? fileIn.files[0] : subForm._picked;
    const style = $('input[name="order"]:checked', subForm);
    if (!file) return showErr('กรุณาเลือกคลิปก่อน');
    if (!style) return showErr('กรุณาเลือกแบบตัวอักษรก่อน');
    const bad = unsupported() || (supportInfo().webcodecs ? '' : 'เบราว์เซอร์นี้อ่านคลิปไม่ได้ ลองเปิดด้วย Chrome / Edge / Safari รุ่นใหม่');
    if (bad) return showErr(bad);
    showErr(''); startBtn.disabled = true; startBtn.classList.add('loading'); up.hidden = false;
    const release = guardLeave(true);
    try {
      mapUi.set(1, 'กำลังอ่านคลิป');
      // ไฟล์ที่เบราว์เซอร์เปิดภาพไม่ได้ (HEVC จากมือถือ ฯลฯ) แปลงเป็น H.264 ก่อน ไม่งั้นได้ภาพดำ
      const pc = await playableClip(file, (p, s) => mapUi.set(p, s));
      const info = pc.info, clip = pc.file;
      if (pc.converted) mapUi.set(1, 'แปลงคลิปเสร็จแล้ว กำลังเริ่มฟังเสียง');
      const r = await postJson('/subtitles/new', csrfOf(subForm), { order: style.value, name: file.name, bytes: file.size, width: info.width, height: info.height, duration: info.duration, audio: info.audio });
      await keepClip(r.id, clip);
      await transcribeClip(r.id, clip, csrfOf(subForm), mapUi, { edge: subForm.getAttribute('data-asr') === 'edge' });
      release();
      location.href = r.url;
    } catch (err) {
      release();
      showErr(err.message || 'ไม่สำเร็จ ลองใหม่อีกครั้ง');
      startBtn.disabled = false; startBtn.classList.remove('loading'); up.hidden = true;
    }
  }, true);
}

// หน้า "กำลังฟังเสียง" ของงานโหมดเบราว์เซอร์: ฟังต่อจากคลิปที่เก็บไว้ในเครื่อง หรือให้เลือกคลิปเดิมอีกครั้ง
const resume = $('[data-sub-resume]');
if (resume) {
  const id = resume.getAttribute('data-id');
  const csrf = csrfOf(resume);
  const ui = progressUi(resume);
  const pick = $('[data-pick]', resume);
  const run = async (file) => {
    ui.error(''); pick.hidden = true;
    const release = guardLeave(true);
    try {
      await transcribeClip(id, file, csrf, ui, { edge: resume.getAttribute('data-asr') === 'edge' });
      release();
      location.reload();
    } catch (e) {
      release();
      ui.error(e.message);
      pick.hidden = false;
    }
  };
  $('input[type=file]', pick).addEventListener('change', async (e) => { const f = e.target.files[0]; if (f) { await keepClip(id, f); run(f); } });
  loadClip(id).then((f) => { if (f) run(f); else pick.hidden = false; });
}

// ---------- 3) หน้าแก้ซับ: เล่นคลิปจากเครื่อง + สร้างคลิปพร้อมซับในเบราว์เซอร์ ----------
const local = $('[data-local-clip]');
let clipFile = null;
if (local) {
  const id = local.getAttribute('data-local-clip');
  const video = $('[data-video]');
  const ask = $('[data-clip-ask]');
  const use = (f) => {
    clipFile = f;
    if (video) { video.src = URL.createObjectURL(f); video.load(); }
    if (ask) ask.hidden = true;
    // คลื่นเสียงของไทม์ไลน์ คำนวณจากคลิปในเครื่อง (ร้านไม่มีคลิป)
    if ($('[data-tl-wave]')) wavePeaks(f).then((peaks) => document.dispatchEvent(new CustomEvent('aw:peaks', { detail: peaks }))).catch(() => {});
  };
  if (ask) $('input[type=file]', ask).addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const note = $('[data-clip-note]', ask) || ask.appendChild(Object.assign(document.createElement('p'), { className: 'small muted' }));
    note.setAttribute('data-clip-note', '');
    try {
      const pc = await playableClip(f, (p, s) => { note.textContent = `${s || 'กำลังเตรียมคลิป'} ${p}%`; });
      note.textContent = '';
      await keepClip(id, pc.file); use(pc.file);
    } catch (err) { note.textContent = err.message || 'เปิดคลิปนี้ไม่ได้'; note.className = 'small error'; }
  });
  loadClip(id).then((f) => { if (f) use(f); else if (ask) ask.hidden = false; });
}

// ข้อผิดพลาดต้องเห็นชัด: ขึ้นทั้งในกล่องความคืบหน้าและใต้ปุ่มสร้างคลิป
function burnError(box, ui, msg) {
  ui.error(msg);
  const top = document.querySelector('.sub-go > [data-err]');
  if (top) { top.textContent = msg; top.hidden = false; }
  const retry = $('[data-burn-retry]', box);
  if (retry) retry.hidden = false;
  console.error('[ใส่ซับ] สร้างคลิปไม่สำเร็จ:', msg);
}
let lastUrl = null;
async function burnAndSave(spec, box, csrf, { report }) {
  const ui = progressUi(box);
  box.hidden = false; ui.reset(); ui.error('');
  const dl = $('[data-dl]', box), retry = $('[data-burn-retry]', box), top = document.querySelector('.sub-go > [data-err]');
  if (dl) dl.hidden = true;
  if (retry) retry.hidden = true;
  if (top) top.hidden = true;
  ui.set(1, 'กำลังเตรียมคลิปและฟอนต์…');
  if (!clipFile) clipFile = await loadClip(spec.id);
  if (!clipFile) { burnError(box, ui, 'ต้องเลือกคลิปต้นฉบับ (ไฟล์เดิม) ก่อน ร้านไม่ได้เก็บคลิปของคุณไว้ กดเลือกคลิปด้านบน แล้วกดสร้างอีกครั้ง'); const ask = $('[data-clip-ask]'); if (ask) { ask.hidden = false; ask.scrollIntoView({ behavior: 'smooth', block: 'center' }); } return false; }
  const bad = unsupported() || (supportInfo().webcodecs ? '' : 'เบราว์เซอร์นี้สร้างคลิปไม่ได้ ลองเปิดด้วย Chrome / Edge / Safari รุ่นใหม่');
  if (bad) { burnError(box, ui, bad); return false; }
  const release = guardLeave(true);
  const cancel = ui.cancelable();
  try {
    const r = await burnSubtitles(clipFile, spec, (p, s, i) => ui.set(p, s, i), { signal: cancel.signal });
    if (!r || !r.blob || !r.blob.size) throw new Error('ได้ไฟล์เปล่า ลองอีกครั้ง หรือลองเปิดด้วย Chrome รุ่นใหม่');
    // ปุ่มดาวน์โหลดค้างไว้เสมอ (บางเบราว์เซอร์ เช่น Safari บนมือถือ ไม่ยอมโหลดเองอัตโนมัติ)
    if (lastUrl) URL.revokeObjectURL(lastUrl);
    lastUrl = URL.createObjectURL(r.blob);
    if (dl) { dl.href = lastUrl; dl.download = spec.fileName || 'คลิปพร้อมซับ.mp4'; dl.hidden = false; }
    const v = $('[data-out-video]', box);
    if (v) { v.src = lastUrl; v.hidden = false; }
    ui.set(100, `คลิปพร้อมซับเสร็จแล้ว · ${fmtMB(r.blob.size)} · กำลังดาวน์โหลด ถ้าไฟล์ไม่ขึ้น กดปุ่ม "ดาวน์โหลดคลิป MP4"`);
    try { saveBlob(r.blob, spec.fileName); } catch (e) { /* ใช้ปุ่มแทน */ }
    if (dl) dl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    // แจ้งร้านว่าเสร็จ (ไม่สำเร็จก็ไม่เป็นไร ลูกค้าได้ไฟล์แล้ว)
    if (report) postJson(`/subtitles/${spec.id}/rendered`, csrf, { bytes: r.blob.size, ms: r.ms }).catch((e) => console.warn('[ใส่ซับ] แจ้งร้านไม่สำเร็จ', e));
    return true;
  } catch (e) {
    console.error(e);
    burnError(box, ui, e && e.name === 'AbortError' ? 'ยกเลิกแล้ว กดสร้างใหม่ได้เมื่อพร้อม' : (e && e.message) || 'สร้างคลิปไม่สำเร็จ ลองอีกครั้ง');
    return false;
  } finally {
    cancel.done();
    release();
  }
}

// ปุ่ม "สร้างคลิปพร้อมซับ" (subtitles.js บันทึกแล้วส่งสูตรมาให้ทาง event)
window.AWRenderReady = true; // subtitles.js เช็กก่อนกดสร้าง (ถ้าสคริปต์นี้โหลดไม่ขึ้น จะบอกลูกค้าแทนการเงียบ)
document.addEventListener('aw:render-subtitles', async (e) => {
  const box = $('[data-burn]');
  if (box) { box.hidden = false; box.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
  let ok = false;
  try { ok = await burnAndSave(e.detail.spec, box, e.detail.csrf, { report: true }); } catch (err) { burnError(box, progressUi(box), (err && err.message) || 'สร้างคลิปไม่สำเร็จ'); }
  e.detail.done(ok);
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('[data-burn-retry]')) return;
  const b = document.querySelector('[data-render]');
  if (b) b.click();
});

// หน้า "เสร็จแล้ว": ปุ่มดาวน์โหลด = สร้างคลิปอีกครั้งจากคลิปในเครื่อง
const again = $('[data-burn-again]');
if (again) {
  const csrf = csrfOf(again);
  const id = again.getAttribute('data-burn-again');
  const btn = $('[data-go]', again);
  const go = async () => {
    btn.disabled = true; btn.classList.add('loading');
    try {
      const spec = await getJson(`/subtitles/${id}/spec?download=1`);
      await burnAndSave(spec, again, csrf, { report: false });
    } catch (err) { progressUi(again).error(err.message); }
    btn.disabled = false; btn.classList.remove('loading');
  };
  btn.addEventListener('click', go);
  if (again.hasAttribute('data-auto')) go();
}
