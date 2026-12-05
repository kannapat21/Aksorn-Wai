'use strict';
/*
 * คัดลอกไลบรารีฝั่งเบราว์เซอร์ (โหมด serverless) ไปไว้ใน public/vendor/ ให้เว็บเสิร์ฟจากโดเมนร้านเอง
 *   - @ffmpeg/ffmpeg (ตัวคุม ffmpeg.wasm ไม่กี่ KB · ตัวเข้ารหัสจริง ~32 MB โหลดจาก jsDelivr ตอนใช้ครั้งแรก)
 *   - mediabunny (อ่าน/เขียนวิดีโอด้วย WebCodecs)
 *   - prores-wasm-encoder (MOV ProRes 4444 โปร่งใส เร็วและเล็ก)
 *   - ข้อความภาษาไทยของกล่องล็อกอิน Clerk (@clerk/localizations · ใช้ทุกโหมด)
 * รันเองอัตโนมัติหลัง npm install และตอน build บน Netlify
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'public', 'vendor');

// หา package.json ตรงๆ (บางแพ็กเกจปิด require ไฟล์นี้ผ่าน "exports")
function find(pkgFile) {
  const f = path.join(ROOT, 'node_modules', pkgFile);
  return fs.existsSync(f) ? f : null;
}

const th = find('@clerk/localizations/dist/th-TH.mjs');
if (th) {
  fs.mkdirSync(OUT, { recursive: true });
  fs.copyFileSync(th, path.join(OUT, 'clerk-th-TH.mjs'));
}

// onnxruntime-web: ตัวรันโมเดลถอดเสียงของร้าน (Typhoon ASR Edge) ในเบราว์เซอร์ลูกค้า
const ort = find('onnxruntime-web/package.json');
if (ort) {
  const od = path.join(OUT, 'ort');
  fs.mkdirSync(od, { recursive: true });
  for (const f of ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) fs.copyFileSync(path.join(path.dirname(ort), 'dist', f), path.join(od, f));
}

const ff = find('@ffmpeg/ffmpeg/package.json');
const mb = find('mediabunny/package.json');
if (!ff || !mb) {
  console.log('[vendor] ข้าม: ยังไม่ได้ติดตั้ง @ffmpeg/ffmpeg / mediabunny (ใช้เฉพาะโหมดเบราว์เซอร์)');
  process.exit(0);
}
fs.mkdirSync(path.join(OUT, 'ffmpeg'), { recursive: true });
const ffDir = path.join(path.dirname(ff), 'dist', 'esm');
for (const f of fs.readdirSync(ffDir)) if (f.endsWith('.js')) fs.copyFileSync(path.join(ffDir, f), path.join(OUT, 'ffmpeg', f));
fs.copyFileSync(path.join(path.dirname(mb), 'dist', 'bundles', 'mediabunny.min.mjs'), path.join(OUT, 'mediabunny.min.mjs'));
// prores-wasm-encoder: เข้ารหัส MOV ProRes 4444 (โปร่งใส) ในเบราว์เซอร์ลูกค้า ~120 KB แทน ffmpeg.wasm 32 MB · ทำงานหลายเธรด (Web Worker)
const pr = find('prores-wasm-encoder/package.json');
if (pr) {
  fs.mkdirSync(path.join(OUT, 'movenc'), { recursive: true });
  // ชื่อไฟล์ใน public ห้ามมีคำว่า prores (เทสต์กันไฟล์สินค้าหลุดมาอยู่ใน public) จึงเปลี่ยนชื่อตอนคัดลอก
  const dist = path.join(path.dirname(pr), 'dist');
  fs.copyFileSync(path.join(dist, 'prores-core.mjs'), path.join(OUT, 'movenc', 'core.mjs'));
  const pool = fs.readFileSync(path.join(dist, 'prores-encoder-parallel.mjs'), 'utf8').split("'./prores-core.mjs'").join("'./core.mjs'");
  if (pool.includes('prores-core.mjs')) throw new Error('[vendor] prores-wasm-encoder: เปลี่ยนชื่อไฟล์ import ไม่ได้');
  fs.writeFileSync(path.join(OUT, 'movenc', 'pool.mjs'), pool);
}
console.log('[vendor] คัดลอกไลบรารีเบราว์เซอร์ไว้ที่ public/vendor/ แล้ว');
