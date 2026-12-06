'use strict';
/*
 * เทสต์ซับอัตโนมัติ
 *   แบ่งบรรทัดซับไทยจากผล Whisper จริง · ตรวจซับที่ลูกค้าแก้ · .srt
 *   ต้องมีแบบในคลัง → อัปคลิป (CSRF/ขนาด/ความยาว/ไม่มีเสียง) → ถอดเสียง → แก้คำ/เลือกแบบ → สร้างคลิป → โหลด MP4/.srt
 *   คนอื่นเข้าไม่ได้ · ลบเอง · ลบอัตโนมัติเมื่อครบเวลา · จำกัดต่อวัน/ทีละงาน
 *   เรนเดอร์จริง (Chrome + ffmpeg) ถ้าเครื่องมีเครื่องมือครบ
 * รัน: npm test
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

process.env.NODE_ENV = 'test';
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const subcues = require('../src/subcues');

const HOUR = 60 * 60 * 1000;
let clock = Date.now();
let server, base, ctx, cfg;
const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'whisper-th-sample.json'), 'utf8'));
const SUBDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-subs-'));

// ไฟล์ "คลิป" จำลอง: ข้อมูลคลิปอยู่ในไฟล์เป็น JSON (ตัวตรวจคลิปจำลองอ่านจากไฟล์) ไม่ต้องมี ffmpeg
const fakeClip = (o = {}) => Buffer.from(JSON.stringify({ ok: true, width: 1080, height: 1920, duration: 16.5, audio: true, hdr: false, ...o }));
let asrGate = null;
let asrFail = null;
let peakCalls = 0;
let lastAsrTimeout = 0;
const transcribed = [];
const rendered = [];
const transcriber = {
  check: async () => ({ ok: true, engine: 'เทสต์' }),
  transcribe: async (wav, { onProgress, outFile, timeoutMs }) => {
    transcribed.push(wav);
    lastAsrTimeout = timeoutMs;
    onProgress(50);
    if (asrFail) { const e = asrFail; asrFail = null; throw e; }
    if (asrGate) await asrGate.promise;
    fs.writeFileSync(outFile, '{}');
    return { engine: 'เทสต์', words: FIX.words };
  },
};
const subtitleRenderer = {
  probe: async (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { ok: false }; } },
  extractAudio: async (src, out) => { fs.writeFileSync(out, 'wav'); },
  peaks: async () => { peakCalls++; return { perSec: 50, data: [0, 128, 255] }; },
  render: async (o) => {
    rendered.push(o);
    o.onProgress(50, 'กำลังวาดซับ');
    fs.writeFileSync(o.outFile, `MP4|${o.motion}|${o.cues.length}`);
    return { bytes: fs.statSync(o.outFile).size, ms: 5 };
  },
};

before(async () => {
  cfg = loadConfig({
    NODE_ENV: 'test',
    DATABASE_FILE: ':memory:',
    DOWNLOAD_LINK_SECRET: crypto.randomBytes(32).toString('hex'),
    PAYMENT_WEBHOOK_SECRET: crypto.randomBytes(32).toString('hex'),
    ADMIN_EMAIL: 'admin@aksornwai.local',
    ADMIN_PASSWORD: 'test-admin-password-123',
    PAYMENT_PROVIDER: 'mock',
    MAIL_MODE: 'console',
    BASE_URL: 'http://shop.test',
    RATE_GLOBAL_PER_MIN: '0',
    RATE_SIGNUP_PER_HOUR: '1000',
    CUSTOM_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'shop-custom-')),
    USER_FONT_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'shop-fonts-')),
    SUBTITLE_DIR: SUBDIR,
    SUBTITLE_MAX_MB: '5',
    SUBTITLE_MAX_SECONDS: '60',
    SUBTITLE_DAILY_LIMIT: '4',
  });
  ctx = createApp(cfg, {
    now: () => clock, log: () => {}, transcriber, subtitleRenderer,
    renderTools: { ok: true, browser: { ok: true, how: 'เทสต์' }, ffmpeg: { ok: true, missing: [] } },
    renderer: async () => [],
  });
  ctx.mailer.send = async () => {};
  await new Promise((r) => { server = ctx.app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server && server.close());

function client() {
  const jar = {};
  const c = {
    async req(p, { method = 'GET', form, headers = {}, body } = {}) {
      const h = { ...headers };
      const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
      if (cookie) h.cookie = cookie;
      if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form); }
      const r = await fetch(base + p, { method, headers: h, body, redirect: 'manual' });
      for (const sc of r.headers.getSetCookie()) {
        const [kv] = sc.split(';');
        const i = kv.indexOf('=');
        jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
      }
      return r;
    },
    async csrf() { if (!jar.csrf) await c.req('/login'); return decodeURIComponent(jar.csrf); },
    async post(p, form = {}) { return c.req(p, { method: 'POST', form: { csrf: await c.csrf(), ...(p === '/signup' && form.password !== undefined && form.password2 === undefined ? { password2: form.password } : {}), ...form } }); },
    async json(p, obj) { return c.req(p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': await c.csrf() }, body: JSON.stringify(obj) }); },
    async upload(buf, { style, name = 'คลิปของฉัน.mp4', csrf = true } = {}) {
      return c.req('/subtitles/upload', {
        method: 'POST', body: buf,
        headers: { 'content-type': 'application/octet-stream', 'x-style': style || '', 'x-filename': encodeURIComponent(name), ...(csrf ? { 'x-csrf-token': await c.csrf() } : {}) },
      });
    },
  };
  return c;
}

async function newUser(email) {
  const c = client();
  const r = await c.post('/signup', { email, password: 'correct-horse-9', name: '', next: '/library' });
  assert.equal(r.status, 303);
  return c;
}
async function claim(c, slug = 'follow-now') {
  const r = await c.post('/checkout', { product: slug });
  assert.equal(r.status, 303);
  return ctx.db.prepare("SELECT id FROM orders WHERE product_slug = ? AND status = 'paid' ORDER BY created_at DESC").get(slug).id;
}
const jobOf = (id) => ctx.db.prepare('SELECT * FROM subtitle_jobs WHERE id = ?').get(id);
async function uploadOk(c, style, o) {
  const r = await c.upload(fakeClip(o), { style });
  const j = await r.json();
  assert.equal(r.status, 200, j.error);
  return j.url.split('/').pop();
}

// ---------- แบ่งบรรทัดซับ ----------
test('แบ่งบรรทัดซับไทยจากผล Whisper จริง (ชิ้นย่อยกว่าตัวอักษร): ข้อความครบ ไม่ทับกัน ไม่ยาวเกิน ตัดที่ช่วงหยุด', () => {
  const words = FIX.words;
  const full = words.map((w) => w.text).join('').replace(/\s+/g, '');
  for (const maxChars of [18, 24, 32]) {
    const cues = subcues.buildCues(words, { maxChars, duration: 16.5 });
    assert.equal(cues.map((c) => c.text).join('').replace(/\s+/g, ''), full, 'ข้อความต้องครบไม่หาย');
    cues.forEach((c, i) => {
      assert.ok(c.end > c.start);
      if (i) assert.ok(c.start >= cues[i - 1].end - 1e-9, 'ไม่ทับกัน');
      assert.ok(subcues.graphemes(c.text).length <= Math.round(maxChars * 1.35), `ยาวเกิน: ${c.text}`);
      assert.equal(c.w.map((x) => x[0]).join(''), c.text, 'คำในบรรทัดต่อกันได้ข้อความเดิม');
      const at = c.w.filter((x) => x[1] !== null).map((x) => x[1]);
      assert.deepEqual(at, [...at].sort((a, b) => a - b), 'เวลาคำเรียงตามลำดับ');
      assert.ok(!/^[ัิ-ฺ็-๎]/.test(c.text), `บรรทัดขึ้นต้นด้วยสระ/วรรณยุกต์: ${c.text}`);
    });
  }
  const cues = subcues.buildCues(words, { maxChars: 18, duration: 16.5 });
  assert.equal(cues[0].text, 'สวัสดีครับทุกคน');
  assert.equal(cues[0].start, 0);
  assert.equal(cues[1].text.startsWith('วันนี้'), true, 'ตัดบรรทัดตรงช่วงเงียบ');
  assert.ok(cues.length >= 6 && cues.length <= 10);
  assert.equal(subcues.maxCharsFor(1080, 1920), 18);
  assert.equal(subcues.maxCharsFor(1920, 1080), 32);
});

test('ตรวจซับที่ลูกค้าแก้: ตัดอักขระอันตราย ปฏิเสธอีโมจิ/ยาวเกิน/เวลาเพี้ยน รักษาจังหวะคำเดิมถ้าไม่ได้แก้คำ', () => {
  const prev = subcues.buildCues(FIX.words, { maxChars: 18, duration: 16.5 });
  const send = prev.map((c) => ({ id: c.id, start: c.start, end: c.end, text: c.text }));
  const ok = subcues.validateCues(send, { duration: 16.5, prev });
  assert.ok(ok.cues);
  assert.deepEqual(ok.cues[0].w, prev[0].w, 'ไม่ได้แก้คำ ใช้จังหวะคำจากการถอดเสียง');
  const edited = subcues.validateCues([{ ...send[0], text: 'สวัสดีค่ะ <b>ทุกคน</b>' }], { duration: 16.5, prev });
  assert.equal(edited.cues[0].text, 'สวัสดีค่ะ bทุกคน/b', 'ตัด < > ออก (ใส่ด้วย textContent อยู่แล้ว)');
  assert.notDeepEqual(edited.cues[0].w, prev[0].w);
  assert.equal(edited.cues[0].w.map((x) => x[0]).join(''), edited.cues[0].text);
  assert.match(subcues.validateCues([{ start: 0, end: 1, text: 'สวัสดี 😀' }], { duration: 5 }).error, /อีโมจิ/);
  assert.match(subcues.validateCues([{ start: 0, end: 1, text: 'ก'.repeat(61) }], { duration: 5 }).error, /ยาวเกิน/);
  assert.match(subcues.validateCues([{ start: 0, end: 0.1, text: 'สั้น' }], { duration: 5 }).error, /สั้นเกินไป/);
  assert.match(subcues.validateCues([{ start: 'x', end: 1, text: 'ก' }], { duration: 5 }).error, /เวลาไม่ถูกต้อง/);
  assert.match(subcues.validateCues([{ start: 9, end: 10, text: 'ก' }], { duration: 5 }).error, /หลังคลิปจบ/);
  assert.match(subcues.validateCues('nope', { duration: 5 }).error, /ไม่ถูกต้อง/);
  // ทับกันนิดหน่อย → ตัดท้ายบรรทัดก่อน · บรรทัดว่าง = ลบ · เรียงตามเวลา
  const fixed = subcues.validateCues([{ start: 2, end: 3, text: 'สอง' }, { start: 0, end: 2.5, text: 'หนึ่ง' }, { start: 4, end: 5, text: '  ' }], { duration: 5 });
  assert.deepEqual(fixed.cues.map((c) => [c.text, c.start, c.end]), [['หนึ่ง', 0, 2], ['สอง', 2, 3]]);
  // .srt
  const srt = subcues.toSrt(fixed.cues);
  assert.equal(srt, '1\r\n00:00:00,000 --> 00:00:02,000\r\nหนึ่ง\r\n\r\n2\r\n00:00:02,000 --> 00:00:03,000\r\nสอง\r\n');
  assert.equal(subcues.srtTime(3725.5), '01:02:05,500');
});

test('ท่าเคลื่อนไหวโหมดซับ: ช่วงค้างนิ่ง (วาดเฟรมเดียว) คำเด้งตามเวลาพูด และท่าเดิมของสินค้าไม่เปลี่ยน', () => {
  require('../public/motion.js');
  const TT = globalThis.TTMotion;
  const tm = TT.subtitleTiming('kinetic', 2, 30, [0, 0.5, 1.2]);
  assert.ok(tm.still && tm.wordAt.length === 3);
  assert.ok(tm.settle <= 0.8 && tm.fadeStart >= 1.7);
  assert.equal(TT.subtitleMoving('kinetic', 0.55, tm), true, 'คำที่สองกำลังเด้ง');
  assert.equal(TT.subtitleMoving('kinetic', 1.0, tm), false, 'ระหว่างคำ ภาพนิ่ง');
  assert.equal(TT.subtitleMoving('kinetic', 1.3, tm), true);
  const pop = TT.subtitleTiming('pop', 1, 30);
  assert.ok(pop.settle <= 0.4 && pop.fadeStart >= 0.75 && !pop.wordAt);
  assert.equal(TT.subtitleMoving('pop', 0.6, pop), false);
  const R = require('../render/subtitles');
  const plan = R.planFrames([{ start: 0.5, end: 2.5, text: 'ทดสอบ', w: [['ทดสอบ', 0]] }], { duration: 4, motion: 'pop' });
  assert.equal(plan.total, 120);
  assert.equal(plan.frames[0], null);
  assert.equal(plan.frames[119], null);
  assert.ok(plan.shots.length < 40, 'ช่วงค้างใช้ภาพเดียว');
  assert.equal(new Set(plan.frames.slice(40, 60)).size, 1);
  // ขนาด/ตำแหน่ง: คลิป 4K ย่อเหลือด้านยาว 1920 · แถบซับอยู่ในภาพ
  assert.deepEqual(R.outSize(2160, 3840), { w: 1080, h: 1920 });
  assert.deepEqual(R.outSize(1081, 721), { w: 1082, h: 722 });
  for (const pos of ['top', 'middle', 'bottom']) {
    const L = R.layoutFor(1080, 1920, { size: 'lg', position: pos });
    assert.ok(L.y >= 0 && L.y + L.band <= 1920);
  }
  // ท่าเดิมของสินค้า (เวลาเต็ม) ใช้ค่าเดิม
  const full = TT.timingFor('cinema', 3, 60);
  assert.equal(full.settle, 1.2);
  assert.equal(full.still, undefined);
});

// ---------- ขั้นตอนลูกค้า ----------
test('ต้องมีแบบในคลังก่อน: ยังไม่มี → หน้าแนะนำให้รับแบบฟรี อัปคลิปไม่ได้ · ไม่ล็อกอิน → ไปหน้าเข้าสู่ระบบ', async () => {
  const anon = client();
  const r0 = await anon.req('/subtitles');
  assert.equal(r0.status, 303);
  assert.match(r0.headers.get('location'), /^\/login/);
  const c = await newUser('nosub@example.com');
  const page = await (await c.req('/subtitles')).text();
  assert.match(page, /เลือกแบบซับก่อน 1 แบบ[\s\S]*ดูแบบฟรี/);
  const r = await c.upload(fakeClip(), { style: 'whatever' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /เลือกแบบตัวอักษร/);
  const inc = path.join(SUBDIR, '.incoming');
  assert.equal(fs.existsSync(inc) ? fs.readdirSync(inc).length : 0, 0);
});

test('อัปคลิป → ถอดเสียง → แก้คำ/เปลี่ยนแบบ → สร้างคลิป → โหลด MP4 และ .srt', async () => {
  const c = await newUser('subs@example.com');
  const free = await claim(c, 'follow-now');
  const lib = await (await c.req('/library')).text();
  assert.match(lib, /href="\/subtitles"/, 'คลังมีทางเข้าใส่ซับ');
  const home = await (await c.req('/subtitles')).text();
  assert.match(home, /data-sub-new/);
  assert.match(home, new RegExp(`value="${free}"`), 'เลือกแบบจากคลังได้');
  assert.match(home, /src="\/subtitles\.js\?v=/);

  asrGate = {}; asrGate.promise = new Promise((r) => { asrGate.open = r; });
  const id = await uploadOk(c, free);
  const job0 = jobOf(id);
  assert.equal(job0.src_name, 'คลิปของฉัน.mp4');
  assert.equal(job0.product_slug, 'follow-now');
  assert.ok(fs.existsSync(path.join(SUBDIR, id, 'source.mp4')));
  assert.equal(fs.statSync(path.join(SUBDIR, id)).mode & 0o077, 0, 'โฟลเดอร์คลิปลูกค้าอ่านได้เฉพาะร้าน');
  // ระหว่างถอดเสียง: หน้ารอ + สถานะ JSON · อัปคลิปที่สองไม่ได้ (ทีละงาน)
  await new Promise((r) => setTimeout(r, 30));
  const wait = await (await c.req(`/subtitles/${id}`)).text();
  assert.match(wait, /กำลังฟังเสียงพูด/);
  const st = await (await c.req(`/subtitles/${id}/status`)).json();
  assert.equal(st.status, 'transcribing');
  assert.ok(st.progress > 1);
  const second = await c.upload(fakeClip(), { style: free });
  assert.equal(second.status, 409);
  asrGate.open(); asrGate = null;
  await ctx.subtitles.idle();
  assert.equal(jobOf(id).status, 'review');
  assert.ok(!fs.existsSync(path.join(SUBDIR, id, 'audio.wav')), 'ลบไฟล์เสียงชั่วคราวแล้ว');

  // หน้าแก้ซับ: ข้อมูลซับฝังเป็น JSON (ไม่รันเป็นสคริปต์) + เครื่องเล่นคลิปต้นฉบับ
  const ed = await (await c.req(`/subtitles/${id}`)).text();
  assert.match(ed, /<script type="application\/json" id="sub-data">/);
  assert.match(ed, /สวัสดีครับทุกคน/);
  assert.match(ed, /src="\/subtitles\/[a-f0-9]+\/source"/);
  assert.doesNotMatch(ed.split('id="sub-data">')[1].split('</script>')[0], /</, 'JSON ไม่มี < ดิบ');
  // ไทม์ไลน์แบบแอปตัดต่อ: มีเลนซับ + คลื่นเสียง (คำนวณครั้งเดียวแล้วเก็บไว้กับงาน)
  assert.match(ed, /data-tl-track/);
  assert.match(ed, /data-tl-wave/);
  assert.match(ed, /data-tl-split/);
  // หน้าเรียบง่าย: แก้คำในบล็อก · ไม่มีรายการข้อความด้านขวา · ตัวเลือกฟอนต์ของเว็บ (ไม่ใช่ select) · ปรับขนาดได้
  assert.match(ed, /data-tl-edit/);
  assert.doesNotMatch(ed, /data-list|sub-cues/);
  assert.match(ed, /data-font-pick/);
  assert.doesNotMatch(ed, /<select[^>]*name="font"/);
  assert.match(ed, /type="radio" name="font" value="kanit"/);
  assert.match(ed, /type="range" id="sub-size" name="size" min="50" max="200"[^>]*value="100"/);
  assert.match(ed, /href="\/library\/fonts"/);
  assert.match(ed, /src="\/subplan\.js/);
  const pk = await c.req(`/subtitles/${id}/peaks`);
  assert.equal(pk.status, 200);
  assert.deepEqual((await pk.json()).data, [0, 128, 255]);
  await c.req(`/subtitles/${id}/peaks`);
  assert.equal(peakCalls, 1, 'ใช้ไฟล์ที่เก็บไว้ ไม่คำนวณซ้ำ');
  assert.ok(fs.existsSync(path.join(SUBDIR, id, 'peaks.json')));
  assert.equal((await client().req(`/subtitles/${id}/peaks`)).status, 303, 'คนอื่นดูไม่ได้');
  const src = await c.req(`/subtitles/${id}/source`, { headers: { range: 'bytes=0-9' } });
  assert.equal(src.status, 206, 'เลื่อนเวลาในคลิปได้ (Range)');
  assert.equal(src.headers.get('cache-control'), 'private, no-store');

  // แก้คำ + เปลี่ยนแบบเป็นแบบที่เป็นเจ้าของ
  const cues = JSON.parse(jobOf(id).cues_json);
  const send = cues.map((x) => ({ id: x.id, start: x.start, end: x.end, text: x.text }));
  send[1].text = 'วันนี้เราจะมาลองทำซับไตเติ้ล';
  const order2 = await claim(c, 'order-now');
  const style = { order: order2, font: 'kanit', fill: '#ffd400', stroke: '#111111', outline: 'thick', shadow: true, size: 'lg', position: 'middle' };
  const sv = await c.json(`/subtitles/${id}/save`, { cues: send, style });
  const svj = await sv.json();
  assert.equal(sv.status, 200, svj.error);
  assert.equal(svj.cues[1].text, 'วันนี้เราจะมาลองทำซับไตเติ้ล');
  assert.equal(svj.cues[1].id, cues[1].id);
  assert.equal(jobOf(id).product_slug, 'order-now');
  assert.equal(jobOf(id).size, '120', 'ค่าเก่า lg เก็บเป็น % ของขนาดกลาง');
  // ขนาดปรับละเอียดได้ 50–200% · ค่าแปลกๆ กลับเป็น 100
  for (const [v, want] of [['145', '145'], [80, '80'], ['999', '100'], ['abc', '100']]) {
    assert.equal((await c.json(`/subtitles/${id}/save`, { style: { ...style, size: v } })).status, 200);
    assert.equal(jobOf(id).size, want, String(v));
  }
  // ตำแหน่ง: บน/กลาง/ล่าง หรือ % ที่ลากซับไปวางเอง (5–95) · ค่าแปลกๆ กลับเป็นล่าง
  for (const [v, want] of [['32.5', '32.5'], ['5', '5'], ['top', 'top'], ['99', 'bottom'], ['3', 'bottom'], ['abc', 'bottom'], ['1e1', 'bottom']]) {
    assert.equal((await c.json(`/subtitles/${id}/save`, { style: { ...style, position: v } })).status, 200);
    assert.equal(jobOf(id).position, want, String(v));
  }
  {
    const R = require('../public/subplan');
    const L = R.layoutFor(1080, 1920, { size: '100', position: '25' });
    assert.equal(L.y + L.band / 2, 1920 * 0.25, 'ซับวางกึ่งกลางที่ 25% ของความสูง ตรงกับตัวอย่างที่ลาก');
    const top = R.layoutFor(1080, 1920, { size: '100', position: '5' });
    assert.equal(top.y, 0, 'ลากชิดขอบ ไม่ล้นออกนอกคลิป');
  }
  // แบบที่ไม่ได้เป็นเจ้าของ / ไม่มี CSRF / ข้อความผิด
  const notMine = await c.json(`/subtitles/${id}/save`, { style: { ...style, order: 'someone-else' } });
  assert.equal(notMine.status, 400);
  const noCsrf = await c.req(`/subtitles/${id}/save`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cues: send }) });
  assert.equal(noCsrf.status, 403);
  const bad = await c.json(`/subtitles/${id}/save`, { cues: [{ start: 0, end: 1, text: '🔥🔥' }] });
  assert.equal(bad.status, 400);
  assert.equal(JSON.parse(jobOf(id).cues_json)[1].text, 'วันนี้เราจะมาลองทำซับไตเติ้ล', 'ข้อมูลผิดไม่ทับของเดิม');

  // .srt ใช้ได้ตั้งแต่ตอนแก้คำ
  const srt = await c.req(`/subtitles/${id}/srt`);
  assert.equal(srt.status, 200);
  assert.match(srt.headers.get('content-disposition'), /attachment/);
  const srtText = await srt.text();
  assert.match(srtText, /^﻿?1\r\n00:00:00,000 --> /);
  assert.match(srtText, /วันนี้เราจะมาลองทำซับไตเติ้ล/);

  // สร้างคลิป
  const go = await c.json(`/subtitles/${id}/save?render=1`, { cues: send, style });
  assert.equal(go.status, 200);
  await ctx.subtitles.idle();
  const done = jobOf(id);
  assert.equal(done.status, 'done');
  const last = rendered[rendered.length - 1];
  assert.equal(last.motion, 'pop', 'ใช้ท่าของแบบที่เลือก');
  assert.equal(last.fill, '#ffd400');
  assert.equal(last.position, 'middle');
  assert.equal(last.cues[1].text, 'วันนี้เราจะมาลองทำซับไตเติ้ล');
  const page = await (await c.req(`/subtitles/${id}`)).text();
  assert.match(page, /คลิปพร้อมซับเสร็จแล้ว/);
  const dl = await c.req(`/subtitles/${id}/download`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /attachment; filename="subtitled\.mp4"/);
  assert.equal(await dl.text(), `MP4|pop|${send.length}`);
  // กำลังสร้าง/เสร็จแล้ว แก้ผ่าน API ไม่ได้ ต้องกด "แก้แล้วสร้างใหม่"
  assert.equal((await c.json(`/subtitles/${id}/save`, { cues: send })).status, 409);
  const reopen = await c.post(`/subtitles/${id}/edit`);
  assert.equal(reopen.status, 303);
  assert.equal(jobOf(id).status, 'review');
  assert.equal((await c.json(`/subtitles/${id}/save`, { cues: send })).status, 200);
  // รายการคลิปของฉัน
  assert.match(await (await c.req('/subtitles')).text(), /คลิปของฉัน\.mp4/);

  // คนอื่นเข้าไม่ได้ทุกทาง
  const other = await newUser('other-subs@example.com');
  for (const p of [`/subtitles/${id}`, `/subtitles/${id}/source`, `/subtitles/${id}/srt`, `/subtitles/${id}/download`]) {
    assert.equal((await other.req(p)).status, 404, p);
  }
  assert.equal((await other.req(`/subtitles/${id}/status`)).status, 404);
  assert.equal((await other.json(`/subtitles/${id}/save`, { cues: [] })).status, 404);
  assert.equal((await other.post(`/subtitles/${id}/delete`)).status, 404);
  assert.equal(jobOf(id).status, 'review');

  // ลบเอง: ไฟล์และข้อความซับหายทันที
  const del = await c.post(`/subtitles/${id}/delete`);
  assert.equal(del.status, 303);
  assert.ok(!fs.existsSync(path.join(SUBDIR, id)));
  assert.equal(jobOf(id).cues_json, null);
  assert.equal((await c.req(`/subtitles/${id}`)).status, 404);
});

test('ตรวจคลิปตอนอัป: ไม่ใช่วิดีโอ / ไม่มีเสียง / ยาวเกิน / ใหญ่เกิน / ไม่มี CSRF ถูกปฏิเสธ พร้อมข้อความไทย', async () => {
  const c = await newUser('check@example.com');
  const free = await claim(c);
  const cases = [
    [Buffer.from('not a video'), /เปิดไฟล์นี้ไม่ได้/],
    [fakeClip({ audio: false }), /ไม่มีเสียง/],
    [fakeClip({ duration: 75 }), /ยาว 1 นาที 15 วินาที เกินที่รับได้ \(1 นาที\)/],
    [fakeClip({ width: 160, height: 120 }), /ความละเอียดต่ำ/],
  ];
  for (const [buf, re] of cases) {
    const r = await c.upload(buf, { style: free });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, re);
  }
  const big = await c.upload(Buffer.alloc(6 * 1024 * 1024), { style: free });
  assert.equal(big.status, 413);
  assert.match((await big.json()).error, /ใหญ่เกิน 5 MB/);
  const noCsrf = await c.upload(fakeClip(), { style: free, csrf: false });
  assert.equal(noCsrf.status, 403);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM subtitle_jobs WHERE user_id = (SELECT id FROM users WHERE email = 'check@example.com')").get().n, 0);
  assert.equal(fs.readdirSync(path.join(SUBDIR, '.incoming')).length, 0, 'ไม่มีไฟล์ค้าง');
});

test('จำกัดต่อวัน และลบอัตโนมัติเมื่อครบเวลาเก็บ (คลิป ข้อความซับ ไฟล์ที่ได้)', async () => {
  const c = await newUser('limit@example.com');
  const free = await claim(c);
  const ids = [];
  for (let i = 0; i < 4; i++) { ids.push(await uploadOk(c, free)); await ctx.subtitles.idle(); }
  const r = await c.upload(fakeClip(), { style: free });
  assert.equal(r.status, 429);
  assert.match((await r.json()).error, /วันนี้อัปครบ 4 คลิป/);
  assert.match(await (await c.req('/subtitles')).text(), /วันนี้อัปครบ 4 คลิปแล้ว/);
  // ผ่านไป 25 ชั่วโมง: ลบทั้งหมด และอัปได้อีก
  clock += 25 * HOUR;
  ctx.subtitles.sweep();
  for (const id of ids) {
    assert.equal(jobOf(id).status, 'expired');
    assert.equal(jobOf(id).cues_json, null);
    assert.equal(jobOf(id).src_name, '');
    assert.ok(!fs.existsSync(path.join(SUBDIR, id)));
    assert.equal((await c.req(`/subtitles/${id}`)).status, 404);
  }
  assert.doesNotMatch(await (await c.req('/subtitles')).text(), /คลิปของฉัน\.mp4/);
  await uploadOk(c, free);
  await ctx.subtitles.idle();
  // แถวสรุปที่หมดอายุเกิน 30 วันถูกลบจากฐานข้อมูล
  clock += 31 * 24 * HOUR;
  ctx.subtitles.sweep();
  assert.equal(jobOf(ids[0]), undefined);
});

test('ถอดเสียงนานเกินกำหนด → แจ้งลูกค้าเป็นภาษาไทย กดลองใหม่ได้ · หลอดบอกเวลาที่ผ่านไป', async () => {
  const c = await newUser('slow@example.com');
  const free = await claim(c);
  asrGate = {}; asrGate.promise = new Promise((r) => { asrGate.open = r; });
  const id = await uploadOk(c, free);
  await new Promise((r) => setTimeout(r, 30));
  clock += 65 * 1000;
  const st = await (await c.req(`/subtitles/${id}/status`)).json();
  assert.equal(st.status, 'transcribing');
  assert.equal(st.elapsed, 65 * 1000, 'บอกเวลาที่ผ่านไปตั้งแต่เริ่มฟัง');
  assert.match(await (await c.req(`/subtitles/${id}`)).text(), /data-job-time/);
  asrGate.open(); asrGate = null;
  await ctx.subtitles.idle();
  assert.ok(lastAsrTimeout >= 5 * 60e3 && lastAsrTimeout <= cfg.subtitles.asrTimeoutMin * 60e3, `จำกัดเวลาตามความยาวคลิป (${lastAsrTimeout})`);

  // รอบที่สอง: ตัวถอดเสียงถูกตัดเพราะเกินเวลา
  asrFail = Object.assign(new Error('python จบด้วย SIGKILL'), {});
  const id2 = await uploadOk(c, free);
  await ctx.subtitles.idle();
  assert.equal(jobOf(id2).status, 'failed');
  const page = await (await c.req(`/subtitles/${id2}`)).text();
  assert.match(page, /ถอดเสียงนานเกินกำหนด/);
  assert.match(page, new RegExp(`action="/subtitles/${id2}/retry"`));
  assert.doesNotMatch(page, /data-sub-editor/, 'ไม่เปิดหน้าแก้ซับเปล่าๆ');
  const csrf = await c.csrf();
  const rr = await c.req(`/subtitles/${id2}/retry`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${encodeURIComponent(csrf)}`, redirect: 'manual' });
  assert.equal(rr.status, 303);
  await ctx.subtitles.idle();
  assert.equal(jobOf(id2).status, 'review', 'ลองใหม่แล้วถอดเสียงสำเร็จ');
});

test('งานค้างตอนปิดร้านกลับเข้าคิว และระบบถอดเสียงไม่พร้อม → ปิดปุ่มอัป พร้อมข้อความบอกลูกค้า', async () => {
  const { createSubtitles } = require('../src/subtitles');
  const t = Date.now();
  ctx.db.prepare(`INSERT INTO subtitle_jobs (id, user_id, order_id, product_slug, font, fill, stroke, outline, status, created_at, queued_at, updated_at, expires_at, width, height, duration)
    VALUES ('stuck1', (SELECT id FROM users LIMIT 1), 'x', 'follow-now', 'kanit', '#ffffff', '#111111', 'medium', 'rendering', ?, ?, ?, ?, 1080, 1920, 5)`).run(t, t, t, clock + HOUR);
  createSubtitles({ db: ctx.db, cfg, log: () => {}, now: () => clock, transcriber, renderer: subtitleRenderer, toolsOk: () => false, resolveFont: () => ({}) });
  assert.equal(jobOf('stuck1').status, 'queued_render');
  ctx.db.prepare("DELETE FROM subtitle_jobs WHERE id = 'stuck1'").run();

  const off = createApp(cfg, {
    now: () => clock, log: () => {}, subtitleRenderer, transcriber: { check: async () => ({ ok: false }), transcribe: async () => ({}) },
    renderTools: { ok: false, browser: { ok: false }, ffmpeg: { ok: false, missing: ['ffmpeg'] } }, renderer: async () => [],
  });
  const srv = await new Promise((r) => { const s = off.app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const b = `http://127.0.0.1:${srv.address().port}`;
    const oldBase = base; base = b;
    const c = await newUser('off@example.com');
    await claim(c);
    const page = await (await c.req('/subtitles')).text();
    assert.match(page, /ยังไม่เปิดให้ใช้ชั่วคราว/);
    assert.match(page, /data-off/);
    const r = await c.upload(fakeClip(), { style: 'x' });
    assert.equal(r.status, 503);
    base = oldBase;
  } finally { srv.close(); }
});

test('หน้าซับ: ไม่มีป๊อปอัปเบราว์เซอร์ ลบใช้กล่องยืนยันของร้าน และสไตล์รองรับลดการเคลื่อนไหว', async () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'subtitles.js'), 'utf8');
  assert.ok(!/(^|[^.\w])(window\.)?(confirm|alert|prompt)\s*\(/m.test(js));
  assert.ok(!/beforeunload/.test(js), 'ไม่ใช้กล่องเตือนออกจากหน้าของเบราว์เซอร์');
  assert.match(js, /prefers-reduced-motion/);
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  assert.match(css, /\.calm \.sub-wave i \{ animation: none/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'src', 'views-subtitles.js'), 'utf8'), /data-confirm-ok="ลบเลย" data-confirm-danger/);
  const gi = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8');
  assert.match(gi, /^storage\/subtitles\/$/m, 'คลิปลูกค้าไม่เข้า git');
  assert.match(gi, /^\.venv-stt\/$/m);
});

// ---------- เรนเดอร์จริง (ข้ามถ้าเครื่องไม่มี ffmpeg/Chrome) ----------
test('เรนเดอร์จริง: เบิร์นซับท่าคำเด้งลงคลิป ได้ขนาด/ความยาว/เสียงเดิม', async (t) => {
  const tools = require('../render/tools');
  const R = require('../render/subtitles');
  if (!tools.checkRenderTools().ok) return t.skip('ไม่มี ffmpeg หรือ Chrome');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subs-real-'));
  try {
    const src = path.join(dir, 'in.mp4');
    require('child_process').execFileSync(tools.ffmpegPath(), ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x334455:s=720x1280:r=30:d=3',
      '-f', 'lavfi', '-i', 'sine=f=300:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]);
    const info = await R.probe(src);
    assert.deepEqual([info.width, info.height, info.audio], [720, 1280, true]);
    const cues = subcues.buildCues(FIX.words.filter((w) => w.end < 2.9), { maxChars: 18, duration: info.duration });
    const steps = [];
    const r = await R.renderSubtitled({
      src, outFile: path.join(dir, 'out.mp4'), cues, motion: 'kinetic', fill: '#ffffff', stroke: '#111111', strokeRatio: 0.05, shadow: true,
      font: { file: path.join(__dirname, '..', 'fonts', 'Kanit-Bold.ttf'), weight: 700 }, info, onProgress: (p) => steps.push(p),
    });
    const pk = await R.peaks(src);
    assert.equal(pk.perSec, 50);
    assert.ok(Math.abs(pk.data.length - 150) <= 2, `คลื่นเสียง 50 จุด/วินาที (${pk.data.length})`);
    assert.ok(pk.data.every((v) => v >= 0 && v <= 255) && Math.max(...pk.data) > 200);
    const out = await R.probe(path.join(dir, 'out.mp4'));
    assert.deepEqual([out.width, out.height, out.audio], [720, 1280, true]);
    assert.ok(Math.abs(out.duration - info.duration) < 0.15);
    assert.ok(r.shots > 10 && r.shots < 90, `วาดเฉพาะเฟรมที่ขยับ (${r.shots})`);
    assert.ok(steps.length > 3 && steps[steps.length - 1] >= 99);
    // เฟรมกลางบรรทัดแรกมีตัวอักษรสีขาว ตรงแถบซับด้านล่าง
    const L = R.layoutFor(720, 1280);
    const raw = require('child_process').execFileSync(tools.ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-ss', '1.6', '-i', path.join(dir, 'out.mp4'), '-frames:v', '1',
      '-vf', `crop=720:${L.band}:0:${L.y},format=gray`, '-f', 'rawvideo', '-']);
    const bright = raw.filter((x) => x > 200).length;
    assert.ok(bright > 500, `มีตัวอักษรในแถบซับ (${bright} จุด)`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('transcribe.py: บรรทัด PROGRESS ส่งออกได้ระหว่างที่ tqdm ถูกดักไว้ (หลอดต้องขยับ)', (t) => {
  const { spawnSync } = require('child_process');
  const code = [
    'import sys, importlib.util',
    `spec = importlib.util.spec_from_file_location("t", ${JSON.stringify(path.join(__dirname, '..', 'scripts', 'transcribe.py'))})`,
    'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
    'real = sys.stderr; sys.stderr = m.TqdmToProgress(real)',
    'sys.stderr.write("Fetching 4 files: 100%|####| 4/4 [00:00<00:00]\\r")',
    'sys.stderr.write(" 40%|####| 1200/3000 [00:10<00:20, 120.00frames/s]\\r"); m.progress(50)',
    'sys.stderr = real',
  ].join('\n');
  const r = spawnSync('python3', ['-I', '-c', code], { encoding: 'utf8' });
  if (r.error) return t.skip('ไม่มี python3');
  assert.doesNotMatch(r.stderr, /PROGRESS 100/, 'แถบโหลดโมเดลไม่นับ');
  assert.match(r.stderr, /PROGRESS 43\n/);
  assert.match(r.stderr, /PROGRESS 50\n/);
});

test('ขนาดผลลัพธ์: เบราว์เซอร์คงความละเอียดเดิมถึง 4K · เครื่องร้านย่อเหลือ 1920', () => {
  const P = require('../public/subplan');
  assert.deepEqual(P.outSize(2160, 3840, P.MAX_SIDE_BROWSER), { w: 2160, h: 3840 });
  assert.deepEqual(P.outSize(2160, 3840), { w: 1080, h: 1920 });
  assert.deepEqual(P.outSize(1080, 1920, P.MAX_SIDE_BROWSER), { w: 1080, h: 1920 });
});

test('ซับไม่มีคำเติม (เอ่อ อ่า อืม เออ) แต่คำจริงที่หน้าตาคล้ายยังอยู่', () => {
  const words = (s) => { let t = 0; return s.split('|').map((x) => { const w = { text: x, start: t, end: t + 0.4 }; t += 0.45; return w; }); };
  const text = (s) => subcues.buildCues(words(s), { maxChars: 60 }).map((c) => c.text).join(' / ');
  assert.equal(text('เอ่อ| วันนี้|เราจะมา|อ่า|รีวิว'), 'วันนี้เราจะมารีวิว');
  assert.equal(text('อืมมม|ก็ดีนะ| เออ| ใช่'), 'ก็ดีนะ ใช่');
  assert.equal(text('เอ่ออออ'), '');
  assert.equal(text('อ่าน|หนังสือ|ที่อ่าว|ไทย| อ้างว่า| อ๋อ| เอ่อล้น'), 'อ่านหนังสือที่อ่าวไทย อ้างว่า อ๋อ เอ่อล้น');
  // เวลาของคำที่เหลือยังตรง: "วันนี้" เริ่มที่ชิ้นที่ 2
  const c = subcues.buildCues(words('เอ่อ| วันนี้'), { maxChars: 60 });
  assert.equal(c[0].start, 0.45);
});

test('Groq: ส่งประโยคนำทางภาษาไทยทุกท่อน (ช่วยให้สะกดถูก ไม่มีคำเติม)', async () => {
  const { groqTranscribe, BASE_PROMPT, wavHeader } = require('../src/transcribe');
  const prompts = [];
  const fetchImpl = async (url, { body }) => { prompts.push(body.get('prompt')); return new Response(JSON.stringify({ text: 'สวัสดี', words: [{ word: 'สวัสดี', start: 0, end: 1 }], segments: [{ start: 0, end: 1, text: 'สวัสดี' }] }), { status: 200 }); };
  const cfg = { groq: { apiKey: 'k', model: 'whisper-large-v3', apiBase: 'https://groq.test' } };
  const wav = Buffer.concat([wavHeader(3200, { rate: 16000, channels: 1, bits: 16 }), Buffer.alloc(3200)]);
  await groqTranscribe(cfg, wav, { fetchImpl });
  await groqTranscribe(cfg, wav, { fetchImpl, prompt: 'ท่อนก่อนหน้า' });
  assert.equal(prompts[0], BASE_PROMPT);
  assert.ok(prompts[1].startsWith(BASE_PROMPT) && prompts[1].endsWith('ท่อนก่อนหน้า'));
  assert.doesNotMatch(BASE_PROMPT, /เอ่อ|อ่า |ติดตาม|ซับสไครบ์/);
});

// ---------- หลายแบบ (แอนิเมชัน) ในคลิปเดียว ----------
test('หลายแบบในคลิปเดียว: ตรวจแบบรายบรรทัด (ต้องอยู่ในคลัง · ไม่เกิน 8 แบบ) และเก็บแบบไว้กับบรรทัด', () => {
  const styles = new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']);
  const row = (i, p) => ({ start: i, end: i + 0.8, text: `บรรทัด ${i}`, ...(p === undefined ? {} : { p }) });
  const ok = subcues.validateCues([row(0), row(1, 'b'), row(2, ''), row(3, null)], { duration: 10, styles, main: 'a' });
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.cues.map((c) => c.p || null), [null, 'b', null, null], 'ไม่เลือก / ค่าว่าง = ใช้แบบหลัก');
  assert.ok(!('p' in ok.cues[0]), 'บรรทัดแบบหลักไม่มีช่อง p (ข้อมูลเดิมไม่เปลี่ยน)');
  assert.match(subcues.validateCues([row(0, 'zzz')], { duration: 10, styles, main: 'a' }).error, /บรรทัดที่ 1: แบบที่เลือกไม่มีในคลัง/);
  assert.match(subcues.validateCues([row(0, 'b')], { duration: 10 }).error, /ไม่มีในคลัง/, 'ไม่ส่งรายการแบบมา = ไม่รับแบบรายบรรทัด');
  // แบบหลัก + อีก 7 = 8 ได้ · 9 ไม่ได้
  const eight = ['b', 'c', 'd', 'e', 'f', 'g', 'h'].map((p, i) => row(i + 1, p)).concat([row(0)]);
  assert.equal(subcues.validateCues(eight, { duration: 20, styles, main: 'a' }).error, undefined);
  assert.match(subcues.validateCues(eight.concat([row(9, 'i')]), { duration: 20, styles, main: 'a' }).error, /ไม่เกิน 8 แบบ/);
  // บรรทัดที่ระบุแบบหลักตรงๆ นับเป็นแบบเดียวกัน
  assert.equal(subcues.validateCues(eight.concat([row(9, 'a')]), { duration: 20, styles, main: 'a' }).error, undefined);
});

test('หลายแบบในคลิปเดียว: แต่ละบรรทัดได้ท่า/ตำแหน่งของตัวเอง · แบบเดียวทั้งคลิปทำงานเหมือนเดิม', () => {
  const { renderCues, looksOf } = require('../src/subtitles');
  const motions = { main: 'pop', st: 'stamp', zm: 'zoom' };
  const motionOf = (s) => motions[s] || null;
  const job = { product_slug: 'main', position: 'bottom', looks_json: JSON.stringify({ st: '20' }) };
  const cues = [
    { id: 'a', start: 0, end: 1, text: 'หนึ่ง', w: [] },
    { id: 'b', start: 1, end: 2, text: 'สอง', w: [], p: 'st' },
    { id: 'c', start: 2, end: 3, text: 'สาม', w: [], p: 'zm' },
    { id: 'd', start: 3, end: 4, text: 'สี่', w: [], p: 'main' },
    { id: 'e', start: 4, end: 5, text: 'ห้า', w: [], p: 'gone' },
  ];
  const out = renderCues(job, cues, motionOf);
  assert.deepEqual(out.map((c) => [c.m, c.pos]), [['pop', 'bottom'], ['stamp', '20'], ['zoom', 'bottom'], ['pop', 'bottom'], ['pop', 'bottom']],
    'แบบที่ไม่เคยลาก = ตำแหน่งหลัก · แบบที่ไม่มีแล้ว = แบบหลัก');
  assert.deepEqual(looksOf({ looks_json: 'not json' }), {});
  // วางแผนเฟรม: ท่าของแต่ละบรรทัดติดไปกับภาพ (ทั้งเครื่องร้านและเบราว์เซอร์ใช้ตัวเดียวกัน)
  require('../public/motion.js');
  const P = require('../public/subplan');
  const plan = P.planFrames(out, { duration: 5, motion: 'pop', TT: globalThis.TTMotion });
  const byCue = {};
  for (const s of plan.shots) byCue[s.cue] = s.motion;
  assert.deepEqual(byCue, { 0: 'pop', 1: 'stamp', 2: 'zoom', 3: 'pop', 4: 'pop' });
  const plain = P.planFrames(cues.map(({ p, ...c }) => c), { duration: 5, motion: 'kinetic', TT: globalThis.TTMotion });
  assert.ok(plain.shots.every((s) => s.motion === 'kinetic'), 'ไม่มีแบบรายบรรทัด = ท่าเดียวทั้งคลิปเหมือนเดิม');
  // ตำแหน่งต่อบรรทัด: แถบสูงเท่ากัน ย้ายแค่ y
  const a = P.cueLayout(1080, 1920, out[0], { size: '100', position: 'bottom' });
  const b = P.cueLayout(1080, 1920, out[1], { size: '100', position: 'bottom' });
  assert.equal(a.band, b.band);
  assert.equal(b.y + b.band / 2, 1920 * 0.2);
  assert.deepEqual(P.cueLayout(1080, 1920, { pos: undefined }, { size: '100', position: 'bottom' }), P.layoutFor(1080, 1920, { size: '100', position: 'bottom' }));
});

test('หน้าตาเฉพาะบรรทัด: ตรวจค่า (สี/ขอบ/เงา/ขนาด/ตำแหน่ง/ฟอนต์) · ค่าผิดถูกตัดทิ้ง · ฟอนต์ต้องเป็นของลูกค้า · ไม่เกิน 4 ฟอนต์', () => {
  const fonts = new Set(['kanit', 'prompt', 'mitr', 'sarabun', 'itim']);
  const row = (i, s) => ({ start: i, end: i + 0.8, text: `บรรทัด ${i}`, s });
  const ok = subcues.validateCues([
    row(0, { fill: '#FFD400', stroke: 'red', outline: 'thick', shadow: true, size: '150', pos: '30', font: 'prompt', evil: '<x>' }),
    row(1, { size: 999, pos: 'x', outline: 'huge' }),
    row(2),
  ], { duration: 10, fonts, mainFont: 'kanit' });
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.cues[0].s, { font: 'prompt', fill: '#ffd400', outline: 'thick', shadow: 1, size: '150', pos: '30' });
  assert.ok(!('s' in ok.cues[1]) && !('s' in ok.cues[2]), 'ค่าผิดทั้งหมด / ไม่ได้ปรับ = ไม่มีช่อง s');
  assert.match(subcues.validateCues([row(0, { font: 'u-someone-else' })], { duration: 10, fonts }).error, /บรรทัดที่ 1: ฟอนต์/);
  const many = ['prompt', 'mitr', 'sarabun', 'itim'].map((f, i) => row(i + 1, { font: f })).concat([row(0)]);
  assert.match(subcues.validateCues(many, { duration: 10, fonts, mainFont: 'kanit' }).error, /ไม่เกิน 4 ฟอนต์/, 'ฟอนต์หลัก + อีก 4 = 5');
  assert.equal(subcues.validateCues(many.slice(1), { duration: 10, fonts, mainFont: 'kanit' }).error, undefined);
  // สร้างคลิป: ค่าเฉพาะบรรทัดทับค่าหลักทีละค่า
  const { renderCues } = require('../src/subtitles');
  const job = { product_slug: 'main', position: 'bottom', font: 'kanit', fill: '#ffffff', stroke: '#111111', outline: 'medium', shadow: 0, size: '100' };
  const out = renderCues(job, [{ id: 'a', start: 0, end: 1, text: 'ก', w: [] }, { id: 'b', start: 1, end: 2, text: 'ข', w: [], s: ok.cues[0].s }], () => 'pop');
  assert.deepEqual([out[0].font, out[0].fill, out[0].sr, out[0].shadow, out[0].size, out[0].pos], ['kanit', '#ffffff', 0.05, false, '100', 'bottom']);
  assert.deepEqual([out[1].font, out[1].fill, out[1].stroke, out[1].sr, out[1].shadow, out[1].size, out[1].pos], ['prompt', '#ffd400', '#111111', 0.08, true, '150', '30']);
  // แถบสูงเท่าบรรทัดที่ใหญ่สุด · ตัวอักษรขนาดของตัวเอง
  const P = require('../public/subplan');
  const B = P.maxBand(1080, 1920, out, { size: '100' });
  assert.equal(B, P.layoutFor(1080, 1920, { size: '150' }).band);
  const la = P.cueLayout(1080, 1920, out[0], { size: '100', position: 'bottom', band: B });
  const lb = P.cueLayout(1080, 1920, out[1], { size: '100', position: 'bottom', band: B });
  assert.equal(la.band, lb.band);
  assert.ok(lb.fontPx > la.fontPx * 1.4);
  assert.equal(lb.y + lb.band / 2, 1920 * 0.3);
});

test('เรนเดอร์จริง: บรรทัดเดียวกันคนละฟอนต์ คนละขนาด คนละสี อยู่ถูกที่', async (t) => {
  const tools = require('../render/tools');
  const R = require('../render/subtitles');
  if (!tools.checkRenderTools().ok) return t.skip('ไม่มี ffmpeg หรือ Chrome');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subs-style-'));
  try {
    const src = path.join(dir, 'in.mp4');
    require('child_process').execFileSync(tools.ffmpegPath(), ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x334455:s=720x1280:r=30:d=4',
      '-f', 'lavfi', '-i', 'sine=f=300:d=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]);
    const info = await R.probe(src);
    const fontDir = path.join(__dirname, '..', 'fonts');
    const cues = [
      { id: 'a', start: 0.1, end: 1.9, text: 'ขาวล่าง', w: null, m: 'pop', pos: 'bottom' },
      { id: 'b', start: 2.0, end: 3.9, text: 'แดงใหญ่บน', w: null, m: 'pop', pos: '25', fill: '#ff0000', size: '160', font: 'other', sr: 0, shadow: false },
    ];
    await R.renderSubtitled({
      src, outFile: path.join(dir, 'out.mp4'), cues, motion: 'pop', fill: '#ffffff', stroke: '#111111', strokeRatio: 0.05, shadow: false,
      font: { file: path.join(fontDir, 'Kanit-Bold.ttf'), weight: 700 }, fonts: { other: { file: path.join(fontDir, 'Kanit-Regular.ttf'), weight: 400 } }, info, size: '100', position: 'bottom',
    });
    const P = require('../public/subplan');
    const B = P.maxBand(720, 1280, cues, { size: '100' });
    const low = P.cueLayout(720, 1280, cues[0], { size: '100', position: 'bottom', band: B });
    const high = P.cueLayout(720, 1280, cues[1], { size: '100', position: 'bottom', band: B });
    const px = (t2, L) => require('child_process').execFileSync(tools.ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-ss', String(t2), '-i', path.join(dir, 'out.mp4'), '-frames:v', '1',
      '-vf', `crop=720:${L.band}:0:${L.y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 32e6 });
    const count = (buf, fn) => { let n = 0; for (let i = 0; i < buf.length; i += 3) if (fn(buf[i], buf[i + 1], buf[i + 2])) n++; return n; };
    const white = (r, g, b) => r > 200 && g > 200 && b > 200;
    const red = (r, g, b) => r > 180 && g < 90 && b < 90;
    assert.ok(count(px(1.2, low), white) > 400, 'วินาทีที่ 1: ซับขาวอยู่ล่าง');
    const top = px(3.2, high);
    assert.ok(count(top, red) > 1500, 'วินาทีที่ 3: ซับแดงตัวใหญ่อยู่บน');
    assert.ok(count(top, white) < 50, 'บรรทัดแดงไม่ใช้สีหลัก');
    assert.ok(count(px(3.2, low), red) < 50, 'วินาทีที่ 3: ด้านล่างว่าง');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('หลายแบบในคลิปเดียว: บันทึกแบบรายบรรทัด + ตำแหน่งของแต่ละแบบ → สร้างคลิปได้ท่าตรงตามบรรทัด', async () => {
  const c = await newUser('multi-look@example.com');
  const main = await claim(c, 'follow-now');
  await claim(c, 'stamp');
  const id = await uploadOk(c, main);
  await ctx.subtitles.idle();
  const cues = JSON.parse(jobOf(id).cues_json);
  assert.ok(cues.length >= 3);
  const send = cues.map((x, i) => ({ id: x.id, start: x.start, end: x.end, text: x.text, ...(i === 1 ? { p: 'stamp' } : {}) }));
  const style = { order: main, font: 'kanit', fill: '#ffffff', stroke: '#111111', outline: 'medium', shadow: false, size: '100', position: 'bottom',
    looks: { stamp: '25', 'follow-now': '50', 'not-mine': '10', 'zoom-in': '30', bad: 'x' } };
  // แบบที่ไม่มีในคลัง ถูกปฏิเสธ ไม่ทับของเดิม
  const bad = await c.json(`/subtitles/${id}/save`, { cues: send.map((x, i) => (i === 2 ? { ...x, p: 'glitch' } : x)), style });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /ไม่มีในคลัง/);
  assert.ok(!JSON.parse(jobOf(id).cues_json).some((x) => x.p), 'ข้อมูลผิดไม่ทับของเดิม');
  const sv = await c.json(`/subtitles/${id}/save`, { cues: send, style });
  const svj = await sv.json();
  assert.equal(sv.status, 200, svj.error);
  assert.equal(svj.cues[1].p, 'stamp');
  assert.deepEqual(JSON.parse(jobOf(id).looks_json), { stamp: '25' }, 'เก็บเฉพาะแบบในคลังที่ไม่ใช่แบบหลัก และตำแหน่งที่ถูกต้อง');
  // หน้าแก้ซับ: มีปุ่มเปลี่ยนแบบรายบรรทัด เลือกหลายบรรทัด และส่งข้อมูลแบบไปให้หน้าเว็บ
  const ed = await (await c.req(`/subtitles/${id}`)).text();
  assert.match(ed, /data-tl-look/);
  assert.match(ed, /data-multi /);
  assert.match(ed, /data-scope/);
  const data = JSON.parse(ed.split('id="sub-data">')[1].split('</script>')[0]);
  assert.equal(data.cues[1].p, 'stamp');
  assert.deepEqual(data.style.looks, { stamp: '25' });
  assert.ok(data.owned.some((o) => o.slug === 'stamp' && o.motion === 'stamp'));
  // สร้างคลิป: บรรทัดที่ 2 ท่า stamp ที่ 25% · ที่เหลือท่าหลัก (drop) ตำแหน่งหลัก
  assert.equal((await c.json(`/subtitles/${id}/save?render=1`, { cues: send, style })).status, 200);
  await ctx.subtitles.idle();
  assert.equal(jobOf(id).status, 'done');
  const last = rendered[rendered.length - 1];
  assert.equal(last.motion, 'drop');
  assert.deepEqual(last.cues.map((x) => [x.m, x.pos]).slice(0, 3), [['drop', 'bottom'], ['stamp', '25'], ['drop', 'bottom']]);
  // .srt ไม่เปลี่ยน
  assert.match(await (await c.req(`/subtitles/${id}/srt`)).text(), /^﻿?1\r\n/);
  // แก้กลับเป็นแบบเดียวทั้งคลิป
  await c.post(`/subtitles/${id}/edit`);
  const back = await c.json(`/subtitles/${id}/save`, { cues: send.map(({ p, ...x }) => x), style: { ...style, looks: {} } });
  assert.equal(back.status, 200);
  assert.ok(!JSON.parse(jobOf(id).cues_json).some((x) => x.p));
  assert.equal(jobOf(id).looks_json, null);
});

test('เรนเดอร์จริง: ซับหลายแบบหลายตำแหน่งในคลิปเดียว อยู่ถูกที่ตามเวลา', async (t) => {
  const tools = require('../render/tools');
  const R = require('../render/subtitles');
  if (!tools.checkRenderTools().ok) return t.skip('ไม่มี ffmpeg หรือ Chrome');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subs-multi-'));
  try {
    const src = path.join(dir, 'in.mp4');
    require('child_process').execFileSync(tools.ffmpegPath(), ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x334455:s=720x1280:r=30:d=4',
      '-f', 'lavfi', '-i', 'sine=f=300:d=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]);
    const info = await R.probe(src);
    const cues = [
      { id: 'a', start: 0.1, end: 1.9, text: 'บรรทัดล่าง', w: null, m: 'pop', pos: 'bottom' },
      { id: 'b', start: 2.0, end: 3.9, text: 'บรรทัดบน', w: null, m: 'stamp', pos: '20' },
    ];
    await R.renderSubtitled({
      src, outFile: path.join(dir, 'out.mp4'), cues, motion: 'pop', fill: '#ffffff', stroke: '#111111', strokeRatio: 0.05, shadow: false,
      font: { file: path.join(__dirname, '..', 'fonts', 'Kanit-Bold.ttf'), weight: 700 }, info, size: '100', position: 'bottom',
    });
    const out = await R.probe(path.join(dir, 'out.mp4'));
    assert.deepEqual([out.width, out.height, out.audio], [720, 1280, true]);
    const P = require('../public/subplan');
    const low = P.cueLayout(720, 1280, cues[0], { size: '100', position: 'bottom' });
    const high = P.cueLayout(720, 1280, cues[1], { size: '100', position: 'bottom' });
    const bright = (t, L) => require('child_process').execFileSync(tools.ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', path.join(dir, 'out.mp4'), '-frames:v', '1',
      '-vf', `crop=720:${L.band}:0:${L.y},format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 16e6 }).filter((x) => x > 200).length;
    assert.ok(bright(1.2, low) > 500, 'วินาทีที่ 1: ซับอยู่ล่าง');
    assert.ok(bright(1.2, high) < 50, 'วินาทีที่ 1: ด้านบนว่าง');
    assert.ok(bright(3.2, high) > 500, 'วินาทีที่ 3: ซับแบบที่ 2 อยู่บน');
    assert.ok(bright(3.2, low) < 50, 'วินาทีที่ 3: ด้านล่างว่าง');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('หน้าแก้ซับในเบราว์เซอร์จริง: เปลี่ยนแบบรายบรรทัด · เลือกหลายบรรทัด · ใช้บ่อยขึ้นก่อน · เลิกทำได้ · ไม่มี error', async (t) => {
  const tools = require('../render/tools');
  if (!tools.checkRenderTools().ok) return t.skip('ไม่มี Chrome');
  const browser = await tools.launchBrowser();
  try {
    const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await bctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base + '/login');
    const csrf = async () => decodeURIComponent((await bctx.cookies()).find((x) => x.name === 'csrf').value);
    const email = 'ui-multi@example.com';
    await page.request.post(base + '/signup', { form: { csrf: await csrf(), email, password: 'correct-horse-9', password2: 'correct-horse-9', name: '', next: '/library' }, maxRedirects: 0 });
    for (const slug of ['follow-now', 'stamp', 'zoom-in', 'type-on']) await page.request.post(base + '/checkout', { form: { csrf: await csrf(), product: slug }, maxRedirects: 0 });
    const main = ctx.db.prepare("SELECT o.id FROM orders o JOIN users u ON u.id = o.user_id WHERE u.email = ? AND o.product_slug = 'follow-now'").get(email).id;
    const up = await page.request.post(base + '/subtitles/upload', { data: fakeClip(), headers: { 'content-type': 'application/octet-stream', 'x-style': main, 'x-filename': 'a.mp4', 'x-csrf-token': await csrf() } });
    assert.equal(up.status(), 200);
    const id = (await up.json()).url.split('/').pop();
    await ctx.subtitles.idle();
    // ใช้บ่อย: zoom-in ขึ้นก่อนในหน้าแรก (และถูกเลือกไว้ให้)
    await page.goto(base + '/subtitles');
    await page.evaluate(() => localStorage.setItem('aw-sub-looks', JSON.stringify({ 'zoom-in': { n: 3, t: 1 } })));
    await page.goto(base + '/subtitles');
    assert.equal(await page.getAttribute('.sub-styles .sub-style:first-child input', 'data-slug'), 'zoom-in');
    assert.equal(await page.$eval('input[data-slug="zoom-in"]', (x) => x.checked), true);
    assert.equal(await page.isVisible('.sub-styles .sub-style:first-child .sub-used'), true);
    // การ์ดแบบซับเล่นแอนิเมชันเองเมื่อเห็นบนจอ (เหมือนการ์ดหน้าแรก)
    await page.waitForSelector('.sub-styles .sub-style:first-child [data-hover-play].playing', { timeout: 5000 });
    assert.match(await page.getAttribute('.sub-styles .sub-style:first-child video', 'src'), /zoom-in_vertical\.mp4$/);

    await page.goto(base + `/subtitles/${id}`);
    await page.waitForSelector('.sub-line .sub-line-lk');
    const n = await page.$$eval('.sub-line', (l) => l.length);
    assert.ok(n >= 4);
    // ไม่มีอิโมจิ/สัญลักษณ์แทนไอคอนในหน้าแก้ซับ (ใช้ไอคอนวาดเอง)
    const visible = await page.evaluate(() => document.querySelector('[data-sub-editor]').innerText);
    assert.doesNotMatch(visible, /[←-⯿✀-➿\u{1F000}-\u{1FFFF}]/u, 'ไม่มีอิโมจิ/สัญลักษณ์ในปุ่ม');
    assert.ok(await page.$('[data-tl-split] svg') && await page.$('[data-tl-del] svg') && await page.$('.sub-line-lk svg'));
    // การ์ดแบบในแท็บหน้าตาซับ: ใช้บ่อยขึ้นก่อน มีภาพตัวอย่าง
    assert.equal(await page.getAttribute('[data-main-chips] .sub-chip:first-child input', 'data-slug'), 'zoom-in');
    assert.ok(await page.$('[data-main-chips] .sub-chip:first-child img'));
    // บรรทัดที่ 2 → เปิดหน้าตาเฉพาะบรรทัด → ปั๊มตรา + ตัวใหญ่ + สีเหลือง
    await page.click('.sub-line:nth-child(2) .sub-line-lk');
    await page.waitForSelector('[data-pane="look"]:not([hidden])');
    assert.equal(await page.$eval('input[name=scope][value=line]', (x) => x.checked), true);
    assert.match(await page.textContent('[data-scope-name]'), /^บรรทัด 2 · /);
    await page.click('[data-main-chips] input[data-slug="stamp"] + span');
    await page.click('[data-size-q="150"]');
    await page.click('[data-swatch="fill"][data-color="#ffd400"]');
    await page.click('[data-sub-tab=words]');
    assert.match(await page.textContent('.sub-line:nth-child(2) .sub-line-lk'), /ปั๊มตรา/);
    assert.equal(await page.$eval('[data-tl-cues] .sub-tl-cue:nth-child(2)', (b) => b.classList.contains('lk')), true, 'บล็อกบนไทม์ไลน์มีสีของแบบ');
    // บรรทัดที่ 3: ปรับเอง (เงา) โดยไม่เปลี่ยนแบบ → ป้าย "ปรับเอง"
    await page.click('.sub-line:nth-child(3) .sub-line-lk');
    await page.click('.sub-toggle .toggle-ui');
    await page.click('[data-sub-tab=words]');
    assert.match(await page.textContent('.sub-line:nth-child(3) .sub-line-lk'), /ปรับเอง/);
    // เลือกหลายบรรทัด (4 และ 5) → ปรับหน้าตา → ซูมพุ่งเข้า
    await page.click('[data-multi]');
    await page.click('.sub-line:nth-child(4)');
    await page.click('.sub-line:nth-child(5)');
    assert.equal(await page.textContent('[data-multi-n]'), 'เลือก 2 บรรทัด');
    await page.click('[data-multi-look]');
    assert.equal(await page.textContent('[data-scope-name]'), '2 บรรทัดที่เลือก');
    await page.click('[data-main-chips] input[data-slug="zoom-in"] + span');
    // ลากซับตอนแสดงบรรทัดที่เลือก = ย้ายเฉพาะบรรทัดนั้น
    await page.click('[data-sub-tab=words]');
    assert.equal(await page.isHidden('[data-multi-bar]'), true, 'ออกจากโหมดเลือกหลายบรรทัดแล้ว');
    await page.click('.sub-line:nth-child(2) .sub-line-lk');
    await page.evaluate(() => { const b = document.querySelector('[data-band]'); b.focus(); });
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowUp');
    assert.match(await page.textContent('[data-save-state]'), /ย้ายเฉพาะบรรทัดนี้/);
    await page.waitForFunction(() => /บันทึกแล้ว/.test(document.querySelector('[data-save-state]').textContent), null, { timeout: 8000 });
    let saved = JSON.parse(jobOf(id).cues_json);
    assert.deepEqual(saved.slice(0, 5).map((x) => x.p || null), [null, 'stamp', null, 'zoom-in', 'zoom-in']);
    assert.equal(saved[1].s.size, '150');
    assert.equal(saved[1].s.fill, '#ffd400');
    assert.ok(Number(saved[1].s.pos) > 0, `ตำแหน่งของบรรทัดเอง (${JSON.stringify(saved[1].s)})`);
    assert.equal(saved[2].s.shadow, jobOf(id).shadow ? 0 : 1, 'เงาเฉพาะบรรทัด 3');
    assert.ok(!saved[0].s && !saved[3].s, 'บรรทัดอื่นไม่เปลี่ยน');
    assert.equal(jobOf(id).position, 'bottom', 'ตำแหน่งหลักไม่ขยับ');
    // ทุกบรรทัด: เปลี่ยนสี = ทุกบรรทัดเหมือนกัน (ล้างสีเฉพาะบรรทัด แต่ค่าอื่นยังอยู่)
    await page.click('input[name=scope][value=all] + span');
    assert.match(await page.textContent('[data-scope-note]'), /มี 4 บรรทัดที่ปรับเอง/);
    await page.click('[data-swatch="fill"][data-color="#ffffff"]');
    await page.waitForFunction(() => /บันทึกแล้ว/.test(document.querySelector('[data-save-state]').textContent), null, { timeout: 8000 });
    saved = JSON.parse(jobOf(id).cues_json);
    assert.ok(!saved[1].s.fill && saved[1].s.size === '150', 'สีกลับเป็นของทุกบรรทัด ขนาดเฉพาะบรรทัดยังอยู่');
    assert.equal(jobOf(id).fill, '#ffffff');
    // เลิกทำ = สีเฉพาะบรรทัดกลับมา
    await page.click('[data-sub-tab=words]');
    await page.click('[data-tl-undo]');
    await page.waitForFunction(() => /บันทึกแล้ว/.test(document.querySelector('[data-save-state]').textContent), null, { timeout: 8000 });
    assert.equal(JSON.parse(jobOf(id).cues_json)[1].s.fill, '#ffd400');
    // ทำให้เหมือนกันทั้งหมด
    await page.click('[data-sub-tab=look]');
    await page.click('input[name=scope][value=all] + span');
    await page.click('[data-scope-reset]');
    await page.waitForFunction(() => /บันทึกแล้ว/.test(document.querySelector('[data-save-state]').textContent), null, { timeout: 8000 });
    saved = JSON.parse(jobOf(id).cues_json);
    assert.ok(!saved.some((x) => x.p || x.s), 'ทุกบรรทัดกลับมาเหมือนกัน');
    // มือถือ: ปุ่มเครื่องมือไม่ล้นจอ
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base + `/subtitles/${id}`);
    await page.waitForSelector('.sub-line .sub-line-lk');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    await page.click('.sub-line:nth-child(1) .sub-line-lk');
    assert.equal(await page.isVisible('[data-scope-bar]'), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    // บรรทัดที่มีป้ายชื่อแบบยาวๆ ต้องไม่ดันรายการให้ล้นจอ
    await page.click('[data-main-chips] input[data-slug="stamp"] + span');
    await page.click('[data-sub-tab=words]');
    assert.match(await page.textContent('.sub-line:nth-child(1) .sub-line-lk'), /ปั๊มตรา/);
    assert.equal(await page.evaluate(() => Math.round(document.querySelector('.sub-lines').getBoundingClientRect().right)) <= 390, true, 'รายการบรรทัดไม่ล้นจอ');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
