'use strict';
/* Alfa Electronics — lifetime software.
   Phase 1 bunyad + Phase 2 PCB bunyad. Zero external dependency, offline.
   Data SQLite mein (lib/db.js): migrations, soft-delete, rozana auto-backup,
   CSV export. Koi expiry/subscription lock nahi, koi farzi/demo data nahi. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./lib/db');

const ROOT = __dirname;
const PORT = process.env.ALFA_PORT || 8091;
const db = store.open();
store.dailyBackup();
setInterval(() => { try { store.dailyBackup(); } catch (e) { console.error('backup', e.message); } }, 6 * 3600 * 1000).unref();

const DEFAULT_SETTINGS = {
  business_name: 'Alfa Electronics', address: '', phone: '', whatsapp: '',
  cooler_warranty_motor_months: '', cooler_warranty_body_months: '',
  repair_warranty_days: '', pcb_warranty_days: '', printer: '', sticker_size: '', logo: '',
  technician_commission_percent: '', backup_second_path: '',
  estimate_validity_days: '', estimate_deposit_percent: '', estimate_terms: ''
};
for (const [k, v] of Object.entries(DEFAULT_SETTINGS))
  db.prepare('INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)').run(k, v);


/* Search: Roman Urdu input bhi chale — maslan "thanda" Urdu/English fault se mile. */
const SEARCH_SYNONYMS = {
  thanda: ['ٹھنڈا', 'cooling', 'thanda'], thandi: ['ٹھنڈا', 'cooling'],
  pani: ['پانی', 'water', 'leak'], girta: ['گرتا', 'leak'], girti: ['گرتا', 'leak'],
  awaz: ['آواز', 'noise', 'sound'], shor: ['شور', 'noise'],
  on: ['آن', 'on'], nahi: ['نہیں'], chalta: ['چلتا', 'running'], chalta: ['چلتا', 'running'],
  fan: ['پنکھا', 'fan'], pankha: ['پنکھا', 'fan'],
  display: ['ڈسپلے', 'display'], fuse: ['فیوز', 'fuse'], ur: ['اڑ'],
  relay: ['ریلے', 'relay'], click: ['کلک', 'click'],
  error: ['ایرر', 'error'], kharabi: ['خرابی', 'fault'], fault: ['خرابی', 'fault'],
  garam: ['گرم', 'hot'], motor: ['موٹر', 'motor'], compressor: ['کمپریسر', 'compressor'],
  gas: ['گیس', 'gas'], board: ['بورڈ', 'board'], gahak: ['گاہک', 'customer'],
  shikayat: ['شکایت', 'complaint'], cooler: ['کولر', 'cooler'],
};
function searchPatterns(raw) {
  const q = String(raw || '').toLowerCase().trim();
  if (!q) return ['%%'];
  const terms = new Set([q]);
  for (const w of q.split(/\s+/)) (SEARCH_SYNONYMS[w] || []).forEach((t) => terms.add(t.toLowerCase()));
  return [...terms].map((t) => '%' + t + '%');
}
function likeAny(expr, patterns) { return '(' + patterns.map(() => `lower(${expr}) LIKE ?`).join(' OR ') + ')'; }

const sessions = new Map();
const loginFails = new Map(); // username -> {count, until} — 5 ghalat koshish = 10 minute band
function hashSecret(secret) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(secret), salt, 64).toString('hex');
}
function verifySecret(secret, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const calc = crypto.scryptSync(String(secret), salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(calc, 'hex'));
}
const WEAK_PINS = ['0000','1111','2222','3333','4444','5555','6666','7777','8888','9999','1234','4321','0123','3210'];
function validPin(pin) {
  if (!/^\d{4}$/.test(pin || '')) return 'PIN must be 4 digits / پن چار ہندسوں کا ہونا چاہیے';
  if (WEAK_PINS.includes(pin)) return 'This PIN is weak, choose another / یہ پن کمزور ہے، دوسرا چنیں';
  if (/^(19|20)\d\d$/.test(pin)) return 'Do not use a year as PIN / سال والا پن نہ رکھیں';
  return null;
}
function audit(user, action, detail) {
  db.prepare('INSERT INTO audit (id,at,username,action,detail) VALUES (?,?,?,?,?)')
    .run(crypto.randomUUID(), new Date().toISOString(), user ? user.username : 'system', action, detail || '');
}
function publicUser(u) { return { id: u.id, username: u.username, name: u.name, role: u.role, whatsapp: u.whatsapp || '', has_pin: !!u.pin_hash, commission_percent: u.commission_percent ?? null, worker_type: u.worker_type || 'technician', experience_years: u.experience_years || 0, daily_rate: u.daily_rate || 0, skills: u.skills || '' }; }
function nextCounter(name) {
  db.prepare('INSERT INTO counters (name,value) VALUES (?,1) ON CONFLICT(name) DO UPDATE SET value=value+1').run(name);
  return db.prepare('SELECT value FROM counters WHERE name=?').get(name).value;
}
function getSettings() {
  const s = { ...DEFAULT_SETTINGS };
  for (const r of db.prepare('SELECT key,value FROM settings').all()) s[r.key] = r.value;
  return s;
}
/* Owner Checklist: jo maloomat owner ne abhi nahi di, wazeh pending —
   bharte hi khud tick. Kuch invent nahi hota. */
function ownerChecklist() {
  const s = getSettings();
  const users = db.prepare('SELECT COUNT(*) c FROM users WHERE deleted_at IS NULL').get().c;
  let rates = 0; try { rates = db.prepare('SELECT COUNT(*) c FROM rate_card WHERE deleted_at IS NULL').get().c; } catch {}
  const item = (key, en, ur, done, value, where) =>
    ({ key, label: en + ' / ' + ur, done: !!done, value: value || '', where });
  const items = [
    item('setup', 'Owner account setup', 'مالک کا اکاؤنٹ سیٹ اپ', users > 0, users > 0 ? 'done' : '', 'users'),
    item('business_name', 'Business name', 'کاروبار کا نام', s.business_name, s.business_name, 'settings'),
    item('address', 'Shop address', 'دکان کا پتہ', s.address, s.address, 'settings'),
    item('phone', 'Phone number', 'فون نمبر', s.phone, s.phone, 'settings'),
    item('whatsapp', 'WhatsApp number', 'واٹس ایپ نمبر', s.whatsapp, s.whatsapp, 'settings'),
    item('cooler_warranty_motor_months', 'Cooler warranty — motor (months)', 'کولر وارنٹی — موٹر (ماہ)', s.cooler_warranty_motor_months, s.cooler_warranty_motor_months, 'settings'),
    item('cooler_warranty_body_months', 'Cooler warranty — body (months)', 'کولر وارنٹی — باڈی (ماہ)', s.cooler_warranty_body_months, s.cooler_warranty_body_months, 'settings'),
    item('repair_warranty_days', 'Service repair warranty (days)', 'سروس مرمت وارنٹی (دن)', s.repair_warranty_days, s.repair_warranty_days, 'settings'),
    item('pcb_warranty_days', 'PCB repair warranty (days)', 'پی سی بی مرمت وارنٹی (دن)', s.pcb_warranty_days, s.pcb_warranty_days, 'settings'),
    item('rates', 'Rate card rates', 'ریٹ کارڈ کے ریٹ', rates > 0, rates > 0 ? rates + ' rates' : '', 'rate-card'),
    item('printer', 'Printer (thermal 58/80mm or A4)', 'پرنٹر (تھرمل 58/80 ملی میٹر یا اے 4)', s.printer, s.printer, 'settings'),
    item('sticker_size', 'Sticker size', 'اسٹیکر کا سائز', s.sticker_size, s.sticker_size, 'settings'),
    item('logo', 'Shop logo', 'دکان کا لوگو', s.logo, s.logo ? 'logo set' : '', 'settings'),
    item('technician_commission_percent', 'Field technician commission %', 'فیلڈ کاریگر کمیشن فیصد', s.technician_commission_percent, s.technician_commission_percent ? s.technician_commission_percent + '%' : '', 'settings'),
    item('estimate_terms', 'Estimate validity/deposit terms', 'تخمینہ مدت/پیشگی شرائط', s.estimate_validity_days, s.estimate_validity_days ? s.estimate_validity_days + ' days' : '', 'settings'),
    item('technician_skills', 'Technician skills (AC/fridge/gas/electrical)', 'کاریگر مہارت (اے سی/فریج/گیس/بجلی)',
      (() => { try { return db.prepare("SELECT COUNT(*) c FROM users WHERE deleted_at IS NULL AND role='technician' AND coalesce(skills,'')<>''").get().c; } catch { return 0; } })(),
      '', 'users'),
    item('service_centers', 'Service centers filled', 'سروس سینٹر درج',
      (() => { try { return db.prepare('SELECT COUNT(*) c FROM service_centers WHERE deleted_at IS NULL').get().c; } catch { return 0; } })(),
      '', 'servicecenters'),
    item('backup_second_path', 'Second backup folder/USB', 'دوسرا بیک اپ فولڈر/یو ایس بی', s.backup_second_path, s.backup_second_path, 'settings'),
  ];
  const done = items.filter((i) => i.done).length;
  /* home-services-setup ka kaam ka hissa: setup ke baad pehla useful result —
     sab se purana pending estimate + overdue field job, asal data se. */
  let nextActions = {};
  try {
    nextActions = {
      oldest_pending_quote: db.prepare(`SELECT code,customer_name,amount,valid_until,created_at FROM quotes
        WHERE deleted_at IS NULL AND status='Pending' ORDER BY created_at LIMIT 1`).get() || null,
      open_field_jobs: db.prepare(`SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL AND status<>'Done'`).get().c,
      unassigned_field_jobs: db.prepare(`SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL AND status<>'Done' AND (assigned_to IS NULL OR assigned_to='')`).get().c,
    };
  } catch {}
  return { items, done, total: items.length, pending: items.filter((i) => !i.done).map((i) => i.key), next_actions: nextActions };
}
function boardOut(b) {
  let photos = [];
  try { photos = db.prepare('SELECT id,by_username,at FROM pcb_photos WHERE board_id=? AND deleted_at IS NULL ORDER BY at').all(b.id); } catch {}
  let diagnosis = {}; try { diagnosis = JSON.parse(b.diagnosis_json || '{}'); } catch {}
  return { ...b, history: JSON.parse(b.history_json || '[]'), components: JSON.parse(b.components_json || '[]'),
    diagnosis, photos, history_json: undefined, components_json: undefined, diagnosis_json: undefined };
}

/* Field technician + Google Maps (bina API key, sirf maps URL pattern).
   Map khulne ke liye internet chahye; baqi software offline chalta hai. */
function parseLatLng(text) {
  const t = String(text || '');
  const m = t.match(/@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/) ||
    t.match(/[?&](?:q|query|destination|ll)=(-?\d{1,2}\.\d+)(?:%2C|,)(-?\d{1,3}\.\d+)/i) ||
    t.match(/^(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)$/);
  if (!m) return null;
  const lat = +m[1], lng = +m[2];
  return (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) ? { lat, lng } : null;
}
function mapLinks(c) {
  const dest = (c.lat != null && c.lng != null) ? c.lat + ',' + c.lng
    : [c.address, c.area].filter(Boolean).join(', ');
  const open = c.map_url || (dest ? 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(dest) : '');
  const directions = dest ? 'https://www.google.com/maps/dir/?api=1&destination=' + encodeURIComponent(dest)
    : (c.map_url || '');
  return { map_link: open, directions_link: directions };
}
function complaintOut(c) {
  if (!c) return c;
  let photos = [];
  try { photos = db.prepare('SELECT id,kind,by_username,at FROM job_photos WHERE complaint_id=? AND deleted_at IS NULL ORDER BY at').all(c.id); } catch {}
  let previous = null;
  try { previous = db.prepare(`SELECT code,technician,status,created_at,completed_at FROM complaints
    WHERE deleted_at IS NULL AND id<>? AND mobile=? AND lower(item)=lower(?)
    ORDER BY rowid DESC LIMIT 1`).get(c.id, c.mobile, c.item || '') || null; } catch {}
  let parts = []; try { parts = JSON.parse(c.parts_used_json || '[]'); } catch {}
  return { ...c, parts_used: parts, photos,
    cash_balance: (+c.cash_collected || 0) - (+c.cash_deposited || 0),
    is_repeat: !!previous, previous_complaint: previous,
    previous_technician: previous ? previous.technician : '',
    ...mapLinks(c) };
}
function canField(user, c) {
  return user.role === 'owner' || user.role === 'admin' || c.assigned_to === user.id;
}

/* Customer tracking: har complaint/board ka khufya token, QR se status page.
   Page par sirf status — mobile, pata, technician tafseel nahi dikhti. */
function ensureTrackToken(table, row) {
  if (row.track_token) return row.track_token;
  const token = crypto.randomBytes(9).toString('hex');
  db.prepare(`UPDATE ${table} SET track_token=? WHERE id=?`).run(token, row.id);
  return token;
}
function trackLookup(token) {
  if (!/^[a-f0-9]{18}$/.test(String(token || ''))) return null;
  const scStatus = (type, id) => { try {
    const j = db.prepare(`SELECT j.status,j.expected_date,j.reference_no,sc.name center_name,sc.brand center_brand
      FROM sc_jobs j JOIN service_centers sc ON sc.id=j.center_id
      WHERE j.deleted_at IS NULL AND j.source_type=? AND j.source_id=?
      ORDER BY j.rowid DESC LIMIT 1`).get(type, id);
    return j ? { service_center: j.center_name, service_center_brand: j.center_brand || '',
      service_center_status: j.status, service_center_expected: j.expected_date || '',
      service_center_reference: j.reference_no || '' } : {};
  } catch { return {}; } };
  const c = db.prepare('SELECT * FROM complaints WHERE track_token=? AND deleted_at IS NULL').get(token);
  if (c) return { type: 'complaint', code: c.code, item: [c.item, c.brand, c.model].filter(Boolean).join(' '),
    status: c.status || 'Pending', received_at: c.created_at, completed_at: c.completed_at || '',
    charges: +c.charges || 0, balance: Math.max(0, (+c.charges || 0) - (+c.cash_collected || 0)),
    ...scStatus('complaint', c.id) };
  const b = db.prepare('SELECT * FROM pcb_boards WHERE track_token=? AND deleted_at IS NULL').get(token);
  if (b) return { type: 'pcb', code: b.code, item: [b.item_type, b.brand, b.model].filter(Boolean).join(' '),
    status: b.stage, received_at: b.received_at, completed_at: b.delivered_at || '',
    charges: +b.charges || 0, balance: Math.max(0, (+b.charges || 0) - (+b.paid || 0)),
    ...scStatus('pcb', b.id) };
  return null;
}
const TRACK_STATUS_UR = { Pending: 'زیر التوا', Assigned: 'کاریگر تفویض ہو گیا', Working: 'کام جاری ہے', Done: 'مکمل ہو گیا',
  Received: 'وصول ہو گیا', Checking: 'جانچ جاری ہے', 'Fault Found': 'خرابی مل گئی', Estimate: 'تخمینہ تیار ہے',
  Approved: 'منظور ہو گیا', Repairing: 'مرمت جاری ہے', Testing: 'ٹیسٹ جاری ہے', Ready: 'تیار ہے، لے جائیں', Delivered: 'حوالے کر دیا گیا' };
function escHtml(v) { return String(v ?? '').replace(/[&<>"']/g, (ch) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch])); }
function trackPage(token) {
  const t = trackLookup(token); const st = getSettings();
  const body = t ? `<p class="code">${escHtml(t.code)}</p>
    <p>${escHtml(t.item)}</p>
    <p class="status">${escHtml(t.status)}<br><span class="ur">${escHtml(TRACK_STATUS_UR[t.status] || '')}</span></p>
    <p>Received / وصول: ${escHtml(String(t.received_at || '').slice(0, 10))}</p>
    ${t.completed_at ? `<p>Completed / مکمل: ${escHtml(String(t.completed_at).slice(0, 10))}</p>` : ''}
    ${t.service_center ? `<p>Service Center / سروس سینٹر: ${escHtml(t.service_center)}${t.service_center_brand ? ' (' + escHtml(t.service_center_brand) + ')' : ''}<br>Status there / وہاں کی حالت: ${escHtml(t.service_center_status)}${t.service_center_expected ? '<br>Expected / متوقع تاریخ: ' + escHtml(t.service_center_expected) : ''}</p>` : ''}
    ${t.charges > 0 ? `<p>Charges / چارجز: Rs ${t.charges} &nbsp; Balance / باقی: Rs ${t.balance}</p>` : ''}`
    : '<p class="status">Record not found / ریکارڈ نہیں ملا</p><p>Scan the QR again or contact the shop. / کیو آر دوبارہ اسکین کریں یا دکان پر رابطہ کریں۔</p>';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escHtml(st.business_name || 'Alfa Electronics')} — Status / حالت</title>
  <style>body{font-family:'Segoe UI','Noto Nastaliq Urdu',sans-serif;background:#f4f7f1;color:#14231a;margin:0;padding:18px;text-align:center;line-height:2}
  .card{max-width:480px;margin:24px auto;background:#fff;border:3px solid #0b5d3b;border-radius:16px;padding:10px 18px 22px;overflow:hidden}
  .head{background:#0b5d3b;color:#fff;margin:-10px -18px 12px;padding:16px;border-bottom:5px solid #d99a16}
  .code{font-size:26px;font-weight:800}.status{font-size:24px;font-weight:800;color:#0b5d3b}
  .ur{font-family:'Noto Nastaliq Urdu',serif;direction:rtl}</style></head>
  <body><div class="card"><div class="head"><b style="font-size:22px">${escHtml(st.business_name || 'Alfa Electronics')}</b>
  <br>Repair Status / مرمت کی حالت${st.phone ? '<br>' + escHtml(st.phone) : ''}</div>${body}
  <p><small>This page runs from the shop computer — if it is off, status will not open. / یہ صفحہ دکان کے کمپیوٹر سے چلتا ہے۔</small></p>
  </div></body></html>`;
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 8e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
  });
}
function authUser(req) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const s = sessions.get(token);
  if (!s || s.expires < Date.now()) return null;
  return db.prepare('SELECT * FROM users WHERE id=? AND deleted_at IS NULL').get(s.userId) || null;
}
function newSession(user) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { userId: user.id, expires: Date.now() + 12 * 3600 * 1000 });
  return token;
}
function csvEscape(v) { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
function sendCsv(res, filename, rows) {
  const body = rows.map((r) => r.map(csvEscape).join(',')).join('\r\n');
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="' + filename + '"' });
  res.end('\ufeff' + body);
}

const PCB_STAGES = ['Received','Checking','Fault Found','Estimate','Approved','Repairing','Testing','Ready','Delivered'];

async function api(req, res, url) {
  const p = url.pathname;
  const body = req.method === 'POST' ? await readBody(req) : {};
  const userCount = () => db.prepare('SELECT COUNT(*) c FROM users WHERE deleted_at IS NULL').get().c;

  if (p === '/api/health') return send(res, 200, { ok: true, app: 'Alfa Electronics', setup_done: userCount() > 0,
    db_integrity: store.integrity(), backup: store.backupStatus().latest });

  const trackApi = p.match(/^\/api\/track\/([a-f0-9]{18})$/);
  if (trackApi && req.method === 'GET') {
    const t = trackLookup(trackApi[1]);
    if (!t) return send(res, 404, { error: 'Record not found / ریکارڈ نہیں ملا' });
    return send(res, 200, { tracking: { ...t, status_ur: TRACK_STATUS_UR[t.status] || '' } });
  }

  if (p === '/api/setup' && req.method === 'POST') {
    if (userCount() > 0) return send(res, 409, { error: 'Setup already done / سیٹ اپ پہلے ہو چکا ہے' });
    const { name, username, password, pin } = body;
    if (!name || !username || !password || password.length < 6) return send(res, 400, { error: 'Name, username and a password of at least 6 characters are required / نام، صارف نام اور کم از کم 6 حروف کا پاس ورڈ لازم ہے' });
    if (pin) { const e = validPin(pin); if (e) return send(res, 400, { error: e }); }
    const user = { id: crypto.randomUUID(), name, username: username.toLowerCase(), role: 'owner',
      password_hash: hashSecret(password), pin_hash: pin ? hashSecret(pin) : null, created_at: new Date().toISOString() };
    db.prepare('INSERT INTO users (id,name,username,role,password_hash,pin_hash,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(user.id, user.name, user.username, user.role, user.password_hash, user.pin_hash, user.created_at);
    audit(user, 'setup', 'Owner account bana');
    return send(res, 201, { token: newSession(user), user: publicUser(user) });
  }

  if (p === '/api/login' && req.method === 'POST') {
    const uname = String(body.username || '').toLowerCase();
    const lf = loginFails.get(uname);
    if (lf && lf.until > Date.now())
      return send(res, 429, { error: 'Too many wrong tries. Wait 10 minutes. / بہت زیادہ غلط کوششیں۔ دس منٹ انتظار کریں۔' });
    const user = db.prepare('SELECT * FROM users WHERE username=? AND deleted_at IS NULL').get(uname);
    if (!user) return send(res, 401, { error: 'Username or password is incorrect / صارف نام یا پاس ورڈ غلط ہے' });
    const ok = body.pin ? (user.pin_hash && verifySecret(body.pin, user.pin_hash))
                        : verifySecret(body.password || '', user.password_hash);
    if (!ok) { const f = loginFails.get(uname) || { count: 0, until: 0 }; f.count++;
      if (f.count >= 5) { f.until = Date.now() + 10 * 60 * 1000; f.count = 0; }
      loginFails.set(uname, f);
      audit(user, 'login_fail', body.pin ? 'PIN ghalat' : 'Password ghalat');
      return send(res, 401, { error: body.pin ? 'PIN is incorrect / پن غلط ہے' : 'Username or password is incorrect / صارف نام یا پاس ورڈ غلط ہے' }); }
    loginFails.delete(uname);
    audit(user, 'login', body.pin ? 'PIN login' : 'Password login');
    return send(res, 200, { token: newSession(user), user: publicUser(user) });
  }

  const user = authUser(req);
  if (!user) return send(res, 401, { error: 'Please log in first / پہلے لاگ ان کریں' });
  if (p === '/api/me') return send(res, 200, { user: publicUser(user) });

  /* ---- Upgrade 2026-12-15: role permissions (mehdood) ---- */
  const roleDeny = (msg) => send(res, 403, { error: msg });
  if (user.role === 'technician') {
    const financeRes = /^\/(api)\/(invoices|payments|expenses|payroll|payouts|purchases|attendance|leaves|shifts|rate-card|audit|backup|backup-second|backup-health|backup-drill|export|reports|profit-graph|vendor-ledger|aging|monthly-report|validator|import|users|settings)/;
    if (financeRes.test(p)) return roleDeny('This section is for owner/admin only / یہ حصہ صرف مالک/ایڈمن کے لیے ہے');
    if (req.method === 'POST' && /^\/(api)\/(customers|pcb|cooler-sales|complaints)$/.test(p))
      return roleDeny('Technician cannot add this record — ask the counter/owner / کاریگر یہ ریکارڈ نہیں ڈال سکتا — کاؤنٹر/مالک سے کہیں');
    if (/\/archive$/.test(p)) return roleDeny('Technician cannot archive records / کاریگر ریکارڈ محفوظ خانے میں نہیں ڈال سکتا');
    if (req.method === 'POST' && /^\/api\/sc-jobs/.test(p))
      return roleDeny('Service center forwarding and accounts are for counter/owner / سروس سینٹر بھیجنا اور حساب کاؤنٹر/مالک کے لیے ہے');
  }
  if (user.role === 'counter') {
    const ownerRes = /^\/(api)\/(payroll|payouts|attendance|leaves|shifts|audit|backup|backup-second|backup-drill|export|reports|profit-graph|vendor-ledger|aging|monthly-report|import|commission-settlement)/;
    if (ownerRes.test(p)) return roleDeny('This section is for owner/admin only / یہ حصہ صرف مالک/ایڈمن کے لیے ہے');
    if (/\/archive$/.test(p)) return roleDeny('Counter cannot archive — ask owner/admin / کاؤنٹر محفوظ خانے میں نہیں ڈال سکتا — مالک/ایڈمن سے کہیں');
  }

  /* ---- Skills round 2026-12-23: hvac-electronics diagnosis guide ----
     General checklist hai, official brand procedure nahi — label wazeh.
     Values sirf skill mein wazeh hain (~310V DC bus, 5/12/15V rails);
     model-specific value source ke baghair invent nahi hoti. */
  const DIAGNOSIS_STEPS = [
    { key:'safety', en:'Safety first: isolate mains, verify DC-bus capacitor discharge before touching the board', ur:'حفاظت پہلے: بجلی بند کریں، بورڈ چھونے سے پہلے ڈی سی بس کیپیسٹر کا چارج ختم ہونا جانچیں', measure:'Discharge verified? / چارج ختم تصدیق؟' },
    { key:'complaint', en:'Confirm complaint: when does the fault come (start / after some time / cooling or heating only), error-code photo, model + serial', ur:'شکایت تصدیق: خرابی کب آتی ہے (شروع پر / کچھ دیر بعد / صرف ٹھنڈا یا گرم)، ایرر کوڈ تصویر، ماڈل + سیریل', measure:'Error code + serial / ایرر کوڈ + سیریل' },
    { key:'power', en:'Power chain: supply voltage under load, PCB fuse, MOV, bridge rectifier, DC bus (~310V), SMPS rails (5V/12V/15V), IPM supply', ur:'بجلی کا سلسلہ: لوڈ پر سپلائی وولٹیج، فیوز، ایم او وی، برج ریکٹیفائر، ڈی سی بس (تقریباً 310 وولٹ)، ایس ایم پی ایس ریلیں (5/12/15 وولٹ)، آئی پی ایم سپلائی', measure:'Supply / DC bus / rails reading / ریڈنگ' },
    { key:'sensors', en:'Sensors: room/coil/discharge thermistor resistance against temperature chart — open, short and drift are different faults; never say "sensor faulty" without a reading', ur:'سینسر: کمرہ/کوائل/ڈسچارج تھرمسٹر مزاحمت درجہ حرارت چارٹ سے جانچیں — کھلا، شارٹ اور ڈرفٹ الگ خرابیاں ہیں؛ ریڈنگ کے بغیر سینسر خراب نہ کہیں', measure:'Thermistor resistance + temperature / مزاحمت + درجہ حرارت' },
    { key:'comm', en:'Communication: indoor-outdoor comm-line voltage pattern, wiring continuity, earth leakage — comm fault is often wiring/earth; PCB change is the last step', ur:'رابطہ: انڈور آؤٹ ڈور لائن وولٹیج پیٹرن، وائرنگ تسلسل، ارتھ لیکیج — رابطہ خرابی اکثر وائرنگ/ارتھ سے ہوتی ہے؛ بورڈ بدلنا آخری قدم ہے', measure:'Comm voltage / continuity / وولٹیج / تسلسل' },
    { key:'drive', en:'Drive stage: IPM/IGBT diode test, compressor winding resistance (U-V-W equal), insulation to earth (power off only), fan Hall feedback', ur:'ڈرائیو مرحلہ: آئی پی ایم/آئی جی بی ٹی ڈایوڈ ٹیسٹ، کمپریسر وائنڈنگ مزاحمت (یو وی ڈبلیو برابر)، ارتھ انسولیشن (صرف بجلی بند)، پنکھا ہال فیڈبیک', measure:'Winding U-V-W + IPM diode / وائنڈنگ + ڈایوڈ' },
    { key:'refrigeration', en:'Keep refrigeration separate: pressures, superheat/subcooling, current draw vs nameplate — first decide electrical or gas fault; refrigerant recovery, no venting; R32 leak test without flame', ur:'گیس والا حصہ الگ رکھیں: پریشر، سپر ہیٹ/سب کولنگ، کرنٹ نیم پلیٹ سے موازنہ — پہلے طے کریں خرابی بجلی کی ہے یا گیس کی؛ گیس ریکوری، ہوا میں نہ چھوڑیں؛ آر 32 لیک ٹیسٹ بغیر شعلے', measure:'Pressure / current / پریشر / کرنٹ' },
  ];
  const SYMPTOM_PATTERNS = {
    trip: { en:'AC starts then trips', ur:'اے سی شروع ہو کر ٹرپ', causes:[
      { en:'Compressor winding / IPM short', ur:'کمپریسر وائنڈنگ / آئی پی ایم شارٹ', test:'Winding U-V-W resistance + IPM diode test (power off) / وائنڈنگ مزاحمت + ڈایوڈ ٹیسٹ (بجلی بند)' },
      { en:'Capacitor weak', ur:'کیپیسٹر کمزور', test:'Capacitance reading vs printed value / کیپیسٹنس ریڈنگ چھپی قیمت سے' },
      { en:'Low supply voltage under load', ur:'لوڈ پر وولٹیج کم', test:'Supply voltage while running / چلتے ہوئے وولٹیج' }] },
    low_cooling: { en:'Cooling low, no error code', ur:'ٹھنڈک کم، ایرر کوڈ نہیں', causes:[
      { en:'Gas charge low', ur:'گیس کم', test:'Pressure + superheat/subcooling / پریشر + سپر ہیٹ' },
      { en:'Dirty coil / airflow', ur:'کوائل گندی / ہوا کم', test:'Coil and filter inspection / کوائل اور فلٹر معائنہ' },
      { en:'Sensor drift', ur:'سینسر ڈرفٹ', test:'Thermistor resistance vs chart / مزاحمت چارٹ سے' },
      { en:'Fan speed low', ur:'پنکھا رفتار کم', test:'Fan rpm / Hall feedback / رفتار / ہال فیڈبیک' }] },
    outdoor_off: { en:'Outdoor off, indoor running', ur:'آؤٹ ڈور بند، انڈور چل رہا ہے', causes:[
      { en:'Communication fault (wiring/earth first)', ur:'رابطہ خرابی (پہلے وائرنگ/ارتھ)', test:'Comm-line voltage pattern + continuity / لائن وولٹیج + تسلسل' },
      { en:'Outdoor PCB power missing', ur:'آؤٹ ڈور بورڈ بجلی نہیں', test:'Fuse, DC bus, SMPS rails / فیوز، ڈی سی بس، ریلیں' },
      { en:'IPM fault', ur:'آئی پی ایم خرابی', test:'IPM diode test / ڈایوڈ ٹیسٹ' }] },
    fridge_no_cooling: { en:'Fridge cooling stopped', ur:'فریج ٹھنڈک بند', causes:[
      { en:'Defrost system', ur:'ڈیفروسٹ نظام', test:'Heater + defrost sensor/thermostat continuity / ہیٹر + سینسر تسلسل' },
      { en:'Sensor fault', ur:'سینسر خرابی', test:'Thermistor resistance vs chart / مزاحمت چارٹ سے' },
      { en:'Compressor relay / PTC', ur:'کمپریسر ریلے / پی ٹی سی', test:'Relay/PTC resistance, compressor current / مزاحمت، کرنٹ' },
      { en:'Inverter board', ur:'انورٹر بورڈ', test:'Power chain steps above / اوپر بجلی سلسلہ مراحل' }] },
    burnt_pcb: { en:'Burnt smell / marks on PCB', ur:'بورڈ پر جلنے کی بو / نشان', causes:[
      { en:'Find the cause first: voltage surge or load short — otherwise the new PCB will burn too', ur:'پہلے وجہ تلاش کریں: وولٹیج جھٹکا یا لوڈ شارٹ — ورنہ نیا بورڈ بھی جلے گا', test:'Supply history, load short test before fitting / سپلائی تاریخ، لگانے سے پہلے لوڈ شارٹ ٹیسٹ' }] },
  };
  if (p === '/api/diagnosis-guide' && req.method === 'GET') {
    const symptom = url.searchParams.get('symptom') || '';
    const brand = (url.searchParams.get('brand') || '').trim();
    const model = (url.searchParams.get('model') || '').trim();
    const code = (url.searchParams.get('error_code') || '').trim();
    let library = [];
    if (code || brand) {
      library = db.prepare(`SELECT brand,model,board_no,error_code,fault,cause,checking_steps,solution,safety_note,source_url,licence
        FROM fault_library WHERE deleted_at IS NULL
        AND (?='' OR lower(error_code)=lower(?)) AND (?='' OR lower(brand) LIKE lower(?))
        ORDER BY rowid DESC LIMIT 20`).all(code, code, brand, '%' + brand.split(' ')[0] + '%')
        .map((f) => ({ ...f, evidence: f.source_url ? 'Source-linked / ماخذ سے منسلک' : 'Unverified / غیر تصدیق شدہ' }));
    }
    return send(res, 200, { steps: DIAGNOSIS_STEPS,
      patterns: Object.entries(SYMPTOM_PATTERNS).map(([key, v]) => ({ key, ...v })),
      selected: SYMPTOM_PATTERNS[symptom] ? { key: symptom, ...SYMPTOM_PATTERNS[symptom] } : null,
      library,
      source_label: 'General checklist / عمومی جانچ فہرست — not an official brand procedure / سرکاری برانڈ طریقہ نہیں',
      error_code_note: 'An error code is not final without brand + model series; the same code can mean different things in different series. / ایرر کوڈ برانڈ اور ماڈل سیریز کے بغیر حتمی نہیں؛ ایک ہی کوڈ مختلف سیریز میں مختلف ہو سکتا ہے۔',
      rule: 'Measurement first, part after. / پہلے پیمائش، پھر پرزہ۔' });
  }
  const pcbDiag = p.match(/^\/api\/pcb\/([\w-]+)\/diagnosis$/);
  if (pcbDiag && req.method === 'POST') {
    const b = db.prepare('SELECT * FROM pcb_boards WHERE id=? AND deleted_at IS NULL').get(pcbDiag[1]);
    if (!b) return send(res, 404, { error: 'Board not found / بورڈ نہیں ملا' });
    const stepsIn = Array.isArray(body.steps) ? body.steps : [];
    const steps = DIAGNOSIS_STEPS.map((s) => {
      const got = stepsIn.find((x) => x && x.key === s.key) || {};
      return { key: s.key, done: !!got.done, reading: String(got.reading || '').slice(0, 300),
        result: ['ok', 'fault', 'not_tested'].includes(got.result) ? got.result : (got.done ? 'ok' : 'not_tested') };
    });
    const safety = steps.find((s) => s.key === 'safety');
    const powerTouched = steps.some((s) => ['power', 'drive'].includes(s.key) && (s.done || s.reading));
    if (powerTouched && !safety.done)
      return send(res, 400, { error: 'Safety first: confirm mains isolated and DC-bus discharge before power/drive tests. / حفاظت پہلے: بجلی اور ڈرائیو ٹیسٹ سے پہلے بجلی بند اور ڈی سی بس چارج ختم ہونے کی تصدیق کریں۔' });
    const diagnosis = { symptom: String(body.symptom || ''), steps,
      conclusion: String(body.conclusion || '').slice(0, 1000),
      fault_kind: ['electrical', 'refrigeration', 'both', 'not_decided'].includes(body.fault_kind) ? body.fault_kind : 'not_decided',
      by: user.username, at: new Date().toISOString() };
    db.prepare('UPDATE pcb_boards SET diagnosis_json=?, error_code=?, serial_no=? WHERE id=?')
      .run(JSON.stringify(diagnosis),
        body.error_code !== undefined ? String(body.error_code) : (b.error_code || ''),
        body.serial_no !== undefined ? String(body.serial_no) : (b.serial_no || ''), b.id);
    audit(user, 'pcb_diagnosis', b.code + ' steps=' + steps.filter((s) => s.done).length + '/' + steps.length);
    return send(res, 200, { board: boardOut(db.prepare('SELECT * FROM pcb_boards WHERE id=?').get(b.id)), diagnosis });
  }

  /* ---- Skills: field-service metrics (asal data se, data na ho to null) ---- */
  if (p === '/api/field-metrics' && req.method === 'GET') {
    const done = db.prepare(`SELECT * FROM complaints WHERE deleted_at IS NULL AND status='Done'`).all();
    const withVisit = done.filter((c) => c.visit_result);
    const firstFix = withVisit.filter((c) => c.visit_result === 'fixed_first_visit').length;
    const rated = done.filter((c) => +c.rating > 0);
    const ticket = done.filter((c) => +c.charges > 0);
    let recalls30 = 0;
    for (const c of db.prepare(`SELECT mobile,item,created_at FROM complaints WHERE deleted_at IS NULL AND repeat_of<>''`).all()) {
      const prev = db.prepare(`SELECT completed_at FROM complaints WHERE deleted_at IS NULL AND mobile=? AND lower(item)=lower(?)
        AND completed_at IS NOT NULL AND completed_at<>'' AND created_at<? ORDER BY completed_at DESC LIMIT 1`)
        .get(c.mobile, c.item || '', c.created_at);
      if (prev && (new Date(c.created_at) - new Date(prev.completed_at)) <= 30 * 864e5) recalls30++;
    }
    const etaJobs = db.prepare(`SELECT eta_time,arrived_at,created_at FROM complaints WHERE deleted_at IS NULL
      AND eta_time<>'' AND arrived_at IS NOT NULL AND arrived_at<>''`).all();
    let onTime = 0;
    for (const j of etaJobs) {
      const eta = new Date(String(j.created_at).slice(0, 10) + 'T' + j.eta_time);
      if (!isNaN(eta) && new Date(j.arrived_at) <= new Date(eta.getTime() + 30 * 60000)) onTime++;
    }
    const perTech = db.prepare(`SELECT coalesce(nullif(technician,''),'Unassigned') technician, COUNT(*) jobs,
      SUM(CASE WHEN status='Done' THEN 1 ELSE 0 END) done FROM complaints WHERE deleted_at IS NULL
      GROUP BY technician ORDER BY jobs DESC`).all();
    const pct = (a, b) => b ? Math.round(a * 1000 / b) / 10 : null;
    return send(res, 200, {
      first_time_fix_percent: pct(firstFix, withVisit.length), first_time_fix_base: withVisit.length,
      recall_30d: recalls30, done_jobs: done.length,
      csat_avg: rated.length ? Math.round(rated.reduce((a, c) => a + +c.rating, 0) / rated.length * 10) / 10 : null,
      csat_base: rated.length,
      avg_ticket_rs: ticket.length ? Math.round(ticket.reduce((a, c) => a + +c.charges, 0) / ticket.length) : null,
      on_time_percent: pct(onTime, etaJobs.length), on_time_base: etaJobs.length,
      per_technician: perTech,
      note: 'Percentages only from recorded jobs; empty base shows —, nothing invented. / فیصد صرف درج کاموں سے؛ بنیاد خالی ہو تو نشان، کچھ ایجاد نہیں۔' });
  }
  const compOnRoute = p.match(/^\/api\/complaints\/([\w-]+)\/on-route$/);
  if (compOnRoute && req.method === 'POST') {
    const c = db.prepare('SELECT * FROM complaints WHERE id=? AND deleted_at IS NULL').get(compOnRoute[1]);
    if (!c) return send(res, 404, { error: 'Complaint not found / شکایت نہیں ملی' });
    if (!canField(user, c)) return send(res, 403, { error: 'This job is not assigned to you / یہ کام آپ کو نہیں دیا گیا' });
    const eta = String(body.eta_time || c.eta_time || '');
    if (eta && !/^\d{2}:\d{2}$/.test(eta))
      return send(res, 400, { error: 'ETA must be HH:MM / متوقع وقت گھنٹہ:منٹ ہو' });
    db.prepare('UPDATE complaints SET on_route_at=?, eta_time=? WHERE id=?')
      .run(new Date().toISOString(), eta, c.id);
    const message = `Assalam-o-Alaikum ${c.customer_name}, Alfa Electronics technician ${c.technician || ''} is on the way for ${c.code} (${c.item} ${c.brand || ''})${eta ? ', expected time ' + eta : ''}. / السلام علیکم، الفا الیکٹرونکس کاریگر راستے میں ہے${eta ? '، متوقع وقت ' + eta : ''}۔`;
    let link = '';
    const digits = String(c.mobile || '').replace(/\D/g, '');
    if (digits) {
      const intl = digits.startsWith('92') ? digits : (digits.startsWith('0') ? '92' + digits.slice(1) : digits);
      link = 'https://wa.me/' + intl + '?text=' + encodeURIComponent(message);
      db.prepare('INSERT INTO communication_log (id,channel,mobile,subject,message,status,by_username,at) VALUES (?,?,?,?,?,?,?,?)')
        .run(crypto.randomUUID(), 'WhatsApp', c.mobile, 'On the way ' + c.code, message, 'Prepared', user.username, new Date().toISOString());
    }
    audit(user, 'field_on_route', c.code);
    return send(res, 200, { item: complaintOut(db.prepare('SELECT * FROM complaints WHERE id=?').get(c.id)), message, link,
      note: 'Prepared only — press to open WhatsApp; nothing auto-sent. / صرف تیار ہے — دبائیں تو واٹس ایپ کھلے گا؛ خودکار نہیں بھیجا گیا۔' });
  }

  /* ---- Skills: job-estimate-builder + service-pricing ----
     Rates sirf owner ke; khali rate = "price to confirm", total mein nahi.
     Ontario consumer lines Pakistan par laagu nahi — yahan nahi lagayi. */
  if (p === '/api/quotes-builder' && req.method === 'POST') {
    if (!body.customer_name) return send(res, 400, { error: 'Customer name is required / گاہک کا نام لازم ہے' });
    const linesIn = Array.isArray(body.lines) ? body.lines : [];
    if (!linesIn.length) return send(res, 400, { error: 'Add at least one scope line / کم از کم ایک کام کی سطر شامل کریں' });
    const lines = linesIn.map((l, i) => {
      const rateMissing = l.rate === '' || l.rate === null || l.rate === undefined || !(+l.rate > 0);
      return { no: i + 1, desc: String(l.desc || ''), kind: ['labour', 'part', 'visit', 'addon', 'allowance'].includes(l.kind) ? l.kind : 'labour',
        qty: +l.qty > 0 ? +l.qty : 1, rate: rateMissing ? null : +l.rate,
        amount: rateMissing ? null : Math.round((+l.qty > 0 ? +l.qty : 1) * +l.rate),
        rate_missing: rateMissing };
    }).filter((l) => l.desc);
    if (!lines.length) return send(res, 400, { error: 'Write the work in each line / ہر سطر میں کام لکھیں' });
    const total = lines.reduce((a, l) => a + (l.amount || 0), 0);
    const missing = lines.filter((l) => l.rate_missing).length;
    const s = getSettings();
    let validUntil = String(body.valid_until || '');
    if (!validUntil && +s.estimate_validity_days > 0)
      validUntil = new Date(Date.now() + +s.estimate_validity_days * 864e5).toISOString().slice(0, 10);
    const deposit = body.deposit_amount !== undefined && body.deposit_amount !== '' ? +body.deposit_amount
      : (+s.estimate_deposit_percent > 0 && total > 0 ? Math.round(total * +s.estimate_deposit_percent / 100) : 0);
    const code = 'AE-QTE-' + new Date().getFullYear() + '-' + String(nextCounter('quotes')).padStart(4, '0');
    const row = { id: crypto.randomUUID(), code, customer_name: String(body.customer_name),
      mobile: String(body.mobile || ''), detail: lines.map((l) => l.no + '. ' + l.desc).join('\n'),
      amount: total, status: 'Pending', created_at: new Date().toISOString(), valid_until: validUntil };
    db.prepare(`INSERT INTO quotes (id,code,customer_name,mobile,detail,amount,status,created_at,valid_until,
      lines_json,exclusions,allowances,deposit_amount,payment_schedule,followup_note)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.code, row.customer_name, row.mobile,
      row.detail, row.amount, row.status, row.created_at, row.valid_until, JSON.stringify(lines),
      String(body.exclusions || ''), String(body.allowances || ''), deposit || 0,
      String(body.payment_schedule || ''), String(body.followup_note || ''));
    audit(user, 'quote_builder', code + ' lines=' + lines.length + ' missing_rates=' + missing);
    return send(res, 201, { item: { ...row, lines, exclusions: String(body.exclusions || ''),
      allowances: String(body.allowances || ''), deposit_amount: deposit || 0,
      payment_schedule: String(body.payment_schedule || ''), missing_rates: missing,
      change_order: 'Work outside this scope is priced and approved before it proceeds. / اس دائرے سے باہر کام کی قیمت پہلے طے اور منظور ہوگی، پھر کام ہوگا۔',
      warning: missing ? missing + ' line(s) have no rate — price to confirm, not included in total. / کچھ سطروں کا ریٹ نہیں — قیمت تصدیق باقی، کل میں شامل نہیں۔' : '' } });
  }
  if (p === '/api/quotes-builder' && req.method === 'GET') {
    const items = db.prepare('SELECT * FROM quotes WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 100').all()
      .map((q) => { let lines = []; try { lines = JSON.parse(q.lines_json || '[]'); } catch {}
        const ageDays = Math.floor((Date.now() - new Date(q.created_at)) / 864e5);
        return { ...q, lines, missing_rates: lines.filter((l) => l.rate_missing).length,
          age_days: ageDays, followup_due: q.status === 'Pending' && ageDays >= 3,
          expired: !!(q.valid_until && q.valid_until < new Date().toISOString().slice(0, 10) && q.status === 'Pending') }; });
    const rateCard = db.prepare('SELECT * FROM rate_card WHERE deleted_at IS NULL ORDER BY service').all();
    return send(res, 200, { items, rate_card: rateCard,
      rate_note: rateCard.length ? '' : 'Rate card is empty — enter owner rates first; estimates will show price to confirm. / ریٹ کارڈ خالی ہے — پہلے مالک کے ریٹ درج کریں؛ تخمینے میں قیمت تصدیق باقی آئے گا۔' });
  }
  const quoteWa = p.match(/^\/api\/quotes-builder\/([\w-]+)\/whatsapp$/);
  if (quoteWa && req.method === 'POST') {
    const q = db.prepare('SELECT * FROM quotes WHERE id=? AND deleted_at IS NULL').get(quoteWa[1]);
    if (!q) return send(res, 404, { error: 'Estimate not found / تخمینہ نہیں ملا' });
    let lines = []; try { lines = JSON.parse(q.lines_json || '[]'); } catch {}
    const missing = lines.filter((l) => l.rate_missing).length;
    const follow = body.kind === 'followup';
    const message = follow
      ? `Assalam-o-Alaikum ${q.customer_name}, Alfa Electronics estimate ${q.code} — any questions?${q.valid_until ? ' Valid until ' + q.valid_until + '.' : ''} / السلام علیکم، الفا الیکٹرونکس تخمینہ ${q.code} — کوئی سوال؟`
      : `Assalam-o-Alaikum ${q.customer_name}, Alfa Electronics estimate ${q.code}:\n${q.detail}\nTotal / کل Rs ${q.amount}${missing ? ' (some prices to confirm / کچھ قیمتیں تصدیق باقی)' : ''}${q.deposit_amount ? '\nAdvance / پیشگی Rs ' + q.deposit_amount : ''}${q.valid_until ? '\nValid until / آخری تاریخ ' + q.valid_until : ''}\nWork outside this scope is priced and approved before it proceeds. / اس دائرے سے باہر کام کی قیمت پہلے طے اور منظور ہوگی۔`;
    const digits = String(q.mobile || '').replace(/\D/g, '');
    let link = '';
    if (digits) {
      const intl = digits.startsWith('92') ? digits : (digits.startsWith('0') ? '92' + digits.slice(1) : digits);
      link = 'https://wa.me/' + intl + '?text=' + encodeURIComponent(message);
      db.prepare('INSERT INTO communication_log (id,channel,mobile,subject,message,status,by_username,at) VALUES (?,?,?,?,?,?,?,?)')
        .run(crypto.randomUUID(), 'WhatsApp', q.mobile, 'Estimate ' + q.code, message, 'Prepared', user.username, new Date().toISOString());
    }
    audit(user, 'quote_whatsapp', q.code);
    return send(res, 200, { message, link, note: 'Prepared only — nothing auto-sent. / صرف تیار ہے — خودکار نہیں بھیجا گیا۔' });
  }


  /* ---- Upgrade: purana same model/fault pehchan ---- */
  if (p === '/api/pcb-similar' && req.method === 'GET') {
    const brand = (url.searchParams.get('brand') || '').trim();
    const model = (url.searchParams.get('model') || '').trim();
    const fault = (url.searchParams.get('fault') || '').trim();
    const pats = searchPatterns(fault);
    const boards = db.prepare(`SELECT code,brand,model,item_type,fault,solution,estimate,charges,stage,received_at,delivered_at
      FROM pcb_boards WHERE deleted_at IS NULL
      AND (?='' OR lower(brand)=lower(?)) AND (?='' OR lower(model) LIKE lower(?))
      AND (solution<>'' OR charges>0 OR stage IN ('Ready','Delivered'))
      ORDER BY received_at DESC LIMIT 30`).all(brand, brand, model, '%' + model + '%')
      .filter((b) => !fault || pats.some((pt) => (b.fault + ' ' + (b.solution || '')).toLowerCase()
        .includes(pt.replace(/%/g, '')))).slice(0, 10)
      .map((b) => ({ ...b, days_taken: b.delivered_at
        ? Math.max(0, Math.round((new Date(b.delivered_at) - new Date(b.received_at)) / 864e5)) : null }));
    const library = db.prepare(`SELECT brand,model,board_no,error_code,fault,checking_steps,solution,safety_note,source_url,licence
      FROM fault_library WHERE deleted_at IS NULL AND (?='' OR lower(brand) LIKE lower(?))
      ORDER BY rowid DESC LIMIT 40`).all(brand, '%' + brand.split(' ')[0] + '%')
      .filter((f) => !fault || pats.some((pt) => (f.fault + ' ' + (f.error_code || '')).toLowerCase()
        .includes(pt.replace(/%/g, '')))).slice(0, 10);
    const charged = boards.filter((b) => +b.charges > 0);
    return send(res, 200, { boards, library,
      avg_charges: charged.length ? Math.round(charged.reduce((a, b) => a + +b.charges, 0) / charged.length) : null,
      note: 'Past shop records only — charges are history, not a fixed rate. / صرف پرانے دکان ریکارڈ — چارجز تاریخ ہیں، مقررہ ریٹ نہیں۔' });
  }

  /* ---- Upgrade: board photo annotation (nishan) ---- */
  if (p === '/api/photo-annotations' && req.method === 'GET') {
    const type = url.searchParams.get('photo_type') || '';
    const pid = url.searchParams.get('photo_id') || '';
    const list = db.prepare(`SELECT * FROM photo_annotations WHERE deleted_at IS NULL
      AND (?='' OR photo_type=?) AND (?='' OR photo_id=?) ORDER BY at`).all(type, type, pid, pid);
    return send(res, 200, { annotations: list });
  }
  if (p === '/api/photo-annotations' && req.method === 'POST') {
    const { photo_type, photo_id } = body;
    if (!['pcb', 'fault'].includes(photo_type) || !photo_id)
      return send(res, 400, { error: 'Photo type and photo are required / تصویر قسم اور تصویر لازم ہے' });
    const table = photo_type === 'pcb' ? 'pcb_photos' : 'fault_photos';
    if (!db.prepare(`SELECT id FROM ${table} WHERE id=? AND deleted_at IS NULL`).get(photo_id))
      return send(res, 404, { error: 'Photo not found / تصویر نہیں ملی' });
    const x = Math.min(100, Math.max(0, +body.x_percent || 0));
    const y = Math.min(100, Math.max(0, +body.y_percent || 0));
    if (!body.label && !body.voltage && !body.note)
      return send(res, 400, { error: 'Write a component, voltage or note / پرزہ، وولٹیج یا نوٹ لکھیں' });
    const row = { id: crypto.randomUUID(), photo_type, photo_id, x_percent: x, y_percent: y,
      label: String(body.label || ''), voltage: String(body.voltage || ''),
      note: String(body.note || ''), by_username: user.username, at: new Date().toISOString() };
    db.prepare(`INSERT INTO photo_annotations (id,photo_type,photo_id,x_percent,y_percent,label,voltage,note,by_username,at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.photo_type, row.photo_id, row.x_percent,
      row.y_percent, row.label, row.voltage, row.note, row.by_username, row.at);
    audit(user, 'photo_annotation', photo_type + ' ' + (row.label || row.voltage));
    return send(res, 201, { annotation: row });
  }
  const annDel = p.match(/^\/api\/photo-annotations\/([\w-]+)\/archive$/);
  if (annDel && req.method === 'POST') {
    const r = db.prepare('UPDATE photo_annotations SET deleted_at=? WHERE id=? AND deleted_at IS NULL')
      .run(new Date().toISOString(), annDel[1]);
    if (!r.changes) return send(res, 404, { error: 'Mark not found / نشان نہیں ملا' });
    audit(user, 'photo_annotation_archive', annDel[1]);
    return send(res, 200, { ok: true });
  }

  /* ---- Upgrade: field board (free/busy), old-part reminder, repeat alert ---- */
  if (p === '/api/field-board' && req.method === 'GET') {
    const techs = db.prepare(`SELECT id,name,username,whatsapp,worker_type,skills FROM users
      WHERE deleted_at IS NULL AND role='technician' ORDER BY name`).all();
    const board = techs.map((t) => {
      const jobs = db.prepare(`SELECT code,customer_name,item,area,status,created_at,arrived_at
        FROM complaints WHERE deleted_at IS NULL AND assigned_to=? AND status<>'Done'
        ORDER BY coalesce(nullif(area,''),'~'), created_at`).all(t.id);
      return { ...t, open_jobs: jobs.length, jobs,
        state: jobs.some((j) => j.status === 'Working') ? 'Working' : (jobs.length ? 'Assigned' : 'Free') };
    });
    const oldPart = db.prepare(`SELECT code,customer_name,mobile,item,technician,old_part_returned,completed_at,status
      FROM complaints WHERE deleted_at IS NULL AND old_part_returned LIKE 'No%'
      ORDER BY created_at DESC LIMIT 30`).all();
    const repeats = db.prepare(`SELECT code,customer_name,mobile,item,fault,technician,repeat_of,status,created_at
      FROM complaints WHERE deleted_at IS NULL AND repeat_of<>'' AND status<>'Done'
      ORDER BY created_at DESC LIMIT 30`).all();
    return send(res, 200, { technicians: board, old_part_pending: oldPart, repeat_open: repeats,
      unassigned: db.prepare(`SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL
        AND status<>'Done' AND (assigned_to IS NULL OR assigned_to='')`).get().c });
  }

  /* ---- Upgrade: gas cylinder balance + moves ---- */
  if (p === '/api/gas-summary' && req.method === 'GET') {
    const rows = db.prepare('SELECT * FROM gas_cylinders WHERE deleted_at IS NULL ORDER BY code').all()
      .map((c) => {
        const tare = +c.tare_weight_kg || 0;
        const current = +c.current_weight_kg || +c.weight_kg || 0;
        const gasLeft = tare > 0 && current > 0 ? Math.max(0, Math.round((current - tare) * 100) / 100) : null;
        const moves = db.prepare('SELECT * FROM gas_moves WHERE cylinder_id=? AND deleted_at IS NULL ORDER BY at DESC LIMIT 10').all(c.id);
        return { ...c, gas_left_kg: gasLeft, moves,
          refill_due: gasLeft != null && +c.capacity_kg > 0 && gasLeft <= +c.capacity_kg * 0.15 };
      });
    return send(res, 200, { cylinders: rows,
      note: 'Gas left = current weight − empty (tare) weight. Enter both weights. / بچی گیس = موجودہ وزن − خالی وزن۔ دونوں وزن درج کریں۔' });
  }
  const gasMove = p.match(/^\/api\/gas-cylinders\/([\w-]+)\/move$/);
  if (gasMove && req.method === 'POST') {
    const c = db.prepare('SELECT * FROM gas_cylinders WHERE id=? AND deleted_at IS NULL').get(gasMove[1]);
    if (!c) return send(res, 404, { error: 'Cylinder not found / سلنڈر نہیں ملا' });
    const kind = ['use', 'refill', 'return', 'issue'].includes(body.kind) ? body.kind : 'use';
    const before = +c.current_weight_kg || +c.weight_kg || 0;
    const after = body.weight_after_kg !== undefined && body.weight_after_kg !== ''
      ? +body.weight_after_kg : before;
    if (!(after >= 0)) return send(res, 400, { error: 'Weight cannot be negative / وزن منفی نہیں ہو سکتا' });
    const qty = Math.round(Math.abs(after - before) * 100) / 100;
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO gas_moves (id,cylinder_id,kind,weight_before_kg,weight_after_kg,qty_kg,complaint_code,by_username,note,at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(crypto.randomUUID(), c.id, kind, before, after, qty,
      String(body.complaint_code || ''), user.username, String(body.note || ''), now);
    db.prepare(`UPDATE gas_cylinders SET current_weight_kg=?, weight_kg=?,
      refill_date=CASE WHEN ?='refill' THEN ? ELSE refill_date END,
      status=CASE WHEN ?='refill' THEN 'Full' WHEN ?='return' THEN 'At Shop' ELSE status END,
      held_by=CASE WHEN ?='return' THEN '' WHEN ?<>'' THEN ? ELSE held_by END WHERE id=?`)
      .run(after, after, kind, now.slice(0, 10), kind, kind, kind,
        String(body.held_by || ''), String(body.held_by || ''), c.id);
    audit(user, 'gas_move', c.code + ' ' + kind + ' ' + qty + 'kg');
    return send(res, 201, { ok: true, cylinder: db.prepare('SELECT * FROM gas_cylinders WHERE id=?').get(c.id), qty_kg: qty });
  }

  /* ---- Upgrade: stock — vendor-wise order, dead stock, price history ---- */
  if (p === '/api/stock-upgrade' && req.method === 'GET') {
    const days = Math.min(365, Math.max(7, +url.searchParams.get('dead_days') || 90));
    const low = db.prepare(`SELECT code,name,brand,stock,reorder_level,purchase_rate,unit,shelf,vendor_name
      FROM parts WHERE deleted_at IS NULL AND stock<=reorder_level ORDER BY vendor_name, stock`).all()
      .map((x) => ({ ...x, order_qty: Math.max(1, Math.ceil((+x.reorder_level || 0) * 2 - (+x.stock || 0))) }));
    const byVendor = {};
    for (const x of low) { const v = x.vendor_name || ''; (byVendor[v] = byVendor[v] || []).push(x); }
    const vendorOrders = Object.entries(byVendor).map(([name, items]) => {
      const v = name ? db.prepare('SELECT name,mobile,whatsapp,city FROM vendors WHERE deleted_at IS NULL AND lower(name)=lower(?)').get(name) : null;
      const lines = items.map((x, i) => (i + 1) + '. ' + x.name + (x.brand ? ' (' + x.brand + ')' : '')
        + ' — qty / مقدار ' + x.order_qty + (x.unit ? ' ' + x.unit : '') + ' [' + x.code + ']');
      return { vendor_name: name, vendor: v || null, items,
        message: 'Assalam-o-Alaikum, Alfa Electronics order / آرڈر:\n' + lines.join('\n')
          + '\nPlease confirm rate and delivery. / براہ کرم ریٹ اور ترسیل کی تصدیق کریں۔' };
    });
    const dead = db.prepare(`SELECT p.code,p.name,p.brand,p.stock,p.purchase_rate,p.sale_rate,p.created_at,
        (SELECT MAX(at) FROM stock_moves WHERE part_id=p.id AND qty<0) last_sold_at
      FROM parts p WHERE p.deleted_at IS NULL AND p.stock>0
      AND NOT EXISTS (SELECT 1 FROM stock_moves m WHERE m.part_id=p.id AND m.qty<0
        AND julianday('now')-julianday(m.at)<=?)
      ORDER BY p.stock DESC LIMIT 50`).all(days)
      .map((x) => ({ ...x, stuck_value: Math.round((+x.stock || 0) * (+x.purchase_rate || 0)) }));
    return send(res, 200, { low_stock: low, vendor_orders: vendorOrders,
      dead_stock: dead, dead_days: days,
      dead_stock_value: dead.reduce((a, x) => a + x.stuck_value, 0) });
  }
  const priceHist = p.match(/^\/api\/parts\/([\w-]+)\/price-history$/);
  if (priceHist && req.method === 'GET') {
    const part = db.prepare('SELECT id,code,name,purchase_rate,sale_rate FROM parts WHERE id=? AND deleted_at IS NULL').get(priceHist[1]);
    if (!part) return send(res, 404, { error: 'Part not found / پارٹ نہیں ملا' });
    return send(res, 200, { part, history: db.prepare(
      'SELECT * FROM part_price_history WHERE part_id=? ORDER BY at DESC LIMIT 50').all(part.id) });
  }

  /* ---- Upgrade: bulk barcode labels data ---- */
  if (p === '/api/labels' && req.method === 'GET') {
    const type = url.searchParams.get('type') || 'parts';
    if (type === 'boards') return send(res, 200, { type, labels: db.prepare(
      `SELECT code,customer_name AS title,item_type AS sub FROM pcb_boards
       WHERE deleted_at IS NULL AND stage<>'Delivered' ORDER BY received_at DESC LIMIT 200`).all() });
    if (type === 'coolers') return send(res, 200, { type, labels: db.prepare(
      `SELECT serial AS code,customer_name AS title,brand||' '||model AS sub FROM cooler_sales
       WHERE deleted_at IS NULL ORDER BY rowid DESC LIMIT 200`).all() });
    return send(res, 200, { type: 'parts', labels: db.prepare(
      `SELECT code,name AS title,brand AS sub,sale_rate,stock,shelf FROM parts
       WHERE deleted_at IS NULL ORDER BY name LIMIT 500`).all() });
  }

  /* ---- Upgrade: udhaar / qist aging ---- */
  if (p === '/api/aging' && req.method === 'GET') {
    const today = new Date().toISOString().slice(0, 10);
    const bucket = (d) => d <= 7 ? '0-7' : d <= 30 ? '8-30' : d <= 60 ? '31-60' : '60+';
    const rows = [];
    for (const i of db.prepare(`SELECT code,customer_name,mobile,total,paid,created_at FROM invoices
        WHERE deleted_at IS NULL AND total>paid`).all()) {
      const days = Math.max(0, Math.floor((Date.now() - new Date(i.created_at)) / 864e5));
      rows.push({ kind: 'Invoice / رسید', code: i.code, customer_name: i.customer_name, mobile: i.mobile,
        balance: (+i.total || 0) - (+i.paid || 0), since: String(i.created_at || '').slice(0, 10), days, bucket: bucket(days) });
    }
    for (const b of db.prepare(`SELECT code,customer_name,mobile,charges,paid,received_at FROM pcb_boards
        WHERE deleted_at IS NULL AND coalesce(charges,0)>coalesce(paid,0)`).all()) {
      const days = Math.max(0, Math.floor((Date.now() - new Date(b.received_at)) / 864e5));
      rows.push({ kind: 'PCB Board / بورڈ', code: b.code, customer_name: b.customer_name, mobile: b.mobile,
        balance: (+b.charges || 0) - (+b.paid || 0), since: String(b.received_at || '').slice(0, 10), days, bucket: bucket(days) });
    }
    for (const s of db.prepare('SELECT serial,customer_name,mobile,sale_date,installments_json FROM cooler_sales WHERE deleted_at IS NULL').all())
      for (const ins of JSON.parse(s.installments_json || '[]')) {
        if (ins.paid) continue;
        const due = new Date(s.sale_date); due.setMonth(due.getMonth() + (ins.due_months || 0));
        const dueStr = due.toISOString().slice(0, 10);
        if (dueStr > today) continue;
        const days = Math.max(0, Math.floor((Date.now() - due) / 864e5));
        rows.push({ kind: 'Installment / قسط', code: s.serial + ' #' + ins.n, customer_name: s.customer_name,
          mobile: s.mobile, balance: +ins.amount || 0, since: dueStr, days, bucket: bucket(days) });
      }
    rows.sort((a, b) => b.days - a.days);
    const buckets = {};
    for (const r of rows) { buckets[r.bucket] = buckets[r.bucket] || { count: 0, amount: 0 };
      buckets[r.bucket].count++; buckets[r.bucket].amount += r.balance; }
    return send(res, 200, { rows: rows.slice(0, 200), buckets,
      total_due: rows.reduce((a, r) => a + r.balance, 0) });
  }

  /* ---- Upgrade: commission settlement slip data ---- */
  if (p === '/api/commission-settlement' && req.method === 'GET') {
    const month = /^\d{4}-\d{2}$/.test(url.searchParams.get('month') || '')
      ? url.searchParams.get('month') : new Date().toISOString().slice(0, 7);
    let users = db.prepare(`SELECT id,name,username,whatsapp,worker_type,commission_percent
      FROM users WHERE deleted_at IS NULL AND role='technician' ORDER BY name`).all();
    if (user.role === 'technician') users = users.filter((u) => u.id === user.id);
    const slips = users.map((u) => {
      const jobs = db.prepare(`SELECT code,customer_name,item,charges,commission_percent,commission_amount,
          cash_collected,cash_deposited,completed_at,created_at FROM complaints
        WHERE deleted_at IS NULL AND assigned_to=? AND status='Done'
        AND substr(coalesce(completed_at,created_at),1,7)=? ORDER BY completed_at`).all(u.id, month);
      const helperJobs = db.prepare(`SELECT code,charges,helper_commission_amount FROM complaints
        WHERE deleted_at IS NULL AND helper_id=? AND status='Done'
        AND substr(coalesce(completed_at,created_at),1,7)=?`).all(u.id, month);
      const commission = jobs.reduce((a, j) => a + (+j.commission_amount || 0), 0);
      const helperCommission = helperJobs.reduce((a, j) => a + (+j.helper_commission_amount || 0), 0);
      const cashBalance = db.prepare(`SELECT coalesce(SUM(cash_collected-cash_deposited),0) c
        FROM complaints WHERE deleted_at IS NULL AND assigned_to=?`).get(u.id).c;
      return { user: u, month, jobs, helper_jobs: helperJobs,
        jobs_done: jobs.length, charges_total: jobs.reduce((a, j) => a + (+j.charges || 0), 0),
        commission, helper_commission: helperCommission,
        total_commission: commission + helperCommission, cash_balance: cashBalance,
        rate_set: u.commission_percent != null };
    });
    return send(res, 200, { month, slips });
  }

  /* ---- Upgrade: customer follow-up ---- */
  if (p === '/api/followup' && req.method === 'GET') {
    const in30 = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
    const all = (sql, ...a) => { try { return db.prepare(sql).all(...a); } catch { return []; } };
    const serviceDue = all(`SELECT code,customer_name,mobile,item,next_service_date FROM complaints
      WHERE deleted_at IS NULL AND next_service_date<>'' AND next_service_date<=?
      ORDER BY next_service_date LIMIT 50`, in30);
    const warrantyEnding = [];
    for (const sl of all('SELECT serial,customer_name,mobile,sale_date,warranty_motor_months,warranty_body_months FROM cooler_sales WHERE deleted_at IS NULL')) {
      const months = Math.max(+sl.warranty_motor_months || 0, +sl.warranty_body_months || 0);
      if (!months || !sl.sale_date) continue;
      const exp = new Date(sl.sale_date); exp.setMonth(exp.getMonth() + months);
      const expStr = exp.toISOString().slice(0, 10);
      if (expStr <= in30) warrantyEnding.push({ serial: sl.serial, customer_name: sl.customer_name,
        mobile: sl.mobile, expiry: expStr, expired: expStr < new Date().toISOString().slice(0, 10) });
    }
    const st = getSettings();
    const boardWarranty = [];
    if (+st.pcb_warranty_days > 0)
      for (const b of all(`SELECT code,customer_name,mobile,delivered_at FROM pcb_boards
          WHERE deleted_at IS NULL AND delivered_at IS NOT NULL ORDER BY delivered_at DESC LIMIT 200`)) {
        const exp = new Date(b.delivered_at); exp.setDate(exp.getDate() + (+st.pcb_warranty_days));
        const expStr = exp.toISOString().slice(0, 10);
        if (expStr <= in30 && expStr >= new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10))
          boardWarranty.push({ ...b, expiry: expStr });
      }
    return send(res, 200, { service_due: serviceDue, warranty_ending: warrantyEnding,
      board_warranty_ending: boardWarranty,
      amc_expiring: all(`SELECT code,customer_name,mobile,item,end_date FROM amc
        WHERE deleted_at IS NULL AND status='Active' AND end_date<=? ORDER BY end_date LIMIT 50`, in30),
      ready_not_collected: all(`SELECT code,customer_name,mobile,item_type,brand,ready_at,received_at,
          CAST(julianday('now')-julianday(coalesce(ready_at,received_at)) AS INTEGER) days
        FROM pcb_boards WHERE deleted_at IS NULL AND stage='Ready' ORDER BY received_at LIMIT 50`),
      warranty_claims_open: all(`SELECT code,serial,customer_name,mobile,fault,status,created_at
        FROM warranty_claims WHERE deleted_at IS NULL AND status<>'Done' ORDER BY created_at LIMIT 50`) });
  }

  /* ---- Upgrade: backup health + restore drill ---- */
  if (p === '/api/backup-health' && req.method === 'GET') {
    if (user.role !== 'owner' && user.role !== 'admin')
      return roleDeny('Only owner/admin can see backup health / صرف مالک/ایڈمن بیک اپ حالت دیکھ سکتا ہے');
    return send(res, 200, { ...store.backupHealth(),
      second_path_set: !!String(getSettings().backup_second_path || '').trim() });
  }
  if (p === '/api/backup-drill' && req.method === 'POST') {
    if (user.role !== 'owner' && user.role !== 'admin')
      return roleDeny('Only owner/admin can run a restore drill / صرف مالک/ایڈمن بحالی جانچ چلا سکتا ہے');
    try { const d = store.restoreDrill(); audit(user, 'backup_drill', d.integrity);
      return send(res, 200, { drill: d }); }
    catch (e) { return send(res, 400, { error: 'Restore drill failed: ' + e.message + ' / بحالی جانچ ناکام' }); }
  }

  /* ---- Upgrade: owner monthly report + CSV ---- */
  const monthlyReport = (month) => {
    const one = (sql, ...a) => { try { return db.prepare(sql).get(...a).c || 0; } catch { return 0; } };
    const income = one('SELECT coalesce(SUM(amount),0) c FROM payments WHERE deleted_at IS NULL AND substr(at,1,7)=?', month)
      + one('SELECT coalesce(SUM(paid),0) c FROM cooler_sales WHERE deleted_at IS NULL AND substr(sale_date,1,7)=?', month);
    const expenses = one('SELECT coalesce(SUM(amount),0) c FROM expenses WHERE deleted_at IS NULL AND substr(at,1,7)=?', month);
    const purchases = one('SELECT coalesce(SUM(amount),0) c FROM purchases WHERE deleted_at IS NULL AND substr(at,1,7)=?', month);
    const payroll = one('SELECT coalesce(SUM(paid),0) c FROM payroll WHERE deleted_at IS NULL AND month=?', month);
    const payouts = one('SELECT coalesce(SUM(amount),0) c FROM payouts WHERE deleted_at IS NULL AND substr(at,1,7)=?', month);
    return { month, income, expenses, purchases, payroll_paid: payroll, payouts,
      net: income - expenses - purchases - payroll - payouts,
      boards_received: one('SELECT COUNT(*) c FROM pcb_boards WHERE deleted_at IS NULL AND substr(received_at,1,7)=?', month),
      boards_delivered: one("SELECT COUNT(*) c FROM pcb_boards WHERE deleted_at IS NULL AND stage='Delivered' AND substr(coalesce(delivered_at,''),1,7)=?", month),
      board_charges: one("SELECT coalesce(SUM(charges),0) c FROM pcb_boards WHERE deleted_at IS NULL AND stage='Delivered' AND substr(coalesce(delivered_at,''),1,7)=?", month),
      complaints_new: one('SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL AND substr(created_at,1,7)=?', month),
      complaints_done: one("SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL AND status='Done' AND substr(coalesce(completed_at,''),1,7)=?", month),
      field_charges: one("SELECT coalesce(SUM(charges),0) c FROM complaints WHERE deleted_at IS NULL AND status='Done' AND substr(coalesce(completed_at,''),1,7)=?", month),
      commission_total: one("SELECT coalesce(SUM(coalesce(commission_amount,0)+coalesce(helper_commission_amount,0)),0) c FROM complaints WHERE deleted_at IS NULL AND status='Done' AND substr(coalesce(completed_at,''),1,7)=?", month),
      cooler_sales: one('SELECT COUNT(*) c FROM cooler_sales WHERE deleted_at IS NULL AND substr(sale_date,1,7)=?', month),
      cooler_sales_amount: one('SELECT coalesce(SUM(price),0) c FROM cooler_sales WHERE deleted_at IS NULL AND substr(sale_date,1,7)=?', month),
      new_customers: one('SELECT COUNT(*) c FROM customers WHERE deleted_at IS NULL AND substr(created_at,1,7)=?', month),
      warranty_claims: one('SELECT COUNT(*) c FROM warranty_claims WHERE deleted_at IS NULL AND substr(created_at,1,7)=?', month),
      gas_used_kg: (() => { try { return Math.round((db.prepare(
        "SELECT coalesce(SUM(qty_kg),0) c FROM gas_moves WHERE deleted_at IS NULL AND kind='use' AND substr(at,1,7)=?")
        .get(month).c || 0) * 100) / 100; } catch { return 0; } })() };
  };
  if (p === '/api/monthly-report' && req.method === 'GET') {
    const month = /^\d{4}-\d{2}$/.test(url.searchParams.get('month') || '')
      ? url.searchParams.get('month') : new Date().toISOString().slice(0, 7);
    return send(res, 200, { report: monthlyReport(month), business: getSettings().business_name });
  }
  if (p === '/api/export/monthly.csv' && req.method === 'GET') {
    const month = /^\d{4}-\d{2}$/.test(url.searchParams.get('month') || '')
      ? url.searchParams.get('month') : new Date().toISOString().slice(0, 7);
    const r = monthlyReport(month);
    audit(user, 'export', 'monthly-' + month + '.csv');
    return sendCsv(res, 'alfa-monthly-' + month + '.csv',
      [['Alfa Electronics Monthly Report / ماہانہ رپورٹ', month],
       ...Object.entries(r).filter(([k]) => k !== 'month').map(([k, v]) => [k, v])]);
  }

  /* ---- Upgrade: donor part use ---- */
  const donorUse = p.match(/^\/api\/donor-parts\/([\w-]+)\/use$/);
  if (donorUse && req.method === 'POST') {
    const d = db.prepare('SELECT * FROM donor_parts WHERE id=? AND deleted_at IS NULL').get(donorUse[1]);
    if (!d) return send(res, 404, { error: 'Donor part not found / عطیہ پارٹ نہیں ملا' });
    const qty = +body.qty || 1;
    if ((+d.qty || 0) < qty) return send(res, 400, { error: 'Not enough donor quantity / عطیہ مقدار کم ہے' });
    const left = (+d.qty || 0) - qty;
    db.prepare('UPDATE donor_parts SET qty=?, status=?, used_in_board_code=? WHERE id=?')
      .run(left, left > 0 ? 'Available' : 'Used', String(body.used_in_board_code || d.used_in_board_code || ''), d.id);
    audit(user, 'donor_part_use', d.part_name + ' x' + qty + ' -> ' + (body.used_in_board_code || ''));
    return send(res, 200, { item: db.prepare('SELECT * FROM donor_parts WHERE id=?').get(d.id) });
  }


  /* ---- Service Center full module 2026-12-15 ---- */
  const SC_STATUSES = ['Sent','Accepted','Working','Ready','Returned','Closed'];
  const SC_STATUS_UR = { Sent:'بھیج دیا گیا', Accepted:'قبول ہو گیا', Working:'کام جاری ہے',
    Ready:'تیار ہے', Returned:'واپس مل گیا', Closed:'بند ہو گیا' };
  const scDays = (from, to) => from ? Math.max(0, Math.floor(((to ? new Date(to) : new Date()) - new Date(from)) / 864e5)) : 0;
  const scJobOut = (j) => {
    const pays = db.prepare('SELECT * FROM sc_payments WHERE job_id=? AND deleted_at IS NULL ORDER BY at').all(j.id);
    const paidCenter = pays.filter((x) => x.direction === 'to_center').reduce((a, x) => a + (+x.amount || 0), 0);
    const collected = pays.filter((x) => x.direction === 'from_customer').reduce((a, x) => a + (+x.amount || 0), 0);
    const today = new Date().toISOString().slice(0, 10);
    const open = !['Returned','Closed'].includes(j.status);
    let history = []; try { history = JSON.parse(j.history_json || '[]'); } catch {}
    const out = { ...j, history, history_json: undefined, payments: pays,
      days: scDays(j.forward_date, j.returned_date || null),
      overdue: open && !!j.expected_date && j.expected_date < today,
      ready_not_returned: j.status === 'Ready',
      paid_to_center: paidCenter, customer_collected: collected,
      balance_to_center: (+j.center_fee || 0) - paidCenter };
    if (user.role === 'technician') {
      delete out.center_fee; delete out.paid_to_center; delete out.customer_collected;
      delete out.balance_to_center; out.payments = [];
    }
    return out;
  };
  const scLogCustomer = (j, subject) => {
    if (!j.mobile) return;
    const center = db.prepare('SELECT name,brand FROM service_centers WHERE id=?').get(j.center_id);
    const msg = 'Assalam-o-Alaikum ' + (j.customer_name || '') + ', Alfa Electronics: your ' +
      (j.item || 'item') + ' (' + (j.source_code || j.code) + ') service center status / سروس سینٹر حالت: ' +
      j.status + ' / ' + (SC_STATUS_UR[j.status] || '') +
      (center ? ' — ' + center.name + (center.brand ? ' (' + center.brand + ')' : '') : '') +
      (j.expected_date ? '. Expected / متوقع تاریخ: ' + j.expected_date : '') + '. Thank you / شکریہ۔';
    db.prepare('INSERT INTO communication_log (id,channel,mobile,subject,message,status,by_username,at) VALUES (?,?,?,?,?,?,?,?)')
      .run(crypto.randomUUID(), 'WhatsApp', j.mobile, subject + ' ' + j.code, msg, 'Prepared', user.username, new Date().toISOString());
  };
  if (p === '/api/service-centers-board' && req.method === 'GET') {
    const q = (url.searchParams.get('q') || '').toLowerCase();
    const brand = (url.searchParams.get('brand') || '').toLowerCase();
    const city = (url.searchParams.get('city') || '').toLowerCase();
    const status = url.searchParams.get('status') || '';
    const filter = url.searchParams.get('filter') || '';
    let centers = db.prepare('SELECT * FROM service_centers WHERE deleted_at IS NULL ORDER BY brand,name').all();
    let jobs = db.prepare(`SELECT j.*, sc.name center_name, sc.brand center_brand, sc.city center_city,
        sc.mobile center_mobile, sc.whatsapp center_whatsapp, sc.address center_address
      FROM sc_jobs j JOIN service_centers sc ON sc.id=j.center_id
      WHERE j.deleted_at IS NULL AND sc.deleted_at IS NULL ORDER BY j.forward_date DESC, j.rowid DESC`).all()
      .map(scJobOut);
    if (q) jobs = jobs.filter((j) => (j.code+' '+j.source_code+' '+j.customer_name+' '+j.mobile+' '+j.item+' '+j.brand+' '+j.center_name+' '+j.reference_no).toLowerCase().includes(q));
    if (brand) jobs = jobs.filter((j) => (j.center_brand || '').toLowerCase().includes(brand) || (j.brand || '').toLowerCase().includes(brand));
    if (city) jobs = jobs.filter((j) => (j.center_city || '').toLowerCase().includes(city));
    if (status) jobs = jobs.filter((j) => j.status === status);
    if (filter === 'pending') jobs = jobs.filter((j) => !['Returned','Closed'].includes(j.status));
    if (filter === 'overdue') jobs = jobs.filter((j) => j.overdue || j.ready_not_returned);
    centers = centers.filter((c) => (!q || (c.name+' '+c.brand+' '+c.city+' '+c.mobile).toLowerCase().includes(q))
      && (!brand || (c.brand || '').toLowerCase().includes(brand))
      && (!city || (c.city || '').toLowerCase().includes(city)))
      .map((c) => {
        const mine = db.prepare('SELECT * FROM sc_jobs WHERE center_id=? AND deleted_at IS NULL').all(c.id).map(scJobOut);
        const done = mine.filter((j) => j.returned_date);
        const out = { ...c,
          pending: mine.filter((j) => !['Returned','Closed'].includes(j.status)).length,
          overdue: mine.filter((j) => j.overdue).length,
          ready_not_returned: mine.filter((j) => j.ready_not_returned).length,
          total_jobs: mine.length,
          avg_days: done.length ? Math.round(done.reduce((a, j) => a + j.days, 0) / done.length * 10) / 10 : null,
          claims_approved: mine.filter((j) => j.source_type === 'warranty' && j.approval === 'Approved').length,
          claims_rejected: mine.filter((j) => j.source_type === 'warranty' && j.approval === 'Rejected').length,
          center_fees: mine.reduce((a, j) => a + (+j.center_fee || 0), 0),
          paid_to_center: mine.reduce((a, j) => a + (j.paid_to_center || 0), 0),
          customer_collected: mine.reduce((a, j) => a + (j.customer_collected || 0), 0) };
        out.balance_to_center = out.center_fees - out.paid_to_center;
        if (user.role === 'technician') {
          delete out.center_fees; delete out.paid_to_center;
          delete out.customer_collected; delete out.balance_to_center;
        }
        return out;
      });
    const allJobs = db.prepare('SELECT * FROM sc_jobs WHERE deleted_at IS NULL').all().map(scJobOut);
    const report = { centers: centers.length, jobs_total: allJobs.length,
      pending: allJobs.filter((j) => !['Returned','Closed'].includes(j.status)).length,
      overdue: allJobs.filter((j) => j.overdue).length,
      ready_not_returned: allJobs.filter((j) => j.ready_not_returned).length,
      claims_approved: allJobs.filter((j) => j.source_type === 'warranty' && j.approval === 'Approved').length,
      claims_rejected: allJobs.filter((j) => j.source_type === 'warranty' && j.approval === 'Rejected').length,
      avg_days: (() => { const d = allJobs.filter((j) => j.returned_date);
        return d.length ? Math.round(d.reduce((a, j) => a + j.days, 0) / d.length * 10) / 10 : null; })() };
    if (user.role !== 'technician') {
      report.center_fees = allJobs.reduce((a, j) => a + (+j.center_fee || 0), 0);
      report.paid_to_center = allJobs.reduce((a, j) => a + (j.paid_to_center || 0), 0);
      report.customer_collected = allJobs.reduce((a, j) => a + (j.customer_collected || 0), 0);
      report.balance_to_center = report.center_fees - report.paid_to_center;
    }
    /* Forward form ke liye khule record */
    const sources = {
      complaints: db.prepare(`SELECT id,code,customer_name,mobile,item,brand,model,fault FROM complaints
        WHERE deleted_at IS NULL AND status<>'Done' ORDER BY rowid DESC LIMIT 100`).all(),
      warranty: db.prepare(`SELECT id,code,customer_name,mobile,serial,fault FROM warranty_claims
        WHERE deleted_at IS NULL AND status<>'Done' ORDER BY rowid DESC LIMIT 100`).all(),
      pcb: db.prepare(`SELECT id,code,customer_name,mobile,item_type item,brand,model,fault FROM pcb_boards
        WHERE deleted_at IS NULL AND stage<>'Delivered' ORDER BY rowid DESC LIMIT 100`).all() };
    return send(res, 200, { centers, jobs: jobs.slice(0, 300), report, sources,
      statuses: SC_STATUSES, status_ur: SC_STATUS_UR });
  }
  if (p === '/api/sc-jobs' && req.method === 'POST') {
    const center = db.prepare('SELECT * FROM service_centers WHERE id=? AND deleted_at IS NULL').get(body.center_id || '');
    if (!center) return send(res, 400, { error: 'Select a service center first / پہلے سروس سینٹر چنیں' });
    const type = ['complaint','warranty','pcb','manual'].includes(body.source_type) ? body.source_type : 'manual';
    let src = null;
    if (type !== 'manual' && body.source_id) {
      const table = { complaint:'complaints', warranty:'warranty_claims', pcb:'pcb_boards' }[type];
      src = db.prepare(`SELECT * FROM ${table} WHERE id=? AND deleted_at IS NULL`).get(body.source_id);
      if (!src) return send(res, 404, { error: 'Linked record not found / منسلک ریکارڈ نہیں ملا' });
    }
    const fee = body.center_fee === '' || body.center_fee == null ? 0 : +body.center_fee;
    if (!(fee >= 0)) return send(res, 400, { error: 'Fee cannot be negative / فیس منفی نہیں ہو سکتی' });
    const dateOk = (d) => !d || /^\d{4}-\d{2}-\d{2}$/.test(d);
    if (!dateOk(body.forward_date) || !dateOk(body.expected_date))
      return send(res, 400, { error: 'Date must be YYYY-MM-DD / تاریخ درست لکھیں' });
    const now = new Date().toISOString();
    const j = { id: crypto.randomUUID(),
      code: 'AE-SCJ-' + new Date().getFullYear() + '-' + String(nextCounter('sc_jobs')).padStart(4, '0'),
      center_id: center.id, source_type: type, source_id: src ? src.id : '',
      source_code: src ? (src.code || src.serial || '') : String(body.source_code || ''),
      customer_name: String(body.customer_name || (src && src.customer_name) || ''),
      mobile: String(body.mobile || (src && src.mobile) || ''),
      item: String(body.item || (src && (src.item || src.item_type)) || (type === 'warranty' && src ? 'Warranty ' + (src.serial || '') : '')),
      brand: String(body.brand || (src && src.brand) || center.brand || ''),
      model: String(body.model || (src && src.model) || ''),
      fault: String(body.fault || (src && src.fault) || ''),
      status: SC_STATUSES.includes(body.status) ? body.status : 'Sent',
      forward_date: body.forward_date || now.slice(0, 10),
      expected_date: body.expected_date || '', returned_date: '',
      reference_no: String(body.reference_no || ''),
      approval: ['Pending','Approved','Rejected'].includes(body.approval) ? body.approval : (type === 'warranty' ? 'Pending' : ''),
      part_received: String(body.part_received || ''), note: String(body.note || ''),
      center_fee: fee, created_at: now };
    j.history_json = JSON.stringify([{ status: j.status, at: now, by: user.username, note: 'Forwarded / بھیجا گیا' }]);
    const keys = Object.keys(j);
    db.prepare(`INSERT INTO sc_jobs (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
      .run(...keys.map((k) => j[k]));
    scLogCustomer(j, 'Service center forward');
    audit(user, 'sc_job_forward', j.code + ' ' + j.source_code + ' -> ' + center.name);
    return send(res, 201, { item: scJobOut(db.prepare('SELECT * FROM sc_jobs WHERE id=?').get(j.id)) });
  }
  const scStatus = p.match(/^\/api\/sc-jobs\/([\w-]+)\/status$/);
  if (scStatus && req.method === 'POST') {
    const j = db.prepare('SELECT * FROM sc_jobs WHERE id=? AND deleted_at IS NULL').get(scStatus[1]);
    if (!j) return send(res, 404, { error: 'Service center job not found / سروس سینٹر کام نہیں ملا' });
    if (body.status && !SC_STATUSES.includes(body.status))
      return send(res, 400, { error: 'Invalid status / حالت غلط ہے' });
    if (body.approval && !['Pending','Approved','Rejected',''].includes(body.approval))
      return send(res, 400, { error: 'Invalid approval / منظوری حالت غلط ہے' });
    const fee = body.center_fee === '' || body.center_fee == null ? j.center_fee : +body.center_fee;
    if (!(fee >= 0)) return send(res, 400, { error: 'Fee cannot be negative / فیس منفی نہیں ہو سکتی' });
    const status = body.status || j.status;
    const returned = body.returned_date || (['Returned','Closed'].includes(status)
      ? (j.returned_date || new Date().toISOString().slice(0, 10)) : j.returned_date);
    const history = JSON.parse(j.history_json || '[]');
    history.push({ status, at: new Date().toISOString(), by: user.username, note: String(body.note || '') });
    db.prepare(`UPDATE sc_jobs SET status=?, expected_date=?, returned_date=?, reference_no=?,
        approval=?, part_received=?, note=?, center_fee=?, history_json=? WHERE id=?`)
      .run(status, body.expected_date ?? j.expected_date, returned,
        body.reference_no ?? j.reference_no, body.approval ?? j.approval,
        body.part_received ?? j.part_received, body.note ?? j.note, fee,
        JSON.stringify(history), j.id);
    const fresh = db.prepare('SELECT * FROM sc_jobs WHERE id=?').get(j.id);
    scLogCustomer(fresh, 'Service center status');
    audit(user, 'sc_job_status', j.code + ' -> ' + status);
    return send(res, 200, { item: scJobOut(fresh) });
  }
  const scPay = p.match(/^\/api\/sc-jobs\/([\w-]+)\/payment$/);
  if (scPay && req.method === 'POST') {
    const j = db.prepare('SELECT * FROM sc_jobs WHERE id=? AND deleted_at IS NULL').get(scPay[1]);
    if (!j) return send(res, 404, { error: 'Service center job not found / سروس سینٹر کام نہیں ملا' });
    if (!['to_center','from_customer'].includes(body.direction))
      return send(res, 400, { error: 'Payment direction is required / ادائیگی سمت لازم ہے' });
    const amount = +body.amount;
    if (!(amount > 0)) return send(res, 400, { error: 'Amount must be more than zero / رقم صفر سے زیادہ ہو' });
    const row = { id: crypto.randomUUID(), center_id: j.center_id, job_id: j.id,
      direction: body.direction, amount, method: String(body.method || 'Cash'),
      note: String(body.note || ''), by_username: user.username, at: new Date().toISOString() };
    db.prepare(`INSERT INTO sc_payments (id,center_id,job_id,direction,amount,method,note,by_username,at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(row.id, row.center_id, row.job_id, row.direction,
      row.amount, row.method, row.note, row.by_username, row.at);
    audit(user, 'sc_payment', j.code + ' ' + row.direction + ' Rs ' + amount);
    return send(res, 201, { payment: row, item: scJobOut(j) });
  }
  const scWa = p.match(/^\/api\/sc-jobs\/([\w-]+)\/whatsapp$/);
  if (scWa && req.method === 'POST') {
    const j = db.prepare(`SELECT j.*, sc.name center_name, sc.brand center_brand,
        sc.mobile center_mobile, sc.whatsapp center_whatsapp
      FROM sc_jobs j JOIN service_centers sc ON sc.id=j.center_id
      WHERE j.id=? AND j.deleted_at IS NULL`).get(scWa[1]);
    if (!j) return send(res, 404, { error: 'Service center job not found / سروس سینٹر کام نہیں ملا' });
    const kind = ['forward','status','ready','customer'].includes(body.kind) ? body.kind : 'status';
    const toCustomer = kind === 'customer';
    const mobile = String(toCustomer ? j.mobile : (j.center_whatsapp || j.center_mobile)).replace(/\D/g, '');
    if (!mobile) return send(res, 400, { error: toCustomer
      ? 'Customer mobile is not saved / گاہک کا موبائل درج نہیں'
      : 'Service center WhatsApp/mobile is not saved — add it in the center record / سروس سینٹر کا نمبر درج نہیں — سینٹر ریکارڈ میں شامل کریں' });
    const shop = getSettings().business_name || 'Alfa Electronics';
    const lines = toCustomer
      ? ['Assalam-o-Alaikum ' + (j.customer_name || '') + ', ' + shop + ':',
         'Your ' + (j.item || 'item') + ' (' + (j.source_code || j.code) + ') is at the service center / سروس سینٹر پر ہے: ' + j.center_name,
         'Status / حالت: ' + j.status + ' / ' + (SC_STATUS_UR[j.status] || ''),
         j.expected_date ? 'Expected / متوقع تاریخ: ' + j.expected_date : '', 'Thank you / شکریہ۔']
      : ['Assalam-o-Alaikum, ' + shop + ' — service center job / سروس سینٹر کام',
         kind === 'forward' ? 'We are sending this job to you / یہ کام آپ کو بھیج رہے ہیں:'
           : kind === 'ready' ? 'Please confirm if it is ready for collection / براہ کرم بتائیں کیا یہ وصولی کے لیے تیار ہے:'
           : 'Please share the status of this job / براہ کرم اس کام کی حالت بتائیں:',
         'Job / کام: ' + j.code + (j.source_code ? ' (' + j.source_code + ')' : ''),
         'Customer / گاہک: ' + (j.customer_name || '-') ,
         'Item / چیز: ' + [j.item, j.brand, j.model].filter(Boolean).join(' '),
         'Fault / خرابی: ' + (j.fault || '-'),
         j.reference_no ? 'Your reference / آپ کا حوالہ نمبر: ' + j.reference_no : '',
         'Status here / ہمارے پاس حالت: ' + j.status,
         j.expected_date ? 'Expected date / متوقع تاریخ: ' + j.expected_date : ''];
    const message = lines.filter(Boolean).join('\n');
    const intl = mobile.startsWith('92') ? mobile : (mobile.startsWith('0') ? '92' + mobile.slice(1) : mobile);
    const link = 'https://wa.me/' + intl + '?text=' + encodeURIComponent(message);
    db.prepare('INSERT INTO communication_log (id,channel,mobile,subject,message,status,by_username,at) VALUES (?,?,?,?,?,?,?,?)')
      .run(crypto.randomUUID(), 'WhatsApp', mobile, 'Service center ' + kind + ' ' + j.code, message, 'Prepared', user.username, new Date().toISOString());
    audit(user, 'sc_whatsapp_prepare', j.code + ' ' + kind);
    return send(res, 200, { link, message,
      note: 'Message prepared only — not sent. Press to open WhatsApp. / پیغام صرف تیار ہوا ہے — بھیجا نہیں گیا۔' });
  }
  const scArchive = p.match(/^\/api\/sc-jobs\/([\w-]+)\/archive$/);
  if (scArchive && req.method === 'POST') {
    const r = db.prepare('UPDATE sc_jobs SET deleted_at=? WHERE id=? AND deleted_at IS NULL')
      .run(new Date().toISOString(), scArchive[1]);
    if (!r.changes) return send(res, 404, { error: 'Service center job not found / سروس سینٹر کام نہیں ملا' });
    audit(user, 'sc_job_archive', scArchive[1]);
    return send(res, 200, { ok: true });
  }

  if (p === '/api/dashboard') {
    const today = new Date().toISOString().slice(0, 10);
    const one = (sql, ...a) => db.prepare(sql).get(...a).c;
    const settings = getSettings();
    return send(res, 200, {
      customers_total: one('SELECT COUNT(*) c FROM customers WHERE deleted_at IS NULL'),
      pcb_pending: one("SELECT COUNT(*) c FROM pcb_boards WHERE deleted_at IS NULL AND stage<>'Delivered'"),
      pcb_received_today: one('SELECT COUNT(*) c FROM pcb_boards WHERE deleted_at IS NULL AND substr(received_at,1,10)=?', today),
      pcb_ready: one("SELECT COUNT(*) c FROM pcb_boards WHERE deleted_at IS NULL AND stage='Ready'"),
      pcb_by_stage: PCB_STAGES.map((s) => ({ stage: s,
        count: one('SELECT COUNT(*) c FROM pcb_boards WHERE deleted_at IS NULL AND stage=?', s) })),
      oldest_pending: db.prepare(`SELECT code,customer_name AS customer,item_type AS item,brand,stage,received_at
        FROM pcb_boards WHERE deleted_at IS NULL AND stage<>'Delivered' ORDER BY received_at ASC LIMIT 8`).all(),
      complaints_pending: one("SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL AND status<>'Done'"),
      complaints_today: one('SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL AND substr(created_at,1,10)=?', today),
      pending_payments: one('SELECT coalesce(SUM(total-paid),0) c FROM invoices WHERE deleted_at IS NULL'),
      collection_today: one('SELECT coalesce(SUM(amount),0) c FROM payments WHERE deleted_at IS NULL AND substr(at,1,10)=?', today),
      sales_today: one('SELECT COUNT(*) c FROM cooler_sales WHERE deleted_at IS NULL AND sale_date=?', today),
      low_stock_count: one('SELECT COUNT(*) c FROM parts WHERE deleted_at IS NULL AND stock<=reorder_level'),
      settings_complete: !!(settings.address && settings.phone),
      owner_checklist: ownerChecklist(),
      backup_latest: store.backupStatus().latest,
      /* Lively dashboard: Aaj ka din + Attention list — sab asal data se */
      today_summary: {
        date: today,
        boards_received: one('SELECT COUNT(*) c FROM pcb_boards WHERE deleted_at IS NULL AND substr(received_at,1,10)=?', today),
        boards_ready: one("SELECT COUNT(*) c FROM pcb_boards WHERE deleted_at IS NULL AND stage='Ready'"),
        complaints_today: one('SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL AND substr(created_at,1,10)=?', today),
        complaints_pending: one("SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL AND status<>'Done'"),
        collection_today: one('SELECT coalesce(SUM(amount),0) c FROM payments WHERE deleted_at IS NULL AND substr(at,1,10)=?', today),
        sales_today: one('SELECT COUNT(*) c FROM cooler_sales WHERE deleted_at IS NULL AND sale_date=?', today),
        expected_collection: one('SELECT coalesce(SUM(total-paid),0) c FROM invoices WHERE deleted_at IS NULL AND total>paid'),
        expenses_today: one('SELECT coalesce(SUM(amount),0) c FROM expenses WHERE deleted_at IS NULL AND substr(at,1,10)=?', today),
        purchases_today: one('SELECT coalesce(SUM(amount),0) c FROM purchases WHERE deleted_at IS NULL AND substr(at,1,10)=?', today),
        boards_delivered_today: one("SELECT COUNT(*) c FROM pcb_boards WHERE deleted_at IS NULL AND stage='Delivered' AND substr(coalesce(delivered_at,''),1,10)=?", today),
        complaints_done_today: one("SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL AND status='Done' AND substr(coalesce(completed_at,''),1,10)=?", today),
        technician_cash_balance: one('SELECT coalesce(SUM(cash_collected-cash_deposited),0) c FROM complaints WHERE deleted_at IS NULL'),
        ready_not_collected: one("SELECT COUNT(*) c FROM pcb_boards WHERE deleted_at IS NULL AND stage='Ready'"),
        warranty_claims_open: one("SELECT COUNT(*) c FROM warranty_claims WHERE deleted_at IS NULL AND status<>'Done'"),
        old_part_pending: one("SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL AND old_part_returned LIKE 'No%'")
      },
      attention: (() => {
        const all = (sql, ...a) => { try { return db.prepare(sql).all(...a); } catch { return []; } };
        const in7 = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
        const in30 = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
        const late_boards = all(`SELECT code,customer_name,mobile,item_type,brand,stage,received_at,
          CAST(julianday('now')-julianday(received_at) AS INTEGER) days
          FROM pcb_boards WHERE deleted_at IS NULL AND stage NOT IN ('Ready','Delivered')
          AND julianday('now')-julianday(received_at)>3 ORDER BY received_at ASC LIMIT 10`);
        const overdue_invoices = all(`SELECT code,customer_name,mobile,total,paid,(total-paid) balance,created_at,
          CAST(julianday('now')-julianday(created_at) AS INTEGER) days
          FROM invoices WHERE deleted_at IS NULL AND total>paid
          AND julianday('now')-julianday(created_at)>7 ORDER BY created_at ASC LIMIT 10`);
        const installments_due = [];
        for (const s2 of all('SELECT serial,customer_name,mobile,sale_date,installments_json FROM cooler_sales WHERE deleted_at IS NULL'))
          for (const ins of JSON.parse(s2.installments_json || '[]')) {
            if (ins.paid) continue;
            const due = new Date(s2.sale_date); due.setMonth(due.getMonth() + (ins.due_months || 0));
            const dueStr = due.toISOString().slice(0, 10);
            if (dueStr <= in7) installments_due.push({ serial: s2.serial, customer_name: s2.customer_name,
              mobile: s2.mobile, amount: ins.amount, due: dueStr, overdue: dueStr < today });
          }
        return {
          late_boards, overdue_invoices, installments_due: installments_due.slice(0, 10),
          amc_expiring: all("SELECT code,customer_name,mobile,item,end_date FROM amc WHERE deleted_at IS NULL AND status='Active' AND end_date<=? ORDER BY end_date LIMIT 10", in30),
          low_stock: all('SELECT code,name,stock,reorder_level FROM parts WHERE deleted_at IS NULL AND stock<=reorder_level ORDER BY stock ASC LIMIT 10'),
          next_service: all("SELECT code,customer_name,mobile,item,next_service_date FROM complaints WHERE deleted_at IS NULL AND next_service_date<>'' AND next_service_date<=? ORDER BY next_service_date LIMIT 10", in7),
          ready_not_collected: all(`SELECT code,customer_name,mobile,item_type,brand,ready_at,received_at,
            CAST(julianday('now')-julianday(coalesce(ready_at,received_at)) AS INTEGER) days
            FROM pcb_boards WHERE deleted_at IS NULL AND stage='Ready'
            AND julianday('now')-julianday(coalesce(ready_at,received_at))>2 ORDER BY received_at LIMIT 10`),
          warranty_claims_open: all(`SELECT code,serial,customer_name,mobile,fault,status,created_at
            FROM warranty_claims WHERE deleted_at IS NULL AND status<>'Done' ORDER BY created_at LIMIT 10`),
          old_part_pending: all(`SELECT code,customer_name,mobile,item,technician FROM complaints
            WHERE deleted_at IS NULL AND old_part_returned LIKE 'No%' ORDER BY created_at DESC LIMIT 10`),
          service_center_overdue: all(`SELECT j.id,j.code,j.source_code,j.customer_name,j.item,j.status,j.forward_date,j.expected_date,
              sc.name center_name,sc.brand center_brand,
              CAST(julianday('now')-julianday(j.forward_date) AS INTEGER) days
            FROM sc_jobs j JOIN service_centers sc ON sc.id=j.center_id
            WHERE j.deleted_at IS NULL AND sc.deleted_at IS NULL
            AND j.status NOT IN ('Returned','Closed')
            AND ((j.expected_date<>'' AND j.expected_date<?) OR j.status='Ready')
            ORDER BY j.forward_date ASC LIMIT 10`, today),
          service_center_pending: one(`SELECT COUNT(*) c FROM sc_jobs WHERE deleted_at IS NULL
            AND status NOT IN ('Returned','Closed')`)
        };
      })()
    });
  }

  if (p === '/api/customers' && req.method === 'GET') {
    const q = '%' + (url.searchParams.get('q') || '').toLowerCase() + '%';
    const list = db.prepare(`SELECT * FROM customers WHERE deleted_at IS NULL AND
      lower(name||' '||mobile||' '||address) LIKE ? ORDER BY created_at DESC`).all(q);
    return send(res, 200, { customers: list });
  }
  if (p === '/api/customers' && req.method === 'POST') {
    if (!body.name || !body.mobile) return send(res, 400, { error: 'Name and mobile are required / نام اور موبائل لازم ہے' });
    if (db.prepare('SELECT id FROM customers WHERE mobile=? AND deleted_at IS NULL').get(body.mobile))
      return send(res, 409, { error: 'A customer with this mobile already exists / اس موبائل پر گاہک پہلے موجود ہے' });
    const c = { id: crypto.randomUUID(), code: 'AE-CUS-' + String(nextCounter('customer')).padStart(4, '0'),
      name: body.name, mobile: body.mobile, address: body.address || '', note: body.note || '',
      created_at: new Date().toISOString() };
    db.prepare('INSERT INTO customers (id,code,name,mobile,address,note,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(c.id, c.code, c.name, c.mobile, c.address, c.note, c.created_at);
    audit(user, 'customer_add', c.code + ' ' + c.name);
    return send(res, 201, { customer: c });
  }
  const custArchive = p.match(/^\/api\/customers\/([\w-]+)\/archive$/);
  if (custArchive && req.method === 'POST') {
    // Soft-delete: row hamesha rehti hai, sirf deleted_at lagta hai.
    const r = db.prepare('UPDATE customers SET deleted_at=? WHERE id=? AND deleted_at IS NULL')
      .run(new Date().toISOString(), custArchive[1]);
    if (!r.changes) return send(res, 404, { error: 'Customer not found / گاہک نہیں ملا' });
    audit(user, 'customer_archive', custArchive[1]);
    return send(res, 200, { ok: true, note: 'Archived — data not deleted, can be restored / محفوظ خانے میں چلا گیا — ڈیٹا حذف نہیں ہوا، واپس لایا جا سکتا ہے' });
  }

  if (p === '/api/pcb' && req.method === 'GET') {
    const pats = searchPatterns(url.searchParams.get('q'));
    const list = db.prepare(`SELECT * FROM pcb_boards WHERE deleted_at IS NULL AND
      ${likeAny("code||' '||customer_name||' '||mobile||' '||brand||' '||model||' '||fault", pats)}
      ORDER BY received_at DESC`).all(...pats);
    return send(res, 200, { boards: list.map(boardOut), stages: PCB_STAGES });
  }
  if (p === '/api/pcb' && req.method === 'POST') {
    if (!body.customer_name || !body.mobile || !body.item_type || !body.fault)
      return send(res, 400, { error: 'Customer, mobile, item and fault are required / گاہک، موبائل، چیز اور خرابی لازم ہے' });
    const now = new Date().toISOString();
    const b = { id: crypto.randomUUID(),
      code: 'AE-PCB-' + new Date().getFullYear() + '-' + String(nextCounter('pcb')).padStart(4, '0'),
      customer_name: body.customer_name, mobile: body.mobile, item_type: body.item_type,
      brand: body.brand || '', model: body.model || '', fault: body.fault,
      stage: 'Received', received_at: now,
      history: [{ stage: 'Received', at: now, by: user.username, note: 'Board received / بورڈ وصول ہو گیا' }] };
    db.prepare(`INSERT INTO pcb_boards (id,code,customer_name,mobile,item_type,brand,model,fault,stage,received_at,history_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(b.id, b.code, b.customer_name, b.mobile, b.item_type,
      b.brand, b.model, b.fault, b.stage, b.received_at, JSON.stringify(b.history));
    audit(user, 'pcb_receive', b.code);
    return send(res, 201, { board: b });
  }
  const pcbStage = p.match(/^\/api\/pcb\/([\w-]+)\/stage$/);
  if (pcbStage && req.method === 'POST') {
    const b = db.prepare('SELECT * FROM pcb_boards WHERE id=? AND deleted_at IS NULL').get(pcbStage[1]);
    if (!b) return send(res, 404, { error: 'Board not found / بورڈ نہیں ملا' });
    if (!PCB_STAGES.includes(body.stage)) return send(res, 400, { error: 'Invalid stage / مرحلہ غلط ہے' });
    const history = JSON.parse(b.history_json || '[]');
    history.push({ stage: body.stage, at: new Date().toISOString(), by: user.username, note: body.note || '' });
    db.prepare('UPDATE pcb_boards SET stage=?, history_json=?, delivered_at=?, ready_at=? WHERE id=?')
      .run(body.stage, JSON.stringify(history), body.stage === 'Delivered' ? new Date().toISOString() : (b.delivered_at || null),
        body.stage === 'Ready' ? (b.ready_at || new Date().toISOString()) : (b.ready_at || null), b.id);
    audit(user, 'pcb_stage', b.code + ' -> ' + body.stage);
    return send(res, 200, { board: boardOut(db.prepare('SELECT * FROM pcb_boards WHERE id=?').get(b.id)) });
  }

  if (p === '/api/my-boards' && req.method === 'GET') {
    const list = db.prepare(`SELECT * FROM pcb_boards WHERE deleted_at IS NULL AND assigned_to=?
      AND stage<>'Delivered' ORDER BY received_at ASC`).all(user.id);
    const unassigned = db.prepare(`SELECT COUNT(*) c FROM pcb_boards WHERE deleted_at IS NULL
      AND (assigned_to IS NULL OR assigned_to='') AND stage<>'Delivered'`).get().c;
    return send(res, 200, { boards: list.map(boardOut), stages: PCB_STAGES, unassigned_count: unassigned });
  }
  const pcbAssign = p.match(/^\/api\/pcb\/([\w-]+)\/assign$/);
  if (pcbAssign && req.method === 'POST') {
    if (user.role !== 'owner' && user.role !== 'admin') return send(res, 403, { error: 'Only owner/admin can assign a board / صرف مالک/ایڈمن بورڈ دے سکتا ہے' });
    const b = db.prepare('SELECT * FROM pcb_boards WHERE id=? AND deleted_at IS NULL').get(pcbAssign[1]);
    if (!b) return send(res, 404, { error: 'Board not found / بورڈ نہیں ملا' });
    const tech = body.technician_id ? db.prepare("SELECT * FROM users WHERE id=? AND deleted_at IS NULL").get(body.technician_id) : null;
    if (body.technician_id && !tech) return send(res, 400, { error: 'Technician not found / کاریگر نہیں ملا' });
    db.prepare('UPDATE pcb_boards SET assigned_to=? WHERE id=?').run(tech ? tech.id : null, b.id);
    audit(user, 'pcb_assign', b.code + ' -> ' + (tech ? tech.username : 'koi nahi'));
    return send(res, 200, { board: boardOut(db.prepare('SELECT * FROM pcb_boards WHERE id=?').get(b.id)) });
  }
  const pcbPhoto = p.match(/^\/api\/pcb\/([\w-]+)\/photo$/);
  if (pcbPhoto && req.method === 'POST') {
    const b = db.prepare('SELECT * FROM pcb_boards WHERE id=? AND deleted_at IS NULL').get(pcbPhoto[1]);
    if (!b) return send(res, 404, { error: 'Board not found / بورڈ نہیں ملا' });
    const m = String(body.image || '').match(/^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/);
    if (!m) return send(res, 400, { error: 'Photo did not come through properly, retake it / تصویر ٹھیک نہیں آئی، دوبارہ لیں' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 4e6) return send(res, 400, { error: 'Photo is too large / تصویر بہت بڑی ہے' });
    const dir = path.join(store.DATA_DIR, 'photos'); fs.mkdirSync(dir, { recursive: true });
    const id = crypto.randomUUID(); const file = id + (m[1] === 'png' ? '.png' : '.jpg');
    fs.writeFileSync(path.join(dir, file), buf);
    db.prepare('INSERT INTO pcb_photos (id,board_id,file,by_username,at) VALUES (?,?,?,?,?)')
      .run(id, b.id, file, user.username, new Date().toISOString());
    audit(user, 'pcb_photo', b.code);
    return send(res, 201, { ok: true, photo_id: id, board: boardOut(b) });
  }

  const pcbPhotoGet = p.match(/^\/api\/pcb-photo\/([\w-]+)$/);
  if (pcbPhotoGet && req.method === 'GET') {
    const ph = db.prepare('SELECT * FROM pcb_photos WHERE id=? AND deleted_at IS NULL').get(pcbPhotoGet[1]);
    if (!ph) return send(res, 404, { error: 'Photo not found / تصویر نہیں ملی' });
    const file = path.join(store.DATA_DIR, 'photos', path.basename(ph.file));
    if (!fs.existsSync(file)) return send(res, 404, { error: 'Photo file missing / تصویر فائل نہیں ملی' });
    res.writeHead(200, { 'Content-Type': ph.file.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'private, max-age=3600' });
    return res.end(fs.readFileSync(file));
  }
  /* Board photo library: fault library entry ke saath apni photo attach */
  const faultPhoto = p.match(/^\/api\/fault-library\/([\w-]+)\/photo$/);
  if (faultPhoto && req.method === 'POST') {
    const f = db.prepare('SELECT * FROM fault_library WHERE id=? AND deleted_at IS NULL').get(faultPhoto[1]);
    if (!f) return send(res, 404, { error: 'Fault record not found / خرابی ریکارڈ نہیں ملا' });
    const m = String(body.image || '').match(/^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/);
    if (!m) return send(res, 400, { error: 'Photo did not come through properly, retake it / تصویر ٹھیک نہیں آئی، دوبارہ لیں' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 4e6) return send(res, 400, { error: 'Photo is too large / تصویر بہت بڑی ہے' });
    const dir = path.join(store.DATA_DIR, 'photos'); fs.mkdirSync(dir, { recursive: true });
    const id = crypto.randomUUID(); const file = id + (m[1] === 'png' ? '.png' : '.jpg');
    fs.writeFileSync(path.join(dir, file), buf);
    db.prepare('INSERT INTO fault_photos (id,fault_id,file,by_username,at) VALUES (?,?,?,?,?)')
      .run(id, f.id, file, user.username, new Date().toISOString());
    audit(user, 'fault_photo', f.brand + ' ' + f.board_no + ' ' + f.fault);
    const photos = db.prepare('SELECT id,by_username,at FROM fault_photos WHERE fault_id=? AND deleted_at IS NULL ORDER BY at').all(f.id);
    return send(res, 201, { ok: true, photo_id: id, photos });
  }
  const faultPhotoGet = p.match(/^\/api\/fault-photo\/([\w-]+)$/);
  if (faultPhotoGet && req.method === 'GET') {
    const ph = db.prepare('SELECT * FROM fault_photos WHERE id=? AND deleted_at IS NULL').get(faultPhotoGet[1]);
    if (!ph) return send(res, 404, { error: 'Photo not found / تصویر نہیں ملی' });
    const file = path.join(store.DATA_DIR, 'photos', path.basename(ph.file));
    if (!fs.existsSync(file)) return send(res, 404, { error: 'Photo file missing / تصویر فائل نہیں ملی' });
    res.writeHead(200, { 'Content-Type': ph.file.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'private, max-age=3600' });
    return res.end(fs.readFileSync(file));
  }
  if (p === '/api/settings' && req.method === 'GET') return send(res, 200, { settings: getSettings() });
  if (p === '/api/owner-checklist' && req.method === 'GET') return send(res, 200, ownerChecklist());
  if (p === '/api/settings' && req.method === 'POST') {
    if (user.role !== 'owner' && user.role !== 'admin') return send(res, 403, { error: 'Only owner/admin can change settings / صرف مالک/ایڈمن ترتیبات بدل سکتا ہے' });
    if ('logo' in body && body.logo && !/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(String(body.logo)))
      return send(res, 400, { error: 'Logo must be a JPG or PNG image / لوگو جے پی جی یا پی این جی تصویر ہو' });
    if ('logo' in body && String(body.logo || '').length > 1500000)
      return send(res, 400, { error: 'Logo image is too large, use a smaller image / لوگو تصویر بہت بڑی ہے، چھوٹی تصویر لگائیں' });
    if ('technician_commission_percent' in body && body.technician_commission_percent !== ''
        && !(+body.technician_commission_percent >= 0 && +body.technician_commission_percent <= 100))
      return send(res, 400, { error: 'Commission must be 0-100 percent / کمیشن 0 سے 100 فیصد کے درمیان ہو' });
    const up = db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    for (const k of Object.keys(DEFAULT_SETTINGS)) if (k in body) up.run(k, String(body[k] ?? ''));
    audit(user, 'settings_update', Object.keys(body).join(','));
    return send(res, 200, { settings: getSettings() });
  }

  if (p === '/api/users' && req.method === 'GET')
    return send(res, 200, { users: db.prepare('SELECT * FROM users WHERE deleted_at IS NULL').all().map(publicUser) });
  if (p === '/api/users' && req.method === 'POST') {
    if (user.role !== 'owner') return send(res, 403, { error: 'Only the owner can create a new user / صرف مالک نیا صارف بنا سکتا ہے' });
    const { name, username, password, role, whatsapp } = body;
    if (!name || !username || !password || password.length < 6) return send(res, 400, { error: 'Name, username and a 6+ character password are required / نام، صارف نام اور 6 سے زیادہ حروف کا پاس ورڈ لازم ہے' });
    if (!['admin','technician','counter'].includes(role)) return send(res, 400, { error: 'Invalid role / کردار غلط ہے' });
    if (db.prepare('SELECT id FROM users WHERE username=?').get(username.toLowerCase()))
      return send(res, 409, { error: 'Username already exists / صارف نام پہلے موجود ہے' });
    const nu = { id: crypto.randomUUID(), name, username: username.toLowerCase(), role,
      whatsapp: String(whatsapp || ''), password_hash: hashSecret(password), pin_hash: null, created_at: new Date().toISOString() };
    db.prepare('INSERT INTO users (id,name,username,role,password_hash,pin_hash,created_at,whatsapp) VALUES (?,?,?,?,?,?,?,?)')
      .run(nu.id, nu.name, nu.username, nu.role, nu.password_hash, null, nu.created_at, nu.whatsapp);
    audit(user, 'user_add', nu.username + ' (' + role + ')');
    return send(res, 201, { user: publicUser(nu) });
  }
  if (p === '/api/my-pin' && req.method === 'POST') {
    if (!verifySecret(body.password || '', user.password_hash)) return send(res, 401, { error: 'Password is incorrect / پاس ورڈ غلط ہے' });
    if (body.pin) { const e = validPin(body.pin); if (e) return send(res, 400, { error: e });
      db.prepare('UPDATE users SET pin_hash=? WHERE id=?').run(hashSecret(body.pin), user.id); }
    else db.prepare('UPDATE users SET pin_hash=NULL WHERE id=?').run(user.id);
    audit(user, 'pin_change', body.pin ? 'PIN set' : 'PIN hataya');
    return send(res, 200, { ok: true });
  }

  /* Phase 2+3 — generic resources (complaints, finance, stock, sale, staff) */
  const RES = {
    complaints: { table:'complaints', code:'AE-CMP', req:['customer_name','mobile','item','fault'],
      fields:['customer_name','mobile','item','brand','model','fault','technician','status','charges',
        'address','area','job_type','map_url'] },
    invoices: { table:'invoices', code:'AE-INV', req:['customer_name','total'],
      fields:['customer_name','mobile','detail','total','paid'] },
    payments: { table:'payments', req:['amount'], fields:['invoice_id','customer_name','amount','method','note','collected_by'] },
    expenses: { table:'expenses', req:['title','amount'], fields:['title','category','amount','note'] },
    parts: { table:'parts', code:'AE-PART', req:['name'], fields:['name','brand','purchase_rate','sale_rate','stock','reorder_level','unit','shelf','vendor_name'] },
    'cooler-models': { table:'cooler_models', req:['brand','model'], fields:['brand','model','size','tank','motor','purchase_rate','sale_rate','stock'] },
    attendance: { table:'attendance', req:['username','date'], fields:['username','date','status','in_time','out_time','note'] },
    payroll: { table:'payroll', req:['username','month'], fields:['username','month','salary','commission','advance','paid'] },
    payouts: { table:'payouts', req:['username','amount'], fields:['username','amount','week','note'] },
    amc: { table:'amc', code:'AE-AMC', req:['customer_name','mobile'], fields:['customer_name','mobile','item','start_date','end_date','amount','visits_total','visits_done','status'] },
    quotes: { table:'quotes', code:'AE-QTE', req:['customer_name'], fields:['customer_name','mobile','detail','amount','valid_until','status','exclusions','allowances','deposit_amount','payment_schedule'] },
    'rate-card': { table:'rate_card', req:['service'], fields:['service','rate','unit','category'] },
    vendors: { table:'vendors', req:['name'], fields:['name','mobile','whatsapp','city','category','address','source_url','note'] },
    purchases: { table:'purchases', req:['vendor_name'], fields:['vendor_name','detail','amount','paid'] },
    todos: { table:'todos', req:['title'], fields:['title','done'] },
    'fault-library': { table:'fault_library', req:['fault'], fields:['brand','model','board_type','board_no','error_code','fault','cause','checking_steps','solution','safety_note','image_url','source_url','licence'] },
    'used-units': { table:'used_units', req:['item'], fields:['item','brand','model','serial','buy_rate','sale_rate','sold_price','sold_date','customer_name','status'] },
    'gas-cylinders': { table:'gas_cylinders', req:['code'], fields:['code','gas','status','location','held_by','weight_kg','refill_date','tare_weight_kg','current_weight_kg','capacity_kg'] },
    fleet: { table:'fleet', req:['vehicle'], fields:['vehicle','number_plate','driver','status'] },
    leaves: { table:'leaves', req:['username','from_date'], fields:['username','from_date','to_date','reason','status'] },
    shifts: { table:'shifts', req:['username','shift'], fields:['username','shift','day','note'] },
    'tool-custody': { table:'tool_custody', req:['tool','username'], fields:['tool','username','issued_at','returned_at','status'] },
    'service-centers': { table:'service_centers', req:['name'], fields:['brand','name','contact_person','mobile','whatsapp','address','city','area','timing','note'] },
    'warranty-claims': { table:'warranty_claims', code:'AE-WCL', req:['serial','fault'], fields:['serial','customer_name','mobile','fault','status'] },
    'communication-log': { table:'communication_log', req:['mobile'], fields:['channel','mobile','subject','message','status','by_username'] },
    'donor-parts': { table:'donor_parts', req:['part_name'],
      fields:['source_board_code','part_name','condition','qty','status','used_in_board_code','note'] },
    'board-pages': { table:'board_pages', req:['brand','model'], fields:['brand','model','board_type','board_no','evidence','source_url','image_url','licence','safety_note','test_points','tracing_flow','faults_summary'] },
  };
  const resMatch = p.match(/^\/api\/([a-z-]+)(?:\/([\w-]+)\/(status|archive|sell|edit|restore|stock-in))?$/);
  if (resMatch && RES[resMatch[1]]) {
    const R = RES[resMatch[1]]; const now = new Date().toISOString();
    if (!resMatch[2] && req.method === 'GET') {
      const pats = searchPatterns(url.searchParams.get('q'));
      const cols = R.fields.map((f) => `coalesce(${f},'')`).join("||' '||");
      const arch = url.searchParams.get('archived') === '1';
      const list = db.prepare(`SELECT * FROM ${R.table} WHERE deleted_at IS ${arch ? 'NOT NULL' : 'NULL'} AND ${likeAny(cols, pats)} ORDER BY rowid DESC`).all(...pats);
      if (R.table === 'fault_library') for (const it of list) {
        try { it.photos = db.prepare('SELECT id,by_username,at FROM fault_photos WHERE fault_id=? AND deleted_at IS NULL ORDER BY at').all(it.id); }
        catch { it.photos = []; }
      }
      if (R.table === 'complaints') return send(res, 200, { items: list.map(complaintOut) });
      return send(res, 200, { items: list });
    }
    if (!resMatch[2] && req.method === 'POST') {
      for (const f of R.req) if (body[f] === undefined || body[f] === '')
        return send(res, 400, { error: f + ' is required / لازم ہے' });
      for (const uf of ['image_url','source_url','map_url']) if (body[uf] && !/^https?:\/\//i.test(String(body[uf])))
        return send(res, 400, { error: uf + ' must start with http:// or https:// / لنک http سے شروع ہو' });
      const row = { id: crypto.randomUUID() };
      for (const f of R.fields) row[f] = body[f] ?? (typeof body[f] === 'number' ? 0 : '');
      if (R.code) row.code = R.code + '-' + new Date().getFullYear() + '-' +
        String(nextCounter(R.table)).padStart(4, '0');
      if ('created_at' in (db.prepare(`PRAGMA table_info(${R.table})`).all().reduce((a,c)=>(a[c.name]=1,a),{}))) row.created_at = now;
      if (['payments','expenses','payouts','purchases','communication_log'].includes(R.table)) row.at = now;
      if (R.table === 'communication_log' && !row.by_username) row.by_username = user.username;
      if (R.table === 'complaints') {
        const ll = parseLatLng(row.map_url) || parseLatLng(body.lat != null && body.lng != null ? body.lat + ',' + body.lng : '');
        row.lat = ll ? ll.lat : null; row.lng = ll ? ll.lng : null;
        const prev = db.prepare(`SELECT code FROM complaints WHERE deleted_at IS NULL
          AND mobile=? AND lower(item)=lower(?) ORDER BY rowid DESC LIMIT 1`).get(row.mobile, row.item || '');
        row.repeat_of = prev ? prev.code : '';
        if (!row.job_type) row.job_type = 'Repair';
        if (!row.status) row.status = 'Pending';
      }
      if (R.table === 'invoices') row.status = (+row.paid >= +row.total && +row.total > 0) ? 'Paid' : 'Pending';
      if (R.table === 'payroll') row.net = (+row.salary||0) + (+row.commission||0) - (+row.advance||0);
      const keys = Object.keys(row);
      db.prepare(`INSERT INTO ${R.table} (${keys.join(',')}) VALUES (${keys.map(()=>'?').join(',')})`)
        .run(...keys.map((k) => row[k]));
      if (R.table === 'payments' && row.invoice_id) {
        const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(row.invoice_id);
        if (inv) { const paid = (+inv.paid||0) + (+row.amount||0);
          db.prepare('UPDATE invoices SET paid=?, status=? WHERE id=?')
            .run(paid, paid >= inv.total ? 'Paid' : 'Pending', inv.id); }
      }
      if (R.table === 'parts') { try { db.prepare(`INSERT INTO part_price_history
        (id,part_id,purchase_rate,sale_rate,by_username,at) VALUES (?,?,?,?,?,?)`)
        .run(crypto.randomUUID(), row.id, +row.purchase_rate || 0, +row.sale_rate || 0, user.username, now); } catch {} }
      audit(user, resMatch[1] + '_add', row.code || row.id);
      return send(res, 201, { item: R.table === 'complaints'
        ? complaintOut(db.prepare('SELECT * FROM complaints WHERE id=?').get(row.id)) : row });
    }
    if (resMatch[2] && req.method === 'POST') {
      const row = db.prepare(`SELECT * FROM ${R.table} WHERE id=?${resMatch[3]==='restore'?'':' AND deleted_at IS NULL'}`).get(resMatch[2]);
      if (!row) return send(res, 404, { error: 'Record not found / ریکارڈ نہیں ملا' });
      if (resMatch[3] === 'archive') {
        db.prepare(`UPDATE ${R.table} SET deleted_at=? WHERE id=?`).run(now, row.id);
        audit(user, resMatch[1] + '_archive', row.code || row.id);
        return send(res, 200, { ok: true });
      }
      if (resMatch[3] === 'status') {
        if (!body.status) return send(res, 400, { error: 'Status is required / حالت لازم ہے' });
        const extra = (R.table === 'complaints' && body.status === 'Done') ? ', completed_at=?' : '';
        const args = extra ? [body.status, now, row.id] : [body.status, row.id];
        db.prepare(`UPDATE ${R.table} SET status=?${extra} WHERE id=?`).run(...args);
        audit(user, resMatch[1] + '_status', (row.code||row.id) + ' -> ' + body.status);
        return send(res, 200, { item: db.prepare(`SELECT * FROM ${R.table} WHERE id=?`).get(row.id) });
      }
      if (resMatch[3] === 'restore') {
        db.prepare(`UPDATE ${R.table} SET deleted_at=NULL WHERE id=?`).run(row.id);
        audit(user, resMatch[1] + '_restore', row.code || row.id);
        return send(res, 200, { ok: true, item: db.prepare(`SELECT * FROM ${R.table} WHERE id=?`).get(row.id) });
      }
      if (resMatch[3] === 'edit') {
        const sets = [], args = [];
        for (const f of R.fields) if (f in body) { sets.push(f + '=?'); args.push(body[f]); }
        if (!sets.length) return send(res, 400, { error: 'Nothing to edit / بدلنے کے لیے کچھ نہیں' });
        for (const uf of ['image_url','source_url','map_url']) if (body[uf] && !/^https?:\/\//i.test(String(body[uf])))
          return send(res, 400, { error: uf + ' must start with http:// or https:// / لنک http سے شروع ہو' });
        db.prepare(`UPDATE ${R.table} SET ${sets.join(',')} WHERE id=?`).run(...args, row.id);
        if (R.table === 'invoices') { const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(row.id);
          db.prepare('UPDATE invoices SET status=? WHERE id=?').run((+inv.paid >= +inv.total && +inv.total > 0) ? 'Paid' : 'Pending', row.id); }
        if (R.table === 'payroll') { const pr = db.prepare('SELECT * FROM payroll WHERE id=?').get(row.id);
          db.prepare('UPDATE payroll SET net=? WHERE id=?').run((+pr.salary||0)+(+pr.commission||0)-(+pr.advance||0), row.id); }
        audit(user, resMatch[1] + '_edit', row.code || row.id);
        if (R.table === 'parts' && (+row.purchase_rate !== +(body.purchase_rate ?? row.purchase_rate)
            || +row.sale_rate !== +(body.sale_rate ?? row.sale_rate))) {
          const fr = db.prepare('SELECT * FROM parts WHERE id=?').get(row.id);
          try { db.prepare(`INSERT INTO part_price_history (id,part_id,purchase_rate,sale_rate,by_username,at)
            VALUES (?,?,?,?,?,?)`).run(crypto.randomUUID(), row.id, +fr.purchase_rate || 0,
            +fr.sale_rate || 0, user.username, now); } catch {} }
        const fresh = db.prepare(`SELECT * FROM ${R.table} WHERE id=?`).get(row.id);
        return send(res, 200, { item: R.table === 'complaints' ? complaintOut(fresh) : fresh });
      }
      if (resMatch[3] === 'stock-in' && R.table === 'parts') {
        const qty = +body.qty || 0;
        if (qty <= 0) return send(res, 400, { error: 'Quantity must be more than zero / مقدار صفر سے زیادہ ہو' });
        db.prepare('UPDATE parts SET stock=stock+? WHERE id=?').run(qty, row.id);
        db.prepare('INSERT INTO stock_moves (id,part_id,qty,reason,at) VALUES (?,?,?,?,?)')
          .run(crypto.randomUUID(), row.id, qty, body.reason || 'Stock in / اسٹاک آیا', now);
        audit(user, 'part_stock_in', row.code + ' +' + qty);
        return send(res, 200, { item: db.prepare('SELECT * FROM parts WHERE id=?').get(row.id) });
      }
      if (resMatch[3] === 'sell' && R.table === 'parts') {
        const qty = +body.qty || 1;
        if (row.stock < qty) return send(res, 400, { error: 'Not enough stock — available stock / اسٹاک کم ہے — موجودہ اسٹاک ' + row.stock });
        db.prepare('UPDATE parts SET stock=stock-? WHERE id=?').run(qty, row.id);
        db.prepare('INSERT INTO stock_moves (id,part_id,qty,reason,at) VALUES (?,?,?,?,?)')
          .run(crypto.randomUUID(), row.id, -qty, body.reason || 'POS sale', now);
        audit(user, 'part_sell', row.code + ' x' + qty);
        return send(res, 200, { item: db.prepare('SELECT * FROM parts WHERE id=?').get(row.id),
          amount: qty * (+row.sale_rate || 0) });
      }
    }
  }

  /* Cooler sale + barcode serial + warranty card data */
  if (p === '/api/cooler-sales' && req.method === 'GET')
    return send(res, 200, { items: db.prepare('SELECT * FROM cooler_sales WHERE deleted_at IS NULL ORDER BY rowid DESC').all()
      .map((s) => ({ ...s, installments: JSON.parse(s.installments_json || '[]') })) });
  if (p === '/api/cooler-sales' && req.method === 'POST') {
    if (!body.customer_name || !body.mobile || !body.model_id)
      return send(res, 400, { error: 'Customer, mobile and cooler model are required / گاہک، موبائل اور کولر ماڈل لازم ہے' });
    const m = db.prepare('SELECT * FROM cooler_models WHERE id=? AND deleted_at IS NULL').get(body.model_id);
    if (!m) return send(res, 404, { error: 'Cooler model not found / کولر ماڈل نہیں ملا' });
    if (m.stock < 1) return send(res, 400, { error: 'This model is out of stock / اس ماڈل کا اسٹاک ختم ہے' });
    const s = getSettings(); const now = new Date().toISOString();
    const serial = 'AE-CLR-' + new Date().getFullYear() + '-' + String(nextCounter('cooler')).padStart(4, '0');
    const price = +body.price || +m.sale_rate || 0; const paid = +body.paid || 0;
    const months = +body.installment_months || 0;
    const installments = [];
    if (months > 0 && price > paid) for (let i = 1; i <= months; i++)
      installments.push({ n: i, amount: Math.round((price - paid) / months), due_months: i, paid: false });
    const sale = { id: crypto.randomUUID(), code: serial, customer_name: body.customer_name, mobile: body.mobile,
      address: body.address || '', model_id: m.id, brand: m.brand, model: m.model, serial, price, paid,
      installments_json: JSON.stringify(installments),
      warranty_motor_months: body.warranty_motor_months ?? s.cooler_warranty_motor_months,
      warranty_body_months: body.warranty_body_months ?? s.cooler_warranty_body_months,
      sale_date: now.slice(0, 10) };
    db.prepare(`INSERT INTO cooler_sales (id,code,customer_name,mobile,address,model_id,brand,model,serial,price,paid,
      installments_json,warranty_motor_months,warranty_body_months,sale_date) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(...Object.values(sale));
    db.prepare('UPDATE cooler_models SET stock=stock-1 WHERE id=?').run(m.id);
    audit(user, 'cooler_sale', serial + ' ' + m.brand + ' ' + m.model);
    return send(res, 201, { item: { ...sale, installments }, settings: s });
  }


  /* ---- Baqi features (2026-12-13): lookup/scan, Customer 360, PCB detail,
         WhatsApp tayyar message log, import, validator, calendar ---- */
  if (p === '/api/lookup') {
    const code = (url.searchParams.get('code') || '').trim();
    if (!code) return send(res, 400, { error: 'Code is required / کوڈ لازم ہے' });
    const q = (sql) => { try { return db.prepare(sql).get(code); } catch { return null; } };
    const board = q('SELECT * FROM pcb_boards WHERE code=? AND deleted_at IS NULL');
    if (board) { const st = getSettings(); const days = +st.pcb_warranty_days || 0;
      let warranty = 'unknown', expiry = '';
      if (days > 0 && board.delivered_at) { const e = new Date(board.delivered_at);
        e.setDate(e.getDate() + days); expiry = e.toISOString().slice(0, 10);
        warranty = e >= new Date() ? 'in_warranty' : 'expired'; }
      return send(res, 200, { type: 'pcb', item: boardOut(board), warranty, warranty_expiry: expiry,
        balance: Math.max(0, (+board.charges || 0) - (+board.paid || 0)) }); }
    const complaint = q('SELECT * FROM complaints WHERE code=? AND deleted_at IS NULL');
    if (complaint) { const st = getSettings(); const days = +st.repair_warranty_days || 0;
      let warranty = 'unknown', expiry = '';
      if (days > 0 && complaint.completed_at) { const e = new Date(complaint.completed_at);
        e.setDate(e.getDate() + days); expiry = e.toISOString().slice(0, 10);
        warranty = e >= new Date() ? 'in_warranty' : 'expired'; }
      return send(res, 200, { type: 'complaint', item: complaintOut(complaint), warranty, warranty_expiry: expiry }); }
    const sale = q('SELECT * FROM cooler_sales WHERE (serial=? OR code=?) AND deleted_at IS NULL');
    if (sale) {
      const claims = db.prepare('SELECT COUNT(*) c FROM warranty_claims WHERE serial=? AND deleted_at IS NULL').get(sale.serial).c;
      const months = Math.max(+sale.warranty_motor_months || 0, +sale.warranty_body_months || 0);
      let warranty = 'unknown';
      if (months > 0 && sale.sale_date) {
        const exp = new Date(sale.sale_date); exp.setMonth(exp.getMonth() + months);
        warranty = exp >= new Date() ? 'in_warranty' : 'expired';
        sale.warranty_expiry = exp.toISOString().slice(0, 10);
      }
      return send(res, 200, { type: 'cooler_sale', item: { ...sale, installments: JSON.parse(sale.installments_json || '[]') },
        warranty, claims_count: claims });
    }
    const part = q('SELECT * FROM parts WHERE code=? AND deleted_at IS NULL');
    if (part) return send(res, 200, { type: 'part', item: part,
      moves: db.prepare('SELECT * FROM stock_moves WHERE part_id=? ORDER BY at DESC LIMIT 20').all(part.id) });
    const inv = q('SELECT * FROM invoices WHERE code=? AND deleted_at IS NULL');
    if (inv) return send(res, 200, { type: 'invoice', item: inv });
    const cust = q('SELECT * FROM customers WHERE code=? AND deleted_at IS NULL');
    if (cust) return send(res, 200, { type: 'customer', item: cust });
    return send(res, 404, { error: 'No record found for this code / اس کوڈ کا کوئی ریکارڈ نہیں ملا' });
  }
  if (p === '/api/customer360') {
    const mobile = (url.searchParams.get('mobile') || '').trim();
    if (!mobile) return send(res, 400, { error: 'Mobile is required / موبائل لازم ہے' });
    const all = (sql) => { try { return db.prepare(sql).all(mobile); } catch { return []; } };
    return send(res, 200, {
      customer: db.prepare('SELECT * FROM customers WHERE mobile=? AND deleted_at IS NULL').get(mobile) || null,
      complaints: all('SELECT code,item,brand,model,fault,status,charges,created_at FROM complaints WHERE mobile=? AND deleted_at IS NULL ORDER BY rowid DESC'),
      boards: all('SELECT code,item_type,brand,model,fault,stage,received_at,estimate,charges FROM pcb_boards WHERE mobile=? AND deleted_at IS NULL ORDER BY received_at DESC'),
      cooler_sales: all('SELECT serial,brand,model,price,paid,sale_date,warranty_motor_months,warranty_body_months FROM cooler_sales WHERE mobile=? AND deleted_at IS NULL ORDER BY rowid DESC'),
      invoices: all('SELECT code,detail,total,paid,status,created_at FROM invoices WHERE mobile=? AND deleted_at IS NULL ORDER BY rowid DESC'),
      amc: all('SELECT code,item,start_date,end_date,amount,status FROM amc WHERE mobile=? AND deleted_at IS NULL ORDER BY rowid DESC'),
      warranty_claims: all('SELECT code,serial,fault,status,created_at FROM warranty_claims WHERE mobile=? AND deleted_at IS NULL ORDER BY rowid DESC'),
      khata: (() => { const one = (sql) => { try { return db.prepare(sql).get(mobile).c || 0; } catch { return 0; } };
        const due_invoices = one('SELECT coalesce(SUM(total-paid),0) c FROM invoices WHERE mobile=? AND deleted_at IS NULL AND total>paid');
        const board_balance = one('SELECT coalesce(SUM(coalesce(charges,0)-coalesce(paid,0)),0) c FROM pcb_boards WHERE mobile=? AND deleted_at IS NULL AND coalesce(charges,0)>coalesce(paid,0)');
        let due_installments = 0;
        for (const sl of all('SELECT price,paid,installments_json FROM cooler_sales WHERE mobile=? AND deleted_at IS NULL'))
          due_installments += Math.max(0, (+sl.price || 0) - (+sl.paid || 0));
        return { due_invoices, board_balance, due_installments,
          total_due: due_invoices + board_balance + due_installments }; })(),
    });
  }
  const pcbDetail = p.match(/^\/api\/pcb\/([\w-]+)\/detail$/);
  if (pcbDetail && req.method === 'POST') {
    const b = db.prepare('SELECT * FROM pcb_boards WHERE id=? AND deleted_at IS NULL').get(pcbDetail[1]);
    if (!b) return send(res, 404, { error: 'Board not found / بورڈ نہیں ملا' });
    const components = JSON.parse(b.components_json || '[]');
    if (body.component && body.component.name) {
      const comp = { name: String(body.component.name), faulty: body.component.faulty || '',
        fitted: body.component.fitted || '', test_reading: String(body.component.test_reading || ''),
        test_result: String(body.component.test_result || ''), part_code: body.component.part_code || '',
        part_cost: +body.component.part_cost || 0, labour: +body.component.labour || 0,
        at: new Date().toISOString(), by: user.username };
      if (comp.part_code) {
        const part = db.prepare('SELECT * FROM parts WHERE code=? AND deleted_at IS NULL').get(comp.part_code);
        if (!part) return send(res, 400, { error: 'Part code not found in stock / پارٹ کوڈ اسٹاک میں نہیں ملا' });
        if (part.stock < 1) return send(res, 400, { error: 'Part out of stock / پارٹ اسٹاک میں نہیں' });
        db.prepare('UPDATE parts SET stock=stock-1 WHERE id=?').run(part.id);
        db.prepare('INSERT INTO stock_moves (id,part_id,qty,reason,at) VALUES (?,?,?,?,?)')
          .run(crypto.randomUUID(), part.id, -1, 'PCB ' + b.code, new Date().toISOString());
        if (!comp.part_cost) comp.part_cost = +part.sale_rate || 0;
      }
      components.push(comp);
    }
    const estimate = body.estimate !== undefined && body.estimate !== '' ? +body.estimate : b.estimate;
    const charges = body.charges !== undefined && body.charges !== '' ? +body.charges : b.charges;
    const paidAmt = body.paid !== undefined && body.paid !== '' ? +body.paid : (b.paid || 0);
    const solution = body.solution !== undefined ? String(body.solution) : (b.solution || '');
    let approvalBy = b.approval_by || '', approvalAt = b.approval_at || null;
    const history = JSON.parse(b.history_json || '[]');
    if (body.approved) {
      approvalBy = String(body.approved_by || b.customer_name); approvalAt = new Date().toISOString();
      history.push({ stage: 'Approved', at: approvalAt, by: user.username, note: 'Customer approval: ' + approvalBy });
    }
    db.prepare('UPDATE pcb_boards SET components_json=?, estimate=?, charges=?, paid=?, solution=?, approval_by=?, approval_at=?, history_json=?, error_code=?, serial_no=? WHERE id=?')
      .run(JSON.stringify(components), estimate, charges, paidAmt, solution, approvalBy, approvalAt, JSON.stringify(history),
        body.error_code !== undefined ? String(body.error_code) : (b.error_code || ''),
        body.serial_no !== undefined ? String(body.serial_no) : (b.serial_no || ''), b.id);
    let library = null;
    if (body.save_to_library && solution) {
      library = { id: crypto.randomUUID(), brand: b.brand, model: b.model,
        error_code: body.error_code || '', fault: b.fault, solution, created_at: new Date().toISOString() };
      db.prepare('INSERT INTO fault_library (id,brand,model,error_code,fault,solution,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(library.id, library.brand, library.model, library.error_code, library.fault, library.solution, library.created_at);
    }
    audit(user, 'pcb_detail', b.code);
    return send(res, 200, { board: boardOut(db.prepare('SELECT * FROM pcb_boards WHERE id=?').get(b.id)), library });
  }
  const compCheck = p.match(/^\/api\/complaints\/([\w-]+)\/checklist$/);
  if (compCheck && req.method === 'POST') {
    const c = db.prepare('SELECT * FROM complaints WHERE id=? AND deleted_at IS NULL').get(compCheck[1]);
    if (!c) return send(res, 404, { error: 'Complaint not found / شکایت نہیں ملی' });
    const list = Array.isArray(body.checklist) ? body.checklist.map((x) => ({ item: String(x.item || x), done: !!x.done })) : [];
    db.prepare('UPDATE complaints SET checklist_json=?, next_service_date=? WHERE id=?')
      .run(JSON.stringify(list), body.next_service_date || c.next_service_date || '', c.id);
    audit(user, 'complaint_checklist', c.code);
    return send(res, 200, { item: db.prepare('SELECT * FROM complaints WHERE id=?').get(c.id) });
  }
  /* ---- Field technician tackle (2026-12-14): AC/fridge repair + installation ---- */
  const compAssign = p.match(/^\/api\/complaints\/([\w-]+)\/assign$/);
  if (compAssign && req.method === 'POST') {
    if (user.role !== 'owner' && user.role !== 'admin')
      return send(res, 403, { error: 'Only owner/admin can assign a job / صرف مالک/ایڈمن کام دے سکتا ہے' });
    const c = db.prepare('SELECT * FROM complaints WHERE id=? AND deleted_at IS NULL').get(compAssign[1]);
    if (!c) return send(res, 404, { error: 'Complaint not found / شکایت نہیں ملی' });
    const tech = body.technician_id ? db.prepare('SELECT * FROM users WHERE id=? AND deleted_at IS NULL').get(body.technician_id) : null;
    if (body.technician_id && !tech) return send(res, 400, { error: 'Technician not found / کاریگر نہیں ملا' });
    db.prepare(`UPDATE complaints SET assigned_to=?, technician=?, assigned_at=?,
      status=CASE WHEN status='Done' THEN status ELSE ? END WHERE id=?`)
      .run(tech ? tech.id : null, tech ? tech.name : '', tech ? new Date().toISOString() : null,
        tech ? 'Assigned' : 'Pending', c.id);
    audit(user, 'field_assign', c.code + ' -> ' + (tech ? tech.username : 'koi nahi'));
    const need = String(c.skill_needed || '').trim().toLowerCase();
    const skill_warning = (tech && need && !String(tech.skills || '').toLowerCase().includes(need))
      ? 'Skill mismatch: job needs "' + c.skill_needed + '" but technician skills are "' + (tech.skills || 'not filled') + '". / مہارت میل نہیں: کام کو درکار مہارت کاریگر کی درج مہارت میں نہیں۔' : '';
    return send(res, 200, { item: complaintOut(db.prepare('SELECT * FROM complaints WHERE id=?').get(c.id)), skill_warning });
  }
  if (p === '/api/my-jobs' && req.method === 'GET') {
    const mine = (user.role === 'owner' || user.role === 'admin')
      ? db.prepare(`SELECT * FROM complaints WHERE deleted_at IS NULL AND status<>'Done'
          ORDER BY coalesce(nullif(area,''),'~'), route_order, created_at`).all()
      : db.prepare(`SELECT * FROM complaints WHERE deleted_at IS NULL AND status<>'Done' AND assigned_to=?
          ORDER BY coalesce(nullif(area,''),'~'), route_order, created_at`).all(user.id);
    const jobs = mine.map(complaintOut);
    const route = {};
    for (const j of jobs) { const a = j.area || 'Area not set / علاقہ درج نہیں'; (route[a] = route[a] || []).push(j); }
    const unassigned = db.prepare(`SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL
      AND status<>'Done' AND (assigned_to IS NULL OR assigned_to='')`).get().c;
    const stops = jobs.map((j) => (j.lat != null && j.lng != null) ? j.lat + ',' + j.lng
      : [j.address, j.area].filter(Boolean).join(', ')).filter(Boolean).slice(0, 10);
    const route_link = stops.length > 1
      ? 'https://www.google.com/maps/dir/' + stops.map(encodeURIComponent).join('/') : '';
    return send(res, 200, { jobs, route_link, route_by_area: Object.entries(route).map(([area, list]) => ({ area, jobs: list })),
      unassigned_count: unassigned,
      map_note: 'Map needs internet; the rest of the software works offline. / نقشے کے لیے انٹرنیٹ چاہیے؛ باقی سافٹ ویئر آف لائن چلتا ہے۔' });
  }
  const compArrived = p.match(/^\/api\/complaints\/([\w-]+)\/arrived$/);
  if (compArrived && req.method === 'POST') {
    const c = db.prepare('SELECT * FROM complaints WHERE id=? AND deleted_at IS NULL').get(compArrived[1]);
    if (!c) return send(res, 404, { error: 'Complaint not found / شکایت نہیں ملی' });
    if (!canField(user, c)) return send(res, 403, { error: 'This job is not assigned to you / یہ کام آپ کو نہیں دیا گیا' });
    db.prepare(`UPDATE complaints SET arrived_at=?, status=CASE WHEN status='Done' THEN status ELSE 'Working' END WHERE id=?`)
      .run(new Date().toISOString(), c.id);
    audit(user, 'field_arrived', c.code);
    return send(res, 200, { item: complaintOut(db.prepare('SELECT * FROM complaints WHERE id=?').get(c.id)) });
  }
  const compPhoto = p.match(/^\/api\/complaints\/([\w-]+)\/photo$/);
  if (compPhoto && req.method === 'POST') {
    const c = db.prepare('SELECT * FROM complaints WHERE id=? AND deleted_at IS NULL').get(compPhoto[1]);
    if (!c) return send(res, 404, { error: 'Complaint not found / شکایت نہیں ملی' });
    if (!canField(user, c)) return send(res, 403, { error: 'This job is not assigned to you / یہ کام آپ کو نہیں دیا گیا' });
    if (!['before', 'after'].includes(body.kind))
      return send(res, 400, { error: 'Photo kind must be before or after / تصویر قسم پہلے یا بعد ہو' });
    const m = String(body.image || '').match(/^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/);
    if (!m) return send(res, 400, { error: 'Photo did not come through properly, retake it / تصویر ٹھیک نہیں آئی، دوبارہ لیں' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 4e6) return send(res, 400, { error: 'Photo is too large / تصویر بہت بڑی ہے' });
    const dir = path.join(store.DATA_DIR, 'photos'); fs.mkdirSync(dir, { recursive: true });
    const id = crypto.randomUUID(); const file = id + (m[1] === 'png' ? '.png' : '.jpg');
    fs.writeFileSync(path.join(dir, file), buf);
    db.prepare('INSERT INTO job_photos (id,complaint_id,file,by_username,at,kind) VALUES (?,?,?,?,?,?)')
      .run(id, c.id, file, user.username, new Date().toISOString(), body.kind);
    audit(user, 'field_photo', c.code + ' ' + body.kind);
    return send(res, 201, { ok: true, photo_id: id,
      item: complaintOut(db.prepare('SELECT * FROM complaints WHERE id=?').get(c.id)) });
  }
  const jobPhotoGet = p.match(/^\/api\/job-photo\/([\w-]+)$/);
  if (jobPhotoGet && req.method === 'GET') {
    const ph = db.prepare('SELECT * FROM job_photos WHERE id=? AND deleted_at IS NULL').get(jobPhotoGet[1]);
    if (!ph) return send(res, 404, { error: 'Photo not found / تصویر نہیں ملی' });
    const file = path.join(store.DATA_DIR, 'photos', path.basename(ph.file));
    if (!fs.existsSync(file)) return send(res, 404, { error: 'Photo file missing / تصویر فائل نہیں ملی' });
    res.writeHead(200, { 'Content-Type': ph.file.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'private, max-age=3600' });
    return res.end(fs.readFileSync(file));
  }
  const compField = p.match(/^\/api\/complaints\/([\w-]+)\/field-update$/);
  if (compField && req.method === 'POST') {
    const c = db.prepare('SELECT * FROM complaints WHERE id=? AND deleted_at IS NULL').get(compField[1]);
    if (!c) return send(res, 404, { error: 'Complaint not found / شکایت نہیں ملی' });
    if (!canField(user, c)) return send(res, 403, { error: 'This job is not assigned to you / یہ کام آپ کو نہیں دیا گیا' });
    for (const f of ['gas_qty', 'cash_collected', 'cash_deposited', 'charges'])
      if (body[f] !== undefined && body[f] !== '' && !(+body[f] >= 0))
        return send(res, 400, { error: f + ' cannot be negative / منفی نہیں ہو سکتا' });
    if (body.rating !== undefined && body.rating !== '' && !(+body.rating >= 1 && +body.rating <= 5))
      return send(res, 400, { error: 'Rating must be 1-5 / درجہ بندی 1 سے 5 ہو' });
    if (body.map_url && !/^https?:\/\//i.test(String(body.map_url)))
      return send(res, 400, { error: 'Map link must start with http:// or https:// / نقشہ لنک http سے شروع ہو' });
    if (body.signature_data && !/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(String(body.signature_data)))
      return send(res, 400, { error: 'Signature image is not valid / دستخط تصویر درست نہیں' });
    if (body.signature_data && String(body.signature_data).length > 600000)
      return send(res, 400, { error: 'Signature image is too large / دستخط تصویر بہت بڑی ہے' });
    const num = (f, cur) => (body[f] === undefined || body[f] === '' ? cur : +body[f]);
    const str = (f, cur) => (body[f] === undefined ? cur : String(body[f]));
    const charges = num('charges', +c.charges || 0);
    const mapUrl = str('map_url', c.map_url || '');
    const ll = parseLatLng(mapUrl) ||
      (body.lat != null && body.lng != null ? parseLatLng(body.lat + ',' + body.lng) : null);
    const parts = Array.isArray(body.parts_used)
      ? body.parts_used.map((x) => ({ name: String(x.name || x), qty: +x.qty || 1 })).filter((x) => x.name)
      : JSON.parse(c.parts_used_json || '[]');
    const status = ['Pending', 'Assigned', 'Working', 'Done'].includes(body.status) ? body.status : c.status;
    const techUser = c.assigned_to ? db.prepare('SELECT * FROM users WHERE id=?').get(c.assigned_to) : null;
    const pctRaw = techUser && techUser.commission_percent != null ? techUser.commission_percent
      : getSettings().technician_commission_percent;
    const pct = pctRaw === '' || pctRaw == null ? null : +pctRaw;
    const commission = (pct != null && charges > 0) ? Math.round(charges * pct / 100) : c.commission_amount;
    const helperId = body.helper_id !== undefined ? (body.helper_id || null) : c.helper_id;
    const helperUser = helperId ? db.prepare('SELECT * FROM users WHERE id=?').get(helperId) : null;
    const helperPct = helperUser && helperUser.commission_percent != null ? +helperUser.commission_percent : null;
    const helperCommission = (helperPct != null && charges > 0) ? Math.round(charges * helperPct / 100) : c.helper_commission_amount;
    db.prepare(`UPDATE complaints SET address=?, area=?, job_type=?, map_url=?, lat=?, lng=?,
      gas_type=?, gas_qty=?, parts_used_json=?, old_part_returned=?, cash_collected=?, cash_deposited=?,
      charges=?, rating=?, rating_note=?, signature_name=?, signature_data=?, status=?,
      completed_at=?, commission_percent=?, commission_amount=?, helper_id=?, helper_commission_amount=?, skill_needed=?, eta_time=?, visit_result=?, parts_needed=? WHERE id=?`).run(
      str('address', c.address || ''), str('area', c.area || ''), str('job_type', c.job_type || 'Repair'),
      mapUrl, ll ? ll.lat : c.lat, ll ? ll.lng : c.lng,
      str('gas_type', c.gas_type || ''), num('gas_qty', +c.gas_qty || 0), JSON.stringify(parts),
      str('old_part_returned', c.old_part_returned || ''),
      num('cash_collected', +c.cash_collected || 0), num('cash_deposited', +c.cash_deposited || 0),
      charges, body.rating === undefined || body.rating === '' ? (c.rating || 0) : +body.rating,
      str('rating_note', c.rating_note || ''), str('signature_name', c.signature_name || ''),
      body.signature_data === undefined ? (c.signature_data || '') : String(body.signature_data),
      status, status === 'Done' ? (c.completed_at || new Date().toISOString()) : c.completed_at,
      pct != null && charges > 0 ? pct : c.commission_percent, commission, helperId, helperCommission,
      str('skill_needed', c.skill_needed || ''), str('eta_time', c.eta_time || ''),
      ['fixed_first_visit','second_visit','customer_not_home','parts_needed',''].includes(body.visit_result) ? body.visit_result : (c.visit_result || ''),
      str('parts_needed', c.parts_needed || ''), c.id);
    audit(user, 'field_update', c.code + ' status=' + status);
    const item = complaintOut(db.prepare('SELECT * FROM complaints WHERE id=?').get(c.id));
    return send(res, 200, { item, commission_note: pct == null
      ? 'This technician commission rate is not set — commission was not counted. Enter the rate in Users. / اس کاریگر کا کمیشن ریٹ درج نہیں — کمیشن نہیں گنا گیا۔ صارفین سکرین سے ریٹ بھریں۔' : '' });
  }
  if (p === '/api/field-summary' && req.method === 'GET') {
    const rows = db.prepare(`SELECT coalesce(nullif(technician,''),'Unassigned / غیر تفویض شدہ') technician,
      COUNT(*) jobs, SUM(CASE WHEN status='Done' THEN 1 ELSE 0 END) done,
      SUM(CASE WHEN repeat_of<>'' THEN 1 ELSE 0 END) repeats,
      coalesce(SUM(cash_collected),0) cash_collected, coalesce(SUM(cash_deposited),0) cash_deposited,
      coalesce(SUM(cash_collected-cash_deposited),0) cash_balance,
      coalesce(SUM(commission_amount),0) commission,
      coalesce(AVG(CASE WHEN rating>0 THEN rating END),0) avg_rating
      FROM complaints WHERE deleted_at IS NULL GROUP BY technician ORDER BY jobs DESC`).all();
    const custody = {
      tools_issued: db.prepare(`SELECT tool,username,issued_at FROM tool_custody
        WHERE deleted_at IS NULL AND status='Issued' ORDER BY tool`).all(),
      cylinders_held: db.prepare(`SELECT code,gas,status,location,held_by FROM gas_cylinders
        WHERE deleted_at IS NULL AND held_by<>'' ORDER BY code`).all(),
    };
    const helpers = db.prepare(`SELECT u.name technician, u.worker_type, u.commission_percent,
      u.experience_years, u.daily_rate, COUNT(c.id) jobs,
      coalesce(SUM(c.helper_commission_amount),0) commission
      FROM users u LEFT JOIN complaints c ON c.helper_id=u.id AND c.deleted_at IS NULL
      WHERE u.deleted_at IS NULL GROUP BY u.id ORDER BY u.worker_type, u.name`).all();
    return send(res, 200, { technicians: rows, helpers, custody,
      commission_percent: getSettings().technician_commission_percent });
  }
  const compWaTech = p.match(/^\/api\/complaints\/([\w-]+)\/whatsapp-technician$/);
  if (compWaTech && req.method === 'POST') {
    /* Tayyar message + wa.me link sirf — auto-send nahi, operator dabaye to WhatsApp khulta hai. */
    const c = db.prepare('SELECT * FROM complaints WHERE id=? AND deleted_at IS NULL').get(compWaTech[1]);
    if (!c) return send(res, 404, { error: 'Complaint not found / شکایت نہیں ملی' });
    if (!c.assigned_to) return send(res, 400, { error: 'Assign a technician first / پہلے کاریگر تفویض کریں' });
    const tech = db.prepare('SELECT * FROM users WHERE id=? AND deleted_at IS NULL').get(c.assigned_to);
    const mobile = String((tech && tech.whatsapp) || '').replace(/\D/g, '');
    if (!mobile) return send(res, 400, { error: 'Technician WhatsApp number is not saved — add it in Users / کاریگر کا واٹس ایپ نمبر درج نہیں — صارفین میں شامل کریں' });
    const item = complaintOut(c);
    const message = ['Assalam-o-Alaikum ' + tech.name + ', Alfa Electronics field job / فیلڈ کام',
      'Complaint / شکایت: ' + c.code + ' (' + (c.job_type || 'Repair') + ')',
      'Customer / گاہک: ' + c.customer_name + ' — ' + c.mobile,
      'Item / چیز: ' + c.item + ' ' + (c.brand || '') + ' ' + (c.model || ''),
      'Fault / خرابی: ' + c.fault,
      'Area / علاقہ: ' + (c.area || '-'),
      'Address / پتہ: ' + (c.address || '-'),
      item.directions_link ? 'Map / نقشہ: ' + item.directions_link : '',
      'The complaint is synced in the app — press Arrived when you reach. / ایپ میں شکایت آ گئی ہے — پہنچ کر بٹن دبائیں۔']
      .filter(Boolean).join('\n');
    const intl = mobile.startsWith('92') ? mobile : (mobile.startsWith('0') ? '92' + mobile.slice(1) : mobile);
    const link = 'https://wa.me/' + intl + '?text=' + encodeURIComponent(message);
    db.prepare('INSERT INTO communication_log (id,channel,mobile,subject,message,status,by_username,at) VALUES (?,?,?,?,?,?,?,?)')
      .run(crypto.randomUUID(), 'WhatsApp', mobile, 'Field job ' + c.code + ' -> ' + tech.username, message, 'Prepared', user.username, new Date().toISOString());
    audit(user, 'whatsapp_technician_prepare', c.code + ' -> ' + tech.username);
    return send(res, 200, { link, message, technician: publicUser(tech),
      note: 'Message prepared only — not sent. Press the button to open WhatsApp. / پیغام صرف تیار ہوا ہے — بھیجا نہیں گیا۔ بٹن دبانے سے واٹس ایپ کھلے گا۔' });
  }
  const userWa = p.match(/^\/api\/users\/([\w-]+)\/whatsapp$/);
  if (userWa && req.method === 'POST') {
    if (user.role !== 'owner' && user.role !== 'admin')
      return send(res, 403, { error: 'Only owner/admin can save WhatsApp number / صرف مالک/ایڈمن نمبر درج کر سکتا ہے' });
    const r = db.prepare('UPDATE users SET whatsapp=? WHERE id=? AND deleted_at IS NULL')
      .run(String(body.whatsapp || ''), userWa[1]);
    if (!r.changes) return send(res, 404, { error: 'User not found / صارف نہیں ملا' });
    audit(user, 'user_whatsapp', userWa[1]);
    return send(res, 200, { user: publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(userWa[1])) });
  }
  const userComm = p.match(/^\/api\/users\/([\w-]+)\/commission$/);
  if (userComm && req.method === 'POST') {
    if (user.role !== 'owner' && user.role !== 'admin')
      return send(res, 403, { error: 'Only owner/admin can set commission / صرف مالک/ایڈمن کمیشن مقرر کر سکتا ہے' });
    const target = db.prepare('SELECT * FROM users WHERE id=? AND deleted_at IS NULL').get(userComm[1]);
    if (!target) return send(res, 404, { error: 'User not found / صارف نہیں ملا' });
    const pct = body.commission_percent === '' || body.commission_percent == null ? null : +body.commission_percent;
    if (pct != null && !(pct >= 0 && pct <= 100))
      return send(res, 400, { error: 'Commission must be 0-100 percent / کمیشن 0 سے 100 فیصد کے درمیان ہو' });
    const wt = ['senior','technician','trainee','helper'].includes(body.worker_type) ? body.worker_type : (target.worker_type || 'technician');
    db.prepare('UPDATE users SET commission_percent=?, worker_type=?, experience_years=?, daily_rate=?, skills=? WHERE id=?')
      .run(pct, wt, +body.experience_years || 0, +body.daily_rate || 0, body.skills !== undefined ? String(body.skills) : (target.skills || ''), target.id);
    audit(user, 'commission_set', target.username + ' ' + wt + ' ' + (pct == null ? 'khali' : pct + '%'));
    return send(res, 200, { user: publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(target.id)) });
  }
  if (p === '/api/whatsapp-prepare' && req.method === 'POST') {
    /* Sirf tayyar message + link. Bhejna owner khud WhatsApp mein karega. */
    const mobile = String(body.mobile || '').replace(/\D/g, '');
    if (!mobile || !body.message) return send(res, 400, { error: 'Mobile and message are required / موبائل اور پیغام لازم ہے' });
    const intl = mobile.startsWith('92') ? mobile : (mobile.startsWith('0') ? '92' + mobile.slice(1) : mobile);
    const link = 'https://wa.me/' + intl + '?text=' + encodeURIComponent(body.message);
    db.prepare('INSERT INTO communication_log (id,channel,mobile,subject,message,status,by_username,at) VALUES (?,?,?,?,?,?,?,?)')
      .run(crypto.randomUUID(), 'WhatsApp', mobile, body.subject || '', body.message, 'Prepared', user.username, new Date().toISOString());
    audit(user, 'whatsapp_prepare', mobile + ' ' + (body.subject || ''));
    return send(res, 200, { link, note: 'Message prepared only — not sent. Owner sends it in WhatsApp. / پیغام صرف تیار ہوا ہے — بھیجا نہیں گیا۔ مالک خود واٹس ایپ میں بھیجے گا۔' });
  }
  if ((p === '/api/import/customers' || p === '/api/import/parts') && req.method === 'POST') {
    if (user.role !== 'owner' && user.role !== 'admin') return send(res, 403, { error: 'Only owner/admin can import / صرف مالک/ایڈمن درآمد کر سکتا ہے' });
    const rows = Array.isArray(body.rows) ? body.rows.slice(0, 2000) : [];
    let added = 0, skipped = 0;
    for (const r of rows) {
      try {
        if (p.endsWith('customers')) {
          if (!r.name || !r.mobile) { skipped++; continue; }
          if (db.prepare('SELECT id FROM customers WHERE mobile=? AND deleted_at IS NULL').get(String(r.mobile))) { skipped++; continue; }
          db.prepare('INSERT INTO customers (id,code,name,mobile,address,note,created_at) VALUES (?,?,?,?,?,?,?)')
            .run(crypto.randomUUID(), 'AE-CUS-' + String(nextCounter('customer')).padStart(4, '0'),
              String(r.name), String(r.mobile), String(r.address || ''), String(r.note || ''), new Date().toISOString());
        } else {
          if (!r.name) { skipped++; continue; }
          db.prepare('INSERT INTO parts (id,code,name,brand,purchase_rate,sale_rate,stock,reorder_level,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
            .run(crypto.randomUUID(), 'AE-PART-' + new Date().getFullYear() + '-' + String(nextCounter('parts')).padStart(4, '0'),
              String(r.name), String(r.brand || ''), +r.purchase_rate || 0, +r.sale_rate || 0, +r.stock || 0, +r.reorder_level || 0, new Date().toISOString());
        }
        added++;
      } catch { skipped++; }
    }
    audit(user, 'import', p + ' added=' + added + ' skipped=' + skipped);
    return send(res, 200, { added, skipped });
  }
  /* ---- Analysis zaroori features (2026-12-14) ---- */
  if (p === '/api/invoice-from' && req.method === 'POST') {
    let src = null, total = 0, detail = '';
    if (body.type === 'complaint') { src = db.prepare('SELECT * FROM complaints WHERE id=? AND deleted_at IS NULL').get(body.id);
      if (src) { total = +src.charges || 0; detail = 'Complaint / شکایت ' + src.code + ' — ' + src.item + ' ' + (src.brand || '') + ' ' + src.fault; } }
    else if (body.type === 'pcb') { src = db.prepare('SELECT * FROM pcb_boards WHERE id=? AND deleted_at IS NULL').get(body.id);
      if (src) { total = +src.charges || 0; detail = 'PCB Board / بورڈ ' + src.code + ' — ' + src.brand + ' ' + src.model + ' ' + src.fault; } }
    if (!src) return send(res, 404, { error: 'Record not found / ریکارڈ نہیں ملا' });
    if (total <= 0) return send(res, 400, { error: 'Charges are not entered yet — enter charges first / چارجز درج نہیں — پہلے چارجز درج کریں' });
    const paidAlready = body.type === 'pcb' ? (+src.paid || 0) : (+src.cash_collected || 0);
    const inv = { id: crypto.randomUUID(),
      code: 'AE-INV-' + new Date().getFullYear() + '-' + String(nextCounter('invoices')).padStart(4, '0'),
      customer_name: src.customer_name, mobile: src.mobile, detail, total,
      paid: Math.min(paidAlready, total), source_type: body.type, source_code: src.code,
      created_at: new Date().toISOString() };
    inv.status = inv.paid >= total ? 'Paid' : 'Pending';
    db.prepare(`INSERT INTO invoices (id,code,customer_name,mobile,detail,total,paid,status,source_type,source_code,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(inv.id, inv.code, inv.customer_name, inv.mobile, inv.detail,
      inv.total, inv.paid, inv.status, inv.source_type, inv.source_code, inv.created_at);
    audit(user, 'invoice_from_' + body.type, inv.code + ' <- ' + src.code);
    return send(res, 201, { item: inv });
  }
  const coolerInst = p.match(/^\/api\/cooler-sales\/([\w-]+)\/installment$/);
  if (coolerInst && req.method === 'POST') {
    const sale = db.prepare('SELECT * FROM cooler_sales WHERE id=? AND deleted_at IS NULL').get(coolerInst[1]);
    if (!sale) return send(res, 404, { error: 'Sale not found / فروخت نہیں ملی' });
    const list = JSON.parse(sale.installments_json || '[]');
    const ins = list.find((x) => x.n === +body.n) || list.find((x) => !x.paid);
    if (!ins) return send(res, 400, { error: 'No unpaid installment / کوئی باقی قسط نہیں' });
    if (ins.paid) return send(res, 400, { error: 'This installment is already paid / یہ قسط ادا ہو چکی ہے' });
    const amount = +body.amount || +ins.amount || 0;
    ins.paid = true; ins.paid_at = new Date().toISOString().slice(0, 10); ins.paid_amount = amount;
    const newPaid = (+sale.paid || 0) + amount;
    db.prepare('UPDATE cooler_sales SET installments_json=?, paid=? WHERE id=?')
      .run(JSON.stringify(list), newPaid, sale.id);
    db.prepare(`INSERT INTO payments (id,customer_name,amount,method,at,note,collected_by)
      VALUES (?,?,?,?,?,?,?)`).run(crypto.randomUUID(), sale.customer_name, amount,
      body.method || 'Cash', new Date().toISOString(),
      'Installment / قسط ' + ins.n + ' — ' + sale.serial, user.username);
    audit(user, 'installment_collect', sale.serial + ' qist ' + ins.n + ' Rs ' + amount);
    return send(res, 200, { item: { ...sale, paid: newPaid, installments: list },
      balance: Math.max(0, (+sale.price || 0) - newPaid) });
  }
  const coolerDel = p.match(/^\/api\/cooler-sales\/([\w-]+)\/delivery$/);
  if (coolerDel && req.method === 'POST') {
    const sale = db.prepare('SELECT * FROM cooler_sales WHERE id=? AND deleted_at IS NULL').get(coolerDel[1]);
    if (!sale) return send(res, 404, { error: 'Sale not found / فروخت نہیں ملی' });
    const st = body.status === 'Delivered' ? 'Delivered' : 'Pending';
    db.prepare('UPDATE cooler_sales SET delivery_status=?, delivery_date=? WHERE id=?')
      .run(st, st === 'Delivered' ? new Date().toISOString().slice(0, 10) : '', sale.id);
    audit(user, 'cooler_delivery', sale.serial + ' -> ' + st);
    return send(res, 200, { item: db.prepare('SELECT * FROM cooler_sales WHERE id=?').get(sale.id) });
  }
  if (p === '/api/vendor-ledger') {
    const rows = db.prepare(`SELECT vendor_name, COUNT(*) bills, coalesce(SUM(amount),0) total,
      coalesce(SUM(coalesce(paid,0)),0) paid FROM purchases WHERE deleted_at IS NULL
      GROUP BY vendor_name ORDER BY (total-paid) DESC`).all()
      .map((r) => ({ ...r, balance: r.total - r.paid }));
    return send(res, 200, { vendors: rows,
      total_balance: rows.reduce((a, r) => a + Math.max(0, r.balance), 0) });
  }
  if (p === '/api/reorder-list') {
    const items = db.prepare(`SELECT code,name,brand,stock,reorder_level,purchase_rate,shelf,unit
      FROM parts WHERE deleted_at IS NULL AND stock<=reorder_level ORDER BY stock ASC`).all()
      .map((x) => ({ ...x, order_qty: Math.max(1, Math.ceil((+x.reorder_level || 0) * 2 - (+x.stock || 0))) }));
    return send(res, 200, { items, count: items.length });
  }
  /* Offline technician sync: WhatsApp wala complaint number enter karke
     offline kaam phone mein save, office link hotay hi yahan sync.
     Takrao: purana data zaya nahi — payload sync_log mein mehfooz,
     server par mukammal (Done) kaam offline purani entry se nahi badalta. */
  if (p === '/api/offline-sync' && req.method === 'POST') {
    const entries = Array.isArray(body.entries) ? body.entries.slice(0, 50) : [];
    if (!entries.length) return send(res, 400, { error: 'No offline entry / کوئی آف لائن اندراج نہیں' });
    const results = [];
    for (const e of entries) {
      const clientId = String(e.client_id || '');
      if (!clientId || !e.complaint_code) { results.push({ client_id: clientId, result: 'rejected' }); continue; }
      const dup = db.prepare('SELECT result FROM sync_log WHERE client_id=?').get(clientId);
      if (dup) { results.push({ client_id: clientId, result: 'already_synced' }); continue; }
      const c = db.prepare('SELECT * FROM complaints WHERE code=? AND deleted_at IS NULL').get(String(e.complaint_code).trim());
      let result = 'synced';
      if (!c) result = 'complaint_not_found';
      else {
        const conflict = c.status === 'Done' && e.at && c.completed_at && String(e.at) < String(c.completed_at);
        if (conflict) result = 'conflict_kept_server';
        else {
          db.prepare(`UPDATE complaints SET
            arrived_at=coalesce(arrived_at,?), gas_type=?, gas_qty=?, parts_used_json=?,
            old_part_returned=?, charges=?, cash_collected=?, rating=?, rating_note=?,
            signature_name=?, status=?, completed_at=?, visit_result=? WHERE id=?`).run(
            e.arrived_at || null, e.gas_type || c.gas_type || '', +e.gas_qty || c.gas_qty || 0,
            JSON.stringify(Array.isArray(e.parts_used) ? e.parts_used : JSON.parse(c.parts_used_json || '[]')),
            e.old_part_returned || c.old_part_returned || '',
            +e.charges || c.charges || 0, +e.cash_collected || c.cash_collected || 0,
            +e.rating || c.rating || 0, e.rating_note || c.rating_note || '',
            e.signature_name || c.signature_name || '',
            ['Assigned','Working','Done'].includes(e.status) ? e.status : c.status,
            e.status === 'Done' ? (c.completed_at || e.at || new Date().toISOString()) : c.completed_at,
            ['fixed_first_visit','second_visit','customer_not_home','parts_needed'].includes(e.visit_result) ? e.visit_result : (c.visit_result || ''), c.id);
        }
        for (const ph of (Array.isArray(e.photos) ? e.photos.slice(0, 4) : [])) {
          const m = String(ph.image || '').match(/^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/);
          if (!m || !['before','after'].includes(ph.kind)) continue;
          const buf = Buffer.from(m[2], 'base64'); if (buf.length > 4e6) continue;
          const dir = path.join(store.DATA_DIR, 'photos'); fs.mkdirSync(dir, { recursive: true });
          const pid = crypto.randomUUID(); const file = pid + (m[1] === 'png' ? '.png' : '.jpg');
          fs.writeFileSync(path.join(dir, file), buf);
          db.prepare('INSERT INTO job_photos (id,complaint_id,file,by_username,at,kind) VALUES (?,?,?,?,?,?)')
            .run(pid, c.id, file, user.username, e.at || new Date().toISOString(), ph.kind);
        }
      }
      db.prepare('INSERT INTO sync_log (id,client_id,complaint_code,username,payload_json,result,at,created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(crypto.randomUUID(), clientId, String(e.complaint_code), user.username,
          JSON.stringify({ ...e, photos: (e.photos || []).map((x) => ({ kind: x.kind })) }),
          result, e.at || '', new Date().toISOString());
      audit(user, 'offline_sync', e.complaint_code + ' -> ' + result);
      results.push({ client_id: clientId, complaint_code: e.complaint_code, result });
    }
    return send(res, 200, { results, synced: results.filter((r) => r.result === 'synced').length });
  }
  if (p === '/api/validator') {
    const one = (sql) => { try { return db.prepare(sql).get().c || 0; } catch { return 0; } };
    const settings = getSettings();
    return send(res, 200, {
      integrity: store.integrity(), backup_latest: store.backupStatus().latest,
      duplicate_mobiles: one('SELECT COUNT(*) c FROM (SELECT mobile FROM customers WHERE deleted_at IS NULL GROUP BY mobile HAVING COUNT(*)>1)'),
      customers_missing_address: one("SELECT COUNT(*) c FROM customers WHERE deleted_at IS NULL AND (address IS NULL OR address='')"),
      negative_stock: one('SELECT COUNT(*) c FROM parts WHERE deleted_at IS NULL AND stock<0'),
      invoices_overpaid: one('SELECT COUNT(*) c FROM invoices WHERE deleted_at IS NULL AND paid>total'),
      boards_no_estimate: one("SELECT COUNT(*) c FROM pcb_boards WHERE deleted_at IS NULL AND stage IN ('Estimate','Approved','Repairing') AND (estimate IS NULL OR estimate=0)"),
      settings_missing: ['address','phone','whatsapp','cooler_warranty_motor_months','cooler_warranty_body_months','repair_warranty_days','pcb_warranty_days','printer','sticker_size','logo'].filter((k) => !settings[k]),
    });
  }
  if (p === '/api/calendar') {
    const soon = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
    const all = (sql, ...a) => { try { return db.prepare(sql).all(...a); } catch { return []; } };
    const sales = all('SELECT serial,customer_name,mobile,sale_date,installments_json,price,paid FROM cooler_sales WHERE deleted_at IS NULL');
    const installments_due = [];
    for (const s2 of sales) for (const ins of JSON.parse(s2.installments_json || '[]')) {
      if (ins.paid) continue;
      const due = new Date(s2.sale_date); due.setMonth(due.getMonth() + (ins.due_months || 0));
      if (due.toISOString().slice(0, 10) <= soon)
        installments_due.push({ serial: s2.serial, customer_name: s2.customer_name, mobile: s2.mobile, amount: ins.amount, due: due.toISOString().slice(0, 10) });
    }
    return send(res, 200, {
      amc_expiring: all("SELECT code,customer_name,mobile,item,end_date FROM amc WHERE deleted_at IS NULL AND status='Active' AND end_date<=? ORDER BY end_date", soon),
      next_service: all("SELECT code,customer_name,mobile,item,next_service_date FROM complaints WHERE deleted_at IS NULL AND next_service_date<>'' AND next_service_date<=? ORDER BY next_service_date", soon),
      installments_due,
      pending_boards: all("SELECT code,customer_name,mobile,stage,received_at FROM pcb_boards WHERE deleted_at IS NULL AND stage<>'Delivered' ORDER BY received_at LIMIT 20"),
      pending_complaints: all("SELECT code,customer_name,mobile,item,status,created_at FROM complaints WHERE deleted_at IS NULL AND status<>'Done' ORDER BY created_at LIMIT 20"),
      warranty_expiring: (() => { const out = [];
        for (const sl of all('SELECT serial,customer_name,mobile,sale_date,warranty_motor_months,warranty_body_months FROM cooler_sales WHERE deleted_at IS NULL')) {
          const months = Math.max(+sl.warranty_motor_months || 0, +sl.warranty_body_months || 0);
          if (!months || !sl.sale_date) continue;
          const exp = new Date(sl.sale_date); exp.setMonth(exp.getMonth() + months);
          const expStr = exp.toISOString().slice(0, 10);
          if (expStr >= new Date().toISOString().slice(0, 10) && expStr <= soon)
            out.push({ serial: sl.serial, customer_name: sl.customer_name, mobile: sl.mobile, expiry: expStr });
        } return out; })(),
    });
  }

  if (p === '/api/track-link' && req.method === 'POST') {
    const table = body.type === 'pcb' ? 'pcb_boards' : body.type === 'complaint' ? 'complaints' : null;
    if (!table) return send(res, 400, { error: 'Type must be complaint or pcb / قسم شکایت یا پی سی بی ہو' });
    const row = db.prepare(`SELECT * FROM ${table} WHERE id=? AND deleted_at IS NULL`).get(body.id);
    if (!row) return send(res, 404, { error: 'Record not found / ریکارڈ نہیں ملا' });
    const token = ensureTrackToken(table, row);
    audit(user, 'track_link', row.code);
    return send(res, 200, { token, path: '/track/' + token, code: row.code,
      note: 'Customer scans the QR to see status — the page runs from the shop computer and will not open if it is off. / گاہک کیو آر اسکین کر کے حالت دیکھے گا۔' });
  }
  if (p === '/api/profit-graph' && req.method === 'GET') {
    const one = (sql, ...a) => { try { return db.prepare(sql).get(...a).c || 0; } catch { return 0; } };
    const dayIncome = (d) => one('SELECT coalesce(SUM(amount),0) c FROM payments WHERE deleted_at IS NULL AND substr(at,1,10)=?', d)
      + one('SELECT coalesce(SUM(paid),0) c FROM cooler_sales WHERE deleted_at IS NULL AND sale_date=?', d);
    const dayOut = (d) => one('SELECT coalesce(SUM(amount),0) c FROM expenses WHERE deleted_at IS NULL AND substr(at,1,10)=?', d)
      + one('SELECT coalesce(SUM(amount),0) c FROM purchases WHERE deleted_at IS NULL AND substr(at,1,10)=?', d);
    const daily = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10);
      const income = dayIncome(d), out = dayOut(d);
      daily.push({ date: d, income, expenses: out, net: income - out });
    }
    const monthly = [];
    for (let i = 11; i >= 0; i--) {
      const dt = new Date(); dt.setDate(1); dt.setMonth(dt.getMonth() - i);
      const m = dt.toISOString().slice(0, 7);
      const income = one('SELECT coalesce(SUM(amount),0) c FROM payments WHERE deleted_at IS NULL AND substr(at,1,7)=?', m)
        + one('SELECT coalesce(SUM(paid),0) c FROM cooler_sales WHERE deleted_at IS NULL AND substr(sale_date,1,7)=?', m);
      const out = one('SELECT coalesce(SUM(amount),0) c FROM expenses WHERE deleted_at IS NULL AND substr(at,1,7)=?', m)
        + one('SELECT coalesce(SUM(amount),0) c FROM purchases WHERE deleted_at IS NULL AND substr(at,1,7)=?', m)
        + one('SELECT coalesce(SUM(paid),0) c FROM payroll WHERE deleted_at IS NULL AND month=?', m);
      monthly.push({ month: m, income, expenses: out, net: income - out });
    }
    return send(res, 200, { daily, monthly,
      note: 'Income = payments + cooler paid; out = expenses + purchases (+ payroll monthly). / آمدنی = ادائیگیاں + کولر ادا؛ خرچ = خرچہ + خریداری۔' });
  }
  if (p === '/api/backup-second' && req.method === 'POST') {
    if (user.role !== 'owner' && user.role !== 'admin') return send(res, 403, { error: 'Only owner/admin can take a backup / صرف مالک/ایڈمن بیک اپ لے سکتا ہے' });
    const target = String(body.path || getSettings().backup_second_path || '').trim();
    if (!target) return send(res, 400, { error: 'Second backup folder path is not set — enter it in Settings (e.g. USB drive folder) / دوسرا بیک اپ فولڈر درج نہیں — ترتیبات میں لکھیں' });
    try {
      const file = store.copyBackupTo(target);
      audit(user, 'backup_second', file);
      return send(res, 200, { ok: true, file });
    } catch (e) {
      return send(res, 400, { error: 'Second copy could not be made — check the folder/USB is connected: ' + e.message + ' / دوسری کاپی نہیں بنی — فولڈر/یو ایس بی جڑی ہوئی جانچیں' });
    }
  }

  /* Reports — asal numbers, koi farzi nahi */
  if (p === '/api/reports') {
    const one = (sql, ...a) => { try { return db.prepare(sql).get(...a).c || 0; } catch { return 0; } };
    const today = new Date().toISOString().slice(0, 10);
    return send(res, 200, {
      complaints_pending: one("SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL AND status<>'Done'"),
      complaints_today: one('SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL AND substr(created_at,1,10)=?', today),
      invoices_pending_amount: one('SELECT coalesce(SUM(total-paid),0) c FROM invoices WHERE deleted_at IS NULL'),
      collection_today: one('SELECT coalesce(SUM(amount),0) c FROM payments WHERE deleted_at IS NULL AND substr(at,1,10)=?', today),
      expenses_total: one('SELECT coalesce(SUM(amount),0) c FROM expenses WHERE deleted_at IS NULL'),
      sales_total: one('SELECT coalesce(SUM(price),0) c FROM cooler_sales WHERE deleted_at IS NULL'),
      low_stock: db.prepare('SELECT code,name,stock,reorder_level FROM parts WHERE deleted_at IS NULL AND stock<=reorder_level').all(),
      cooler_stock: one('SELECT coalesce(SUM(stock),0) c FROM cooler_models WHERE deleted_at IS NULL'),
      amc_active: one("SELECT COUNT(*) c FROM amc WHERE deleted_at IS NULL AND status='Active'"),
      income_total: one('SELECT coalesce(SUM(amount),0) c FROM payments WHERE deleted_at IS NULL') + one('SELECT coalesce(SUM(paid),0) c FROM cooler_sales WHERE deleted_at IS NULL'),
      purchases_total: one('SELECT coalesce(SUM(amount),0) c FROM purchases WHERE deleted_at IS NULL'),
      payroll_paid_total: one('SELECT coalesce(SUM(paid),0) c FROM payroll WHERE deleted_at IS NULL'),
      payouts_total: one('SELECT coalesce(SUM(amount),0) c FROM payouts WHERE deleted_at IS NULL'),
      roznamcha_today: (() => { try { return [
        ...db.prepare("SELECT 'Payment / ادائیگی' kind, customer_name title, amount, at FROM payments WHERE deleted_at IS NULL AND substr(at,1,10)=?").all(today),
        ...db.prepare("SELECT 'Expense / خرچہ' kind, title, amount, at FROM expenses WHERE deleted_at IS NULL AND substr(at,1,10)=?").all(today),
        ...db.prepare("SELECT 'Cooler Sale / کولر فروخت' kind, customer_name||' '||serial title, paid amount, sale_date at FROM cooler_sales WHERE deleted_at IS NULL AND sale_date=?").all(today),
      ].sort((a,b)=>String(a.at).localeCompare(String(b.at))); } catch { return []; } })(),
      technician_boards: (() => { try { return db.prepare(`SELECT u.name, COUNT(b.id) total,
        SUM(CASE WHEN b.stage='Delivered' THEN 1 ELSE 0 END) delivered FROM users u
        LEFT JOIN pcb_boards b ON b.assigned_to=u.id AND b.deleted_at IS NULL
        WHERE u.deleted_at IS NULL GROUP BY u.id`).all(); } catch { return []; } })(),
      parts_profit_stock: one('SELECT coalesce(SUM((sale_rate-purchase_rate)*stock),0) c FROM parts WHERE deleted_at IS NULL'),
      stock_moves_recent: (() => { try { return db.prepare('SELECT * FROM stock_moves ORDER BY at DESC LIMIT 20').all(); } catch { return []; } })(),
      monthly: (() => { const m = /^\d{4}-\d{2}$/.test(url.searchParams.get('month') || '')
          ? url.searchParams.get('month') : today.slice(0, 7);
        const inc = one('SELECT coalesce(SUM(amount),0) c FROM payments WHERE deleted_at IS NULL AND substr(at,1,7)=?', m);
        const exp = one('SELECT coalesce(SUM(amount),0) c FROM expenses WHERE deleted_at IS NULL AND substr(at,1,7)=?', m);
        const pur = one('SELECT coalesce(SUM(amount),0) c FROM purchases WHERE deleted_at IS NULL AND substr(at,1,7)=?', m);
        const pay = one('SELECT coalesce(SUM(paid),0) c FROM payroll WHERE deleted_at IS NULL AND month=?', m);
        return { month: m, income: inc, expenses: exp, purchases: pur, payroll_paid: pay,
          cooler_sales: one('SELECT COUNT(*) c FROM cooler_sales WHERE deleted_at IS NULL AND substr(sale_date,1,7)=?', m),
          complaints_done: one("SELECT COUNT(*) c FROM complaints WHERE deleted_at IS NULL AND status='Done' AND substr(coalesce(completed_at,''),1,7)=?", m),
          boards_delivered: one("SELECT COUNT(*) c FROM pcb_boards WHERE deleted_at IS NULL AND stage='Delivered' AND substr(coalesce(delivered_at,''),1,7)=?", m),
          net: inc - exp - pur - pay }; })(),
    });
  }
  if (p === '/api/search') {
    const q = '%' + (url.searchParams.get('q') || '').toLowerCase() + '%';
    const find = (sql) => { try { return db.prepare(sql).all(q); } catch { return []; } };
    return send(res, 200, {
      customers: find("SELECT code,name,mobile FROM customers WHERE deleted_at IS NULL AND lower(name||' '||mobile) LIKE ? LIMIT 10"),
      complaints: find("SELECT code,customer_name,mobile,status FROM complaints WHERE deleted_at IS NULL AND lower(code||' '||customer_name||' '||mobile) LIKE ? LIMIT 10"),
      boards: find("SELECT code,customer_name,mobile,stage FROM pcb_boards WHERE deleted_at IS NULL AND lower(code||' '||customer_name||' '||mobile) LIKE ? LIMIT 10"),
      cooler_sales: find("SELECT serial,customer_name,mobile,brand,model FROM cooler_sales WHERE deleted_at IS NULL AND lower(serial||' '||customer_name||' '||mobile) LIKE ? LIMIT 10"),
      parts: find("SELECT code,name,brand,stock,sale_rate FROM parts WHERE deleted_at IS NULL AND lower(code||' '||name||' '||brand) LIKE ? LIMIT 10"),
      vendors: find("SELECT name,mobile,city,category FROM vendors WHERE deleted_at IS NULL AND lower(name||' '||mobile||' '||city) LIKE ? LIMIT 10"),
      invoices: find("SELECT code,customer_name,mobile,total,paid,status FROM invoices WHERE deleted_at IS NULL AND lower(code||' '||customer_name||' '||mobile) LIKE ? LIMIT 10"),
      fault_library: find("SELECT brand,model,error_code,fault FROM fault_library WHERE deleted_at IS NULL AND lower(brand||' '||model||' '||coalesce(error_code,'')||' '||fault) LIKE ? LIMIT 10"),
    });
  }
  const expMatch = p.match(/^\/api\/export\/([a-z-]+)\.csv$/);
  if (expMatch && RES[expMatch[1]]) {
    const R = RES[expMatch[1]];
    const rowsDb = db.prepare(`SELECT * FROM ${R.table} ORDER BY rowid`).all();
    const cols = rowsDb.length ? Object.keys(rowsDb[0]) : ['id', ...R.fields];
    audit(user, 'export', expMatch[1] + '.csv');
    return sendCsv(res, 'alfa-' + expMatch[1] + '.csv', [cols, ...rowsDb.map((r) => cols.map((c) => r[c]))]);
  }

  if (p === '/api/audit') {
    const q = '%' + (url.searchParams.get('q') || '').toLowerCase() + '%';
    const act = url.searchParams.get('action') || '';
    const who = url.searchParams.get('user') || '';
    return send(res, 200, { audit: db.prepare(`SELECT * FROM audit
      WHERE lower(username||' '||action||' '||detail) LIKE ?
      AND (?='' OR action=?) AND (?='' OR username=?)
      ORDER BY at DESC LIMIT 200`).all(q, act, act, who, who)
      .map((a) => ({ ...a, user: a.username })) });
  }

  /* Lifetime: backup + export — data kabhi band na ho */
  if (p === '/api/backup' && req.method === 'GET')
    return send(res, 200, { ...store.backupStatus(), integrity: store.integrity() });
  if (p === '/api/backup' && req.method === 'POST') {
    if (user.role !== 'owner' && user.role !== 'admin') return send(res, 403, { error: 'Only owner/admin can take a backup / صرف مالک/ایڈمن بیک اپ لے سکتا ہے' });
    const file = store.manualBackup(); audit(user, 'backup', path.basename(file));
    let second = null;
    const secondPath = String(getSettings().backup_second_path || '').trim();
    if (secondPath) {
      try { second = { ok: true, file: store.copyBackupTo(secondPath) }; audit(user, 'backup_second', second.file); }
      catch (e) { second = { ok: false, error: e.message }; }
    }
    return send(res, 200, { ok: true, file: path.basename(file), second, ...store.backupStatus() });
  }
  if (p === '/api/export/customers.csv') {
    const rows = [['code','name','mobile','address','note','created_at','deleted_at'],
      ...db.prepare('SELECT code,name,mobile,address,note,created_at,deleted_at FROM customers ORDER BY created_at').all()
        .map((r) => Object.values(r))];
    audit(user, 'export', 'customers.csv');
    return sendCsv(res, 'alfa-customers.csv', rows);
  }
  if (p === '/api/export/pcb.csv') {
    const rows = [['code','customer_name','mobile','item_type','brand','model','fault','stage','received_at','estimate','charges','deleted_at'],
      ...db.prepare(`SELECT code,customer_name,mobile,item_type,brand,model,fault,stage,received_at,estimate,charges,deleted_at
        FROM pcb_boards ORDER BY received_at`).all().map((r) => Object.values(r))];
    audit(user, 'export', 'pcb.csv');
    return sendCsv(res, 'alfa-pcb-boards.csv', rows);
  }

  return send(res, 404, { error: 'Route not found / راستہ نہیں ملا' });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' }); return res.end(); }
    const trackPageMatch = url.pathname.match(/^\/track\/([a-f0-9]{18})$/);
    if (trackPageMatch && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(trackPage(trackPageMatch[1]));
    }
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (global.__ALFA_HTML && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(global.__ALFA_HTML);
    }
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const full = path.join(ROOT, 'public', path.basename(file));
    if (fs.existsSync(full)) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'text/plain' });
      return res.end(fs.readFileSync(full));
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'Server error / سرور کی خرابی' });
  }
});
let IS_SEA = false; try { IS_SEA = require('node:sea').isSea(); } catch {}
if (require.main === module || IS_SEA) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('Alfa Electronics chal raha hai: http://localhost:' + PORT +
      ' | DB: ' + store.DB_FILE + ' | Backup: ' + store.backupStatus().latest);
    if (IS_SEA && process.platform === 'win32' && !process.env.ALFA_NO_BROWSER) {
      try { require('child_process').exec('start "" "http://localhost:' + PORT + '"'); } catch {}
    }
  });
}
module.exports = { server, PCB_STAGES, validPin };
