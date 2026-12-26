'use strict';
/* Alfa Electronics — lifetime database layer.
   - SQLite (Node built-in, koi external dependency nahi, offline chalta hai)
   - Migrations: har schema tabdeeli numbered migration hai; purana data
     kabhi delete/overwrite nahi hota, sirf naye columns/tables jurte hain.
   - Soft-delete: records par deleted_at lagta hai, asal row hamesha rehti hai.
   - Rozana auto-backup: data/backups/alfa-YYYY-MM-DD.db (VACUUM INTO),
     purani backups delete nahi hotin.
   - Koi expiry/subscription lock nahi. Data owner ka hai, CSV export mojood. */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

let IS_SEA = false; try { IS_SEA = require('node:sea').isSea(); } catch {}
const DATA_DIR = process.env.ALFA_DATA_DIR ||
  (IS_SEA ? path.join(path.dirname(process.execPath), 'data') : path.join(__dirname, '..', 'data'));
const DB_FILE = path.join(DATA_DIR, 'alfa.db');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');

const MIGRATIONS = [
  { version: 1, name: 'bunyad_tables', sql: `
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, username TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL, password_hash TEXT NOT NULL, pin_hash TEXT,
      created_at TEXT NOT NULL, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      mobile TEXT NOT NULL, address TEXT DEFAULT '', note TEXT DEFAULT '',
      created_at TEXT NOT NULL, deleted_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_customers_mobile ON customers(mobile);
    CREATE TABLE IF NOT EXISTS pcb_boards (
      id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, customer_name TEXT NOT NULL,
      mobile TEXT NOT NULL, item_type TEXT NOT NULL, brand TEXT DEFAULT '',
      model TEXT DEFAULT '', fault TEXT NOT NULL, stage TEXT NOT NULL,
      received_at TEXT NOT NULL, history_json TEXT NOT NULL DEFAULT '[]',
      components_json TEXT NOT NULL DEFAULT '[]',
      estimate REAL, charges REAL, deleted_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_pcb_stage ON pcb_boards(stage);
    CREATE INDEX IF NOT EXISTS idx_pcb_received ON pcb_boards(received_at);
    CREATE TABLE IF NOT EXISTS audit (
      id TEXT PRIMARY KEY, at TEXT NOT NULL, username TEXT NOT NULL,
      action TEXT NOT NULL, detail TEXT DEFAULT '');
    CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at);
    CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL DEFAULT 0);
  ` },
  { version: 2, name: 'technician_assign_photo', sql: `
    ALTER TABLE pcb_boards ADD COLUMN assigned_to TEXT;
    CREATE INDEX IF NOT EXISTS idx_pcb_assigned ON pcb_boards(assigned_to);
    CREATE TABLE IF NOT EXISTS pcb_photos (
      id TEXT PRIMARY KEY, board_id TEXT NOT NULL, file TEXT NOT NULL,
      by_username TEXT NOT NULL, at TEXT NOT NULL, deleted_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_pcb_photos_board ON pcb_photos(board_id);
  ` },
  { version: 3, name: 'phase2_phase3_features', sql: `
    CREATE TABLE IF NOT EXISTS complaints (id TEXT PRIMARY KEY, code TEXT UNIQUE, customer_name TEXT, mobile TEXT,
      item TEXT, brand TEXT DEFAULT '', model TEXT DEFAULT '', fault TEXT, technician TEXT DEFAULT '',
      status TEXT DEFAULT 'Pending', charges REAL DEFAULT 0, created_at TEXT, completed_at TEXT, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, code TEXT UNIQUE, customer_name TEXT, mobile TEXT DEFAULT '',
      detail TEXT DEFAULT '', total REAL DEFAULT 0, paid REAL DEFAULT 0, status TEXT DEFAULT 'Pending',
      created_at TEXT, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS payments (id TEXT PRIMARY KEY, invoice_id TEXT, customer_name TEXT DEFAULT '',
      amount REAL DEFAULT 0, method TEXT DEFAULT 'Cash', at TEXT, note TEXT DEFAULT '', deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS expenses (id TEXT PRIMARY KEY, title TEXT, category TEXT DEFAULT '',
      amount REAL DEFAULT 0, at TEXT, note TEXT DEFAULT '', deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS parts (id TEXT PRIMARY KEY, code TEXT UNIQUE, name TEXT, brand TEXT DEFAULT '',
      purchase_rate REAL DEFAULT 0, sale_rate REAL DEFAULT 0, stock REAL DEFAULT 0, reorder_level REAL DEFAULT 0,
      created_at TEXT, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS stock_moves (id TEXT PRIMARY KEY, part_id TEXT, qty REAL, reason TEXT, at TEXT);
    CREATE TABLE IF NOT EXISTS cooler_models (id TEXT PRIMARY KEY, brand TEXT, model TEXT, size TEXT DEFAULT '',
      tank TEXT DEFAULT '', motor TEXT DEFAULT '', purchase_rate REAL DEFAULT 0, sale_rate REAL DEFAULT 0,
      stock REAL DEFAULT 0, created_at TEXT, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS cooler_sales (id TEXT PRIMARY KEY, code TEXT UNIQUE, customer_name TEXT, mobile TEXT,
      address TEXT DEFAULT '', model_id TEXT, brand TEXT DEFAULT '', model TEXT DEFAULT '', serial TEXT UNIQUE,
      price REAL DEFAULT 0, paid REAL DEFAULT 0, installments_json TEXT DEFAULT '[]',
      warranty_motor_months TEXT DEFAULT '', warranty_body_months TEXT DEFAULT '', sale_date TEXT, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS attendance (id TEXT PRIMARY KEY, user_id TEXT, username TEXT DEFAULT '',
      date TEXT, status TEXT DEFAULT 'Present', note TEXT DEFAULT '', deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS payroll (id TEXT PRIMARY KEY, user_id TEXT, username TEXT DEFAULT '', month TEXT,
      salary REAL DEFAULT 0, commission REAL DEFAULT 0, advance REAL DEFAULT 0, net REAL DEFAULT 0,
      paid REAL DEFAULT 0, created_at TEXT, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS payouts (id TEXT PRIMARY KEY, user_id TEXT, username TEXT DEFAULT '',
      amount REAL DEFAULT 0, week TEXT DEFAULT '', at TEXT, note TEXT DEFAULT '', deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS amc (id TEXT PRIMARY KEY, code TEXT UNIQUE, customer_name TEXT, mobile TEXT,
      item TEXT DEFAULT '', start_date TEXT, end_date TEXT, amount REAL DEFAULT 0, status TEXT DEFAULT 'Active', deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS quotes (id TEXT PRIMARY KEY, code TEXT UNIQUE, customer_name TEXT, mobile TEXT DEFAULT '',
      detail TEXT DEFAULT '', amount REAL DEFAULT 0, status TEXT DEFAULT 'Pending', created_at TEXT, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS rate_card (id TEXT PRIMARY KEY, service TEXT, rate REAL DEFAULT 0, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS vendors (id TEXT PRIMARY KEY, name TEXT, mobile TEXT DEFAULT '', address TEXT DEFAULT '', deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS purchases (id TEXT PRIMARY KEY, vendor_name TEXT, detail TEXT DEFAULT '',
      amount REAL DEFAULT 0, at TEXT, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS todos (id TEXT PRIMARY KEY, title TEXT, done INTEGER DEFAULT 0, created_at TEXT, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS fault_library (id TEXT PRIMARY KEY, brand TEXT DEFAULT '', model TEXT DEFAULT '',
      error_code TEXT DEFAULT '', fault TEXT, solution TEXT DEFAULT '', created_at TEXT, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS used_units (id TEXT PRIMARY KEY, item TEXT, brand TEXT DEFAULT '', model TEXT DEFAULT '',
      buy_rate REAL DEFAULT 0, sale_rate REAL DEFAULT 0, status TEXT DEFAULT 'Stock', deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS gas_cylinders (id TEXT PRIMARY KEY, code TEXT, gas TEXT DEFAULT '',
      status TEXT DEFAULT 'Full', location TEXT DEFAULT '', deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS fleet (id TEXT PRIMARY KEY, vehicle TEXT, number_plate TEXT DEFAULT '',
      driver TEXT DEFAULT '', status TEXT DEFAULT 'Available', deleted_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_complaints_status ON complaints(status);
    CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
    CREATE INDEX IF NOT EXISTS idx_parts_stock ON parts(stock);
  ` },
  { version: 4, name: 'baqi_features', sql: `
    ALTER TABLE pcb_boards ADD COLUMN solution TEXT DEFAULT '';
    ALTER TABLE pcb_boards ADD COLUMN approval_by TEXT DEFAULT '';
    ALTER TABLE pcb_boards ADD COLUMN approval_at TEXT;
    ALTER TABLE complaints ADD COLUMN checklist_json TEXT DEFAULT '[]';
    ALTER TABLE complaints ADD COLUMN next_service_date TEXT DEFAULT '';
    ALTER TABLE payments ADD COLUMN collected_by TEXT DEFAULT '';
    ALTER TABLE cooler_sales ADD COLUMN delivery_status TEXT DEFAULT 'Pending';
    ALTER TABLE cooler_sales ADD COLUMN delivery_date TEXT DEFAULT '';
    CREATE TABLE IF NOT EXISTS leaves (id TEXT PRIMARY KEY, username TEXT, from_date TEXT, to_date TEXT, reason TEXT DEFAULT '', status TEXT DEFAULT 'Pending', deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS shifts (id TEXT PRIMARY KEY, username TEXT, shift TEXT DEFAULT '', day TEXT DEFAULT '', note TEXT DEFAULT '', deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS tool_custody (id TEXT PRIMARY KEY, tool TEXT, username TEXT, issued_at TEXT, returned_at TEXT DEFAULT '', status TEXT DEFAULT 'Issued', deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS service_centers (id TEXT PRIMARY KEY, name TEXT, mobile TEXT DEFAULT '', address TEXT DEFAULT '', deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS warranty_claims (id TEXT PRIMARY KEY, code TEXT UNIQUE, serial TEXT, customer_name TEXT DEFAULT '', mobile TEXT DEFAULT '', fault TEXT DEFAULT '', status TEXT DEFAULT 'Open', created_at TEXT, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS communication_log (id TEXT PRIMARY KEY, channel TEXT DEFAULT 'WhatsApp', mobile TEXT DEFAULT '', subject TEXT DEFAULT '', message TEXT DEFAULT '', status TEXT DEFAULT 'Prepared', by_username TEXT DEFAULT '', at TEXT, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS job_photos (id TEXT PRIMARY KEY, complaint_id TEXT, file TEXT, by_username TEXT, at TEXT, deleted_at TEXT);
  ` },
  { version: 5, name: 'pcb_board_images_faults', sql: `
    ALTER TABLE fault_library ADD COLUMN board_type TEXT DEFAULT '';
    ALTER TABLE fault_library ADD COLUMN board_no TEXT DEFAULT '';
    ALTER TABLE fault_library ADD COLUMN cause TEXT DEFAULT '';
    ALTER TABLE fault_library ADD COLUMN checking_steps TEXT DEFAULT '';
    ALTER TABLE fault_library ADD COLUMN safety_note TEXT DEFAULT '';
    ALTER TABLE fault_library ADD COLUMN image_url TEXT DEFAULT '';
    ALTER TABLE fault_library ADD COLUMN source_url TEXT DEFAULT '';
    ALTER TABLE fault_library ADD COLUMN licence TEXT DEFAULT '';
    CREATE INDEX IF NOT EXISTS idx_fault_brand_model ON fault_library(brand,model);
  ` },
  { version: 6, name: 'fault_photo_library', sql: `
    CREATE TABLE IF NOT EXISTS fault_photos (
      id TEXT PRIMARY KEY, fault_id TEXT NOT NULL, file TEXT NOT NULL,
      by_username TEXT NOT NULL, at TEXT NOT NULL, deleted_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_fault_photos_fault ON fault_photos(fault_id);
  ` },
  { version: 7, name: 'vendors_survey_fields', sql: `
    ALTER TABLE vendors ADD COLUMN city TEXT DEFAULT '';
    ALTER TABLE vendors ADD COLUMN category TEXT DEFAULT '';
    ALTER TABLE vendors ADD COLUMN whatsapp TEXT DEFAULT '';
    ALTER TABLE vendors ADD COLUMN source_url TEXT DEFAULT '';
    ALTER TABLE vendors ADD COLUMN note TEXT DEFAULT '';
    CREATE INDEX IF NOT EXISTS idx_vendors_city ON vendors(city);
  ` },
  { version: 8, name: 'board_lab_pages', sql: `
    CREATE TABLE IF NOT EXISTS board_pages (
      id TEXT PRIMARY KEY, brand TEXT DEFAULT '', model TEXT DEFAULT '',
      board_type TEXT DEFAULT '', board_no TEXT DEFAULT '', evidence TEXT DEFAULT '',
      source_url TEXT DEFAULT '', image_url TEXT DEFAULT '', licence TEXT DEFAULT '',
      safety_note TEXT DEFAULT '', test_points TEXT DEFAULT '[]',
      tracing_flow TEXT DEFAULT '', faults_summary TEXT DEFAULT '',
      created_at TEXT, deleted_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_board_pages_brand ON board_pages(brand,model);
  ` },
  { version: 9, name: 'field_technician_tackle_maps', sql: `
    ALTER TABLE complaints ADD COLUMN address TEXT DEFAULT '';
    ALTER TABLE complaints ADD COLUMN area TEXT DEFAULT '';
    ALTER TABLE complaints ADD COLUMN job_type TEXT DEFAULT 'Repair';
    ALTER TABLE complaints ADD COLUMN assigned_to TEXT;
    ALTER TABLE complaints ADD COLUMN assigned_at TEXT;
    ALTER TABLE complaints ADD COLUMN arrived_at TEXT;
    ALTER TABLE complaints ADD COLUMN map_url TEXT DEFAULT '';
    ALTER TABLE complaints ADD COLUMN lat REAL;
    ALTER TABLE complaints ADD COLUMN lng REAL;
    ALTER TABLE complaints ADD COLUMN gas_type TEXT DEFAULT '';
    ALTER TABLE complaints ADD COLUMN gas_qty REAL DEFAULT 0;
    ALTER TABLE complaints ADD COLUMN parts_used_json TEXT DEFAULT '[]';
    ALTER TABLE complaints ADD COLUMN old_part_returned TEXT DEFAULT '';
    ALTER TABLE complaints ADD COLUMN cash_collected REAL DEFAULT 0;
    ALTER TABLE complaints ADD COLUMN cash_deposited REAL DEFAULT 0;
    ALTER TABLE complaints ADD COLUMN rating INTEGER DEFAULT 0;
    ALTER TABLE complaints ADD COLUMN rating_note TEXT DEFAULT '';
    ALTER TABLE complaints ADD COLUMN signature_name TEXT DEFAULT '';
    ALTER TABLE complaints ADD COLUMN signature_data TEXT DEFAULT '';
    ALTER TABLE complaints ADD COLUMN commission_percent REAL;
    ALTER TABLE complaints ADD COLUMN commission_amount REAL;
    ALTER TABLE complaints ADD COLUMN repeat_of TEXT DEFAULT '';
    ALTER TABLE job_photos ADD COLUMN kind TEXT DEFAULT 'before';
    ALTER TABLE gas_cylinders ADD COLUMN held_by TEXT DEFAULT '';
    CREATE INDEX IF NOT EXISTS idx_complaints_assigned ON complaints(assigned_to,status);
    CREATE INDEX IF NOT EXISTS idx_complaints_mobile_item ON complaints(mobile,item);
    CREATE INDEX IF NOT EXISTS idx_job_photos_complaint ON job_photos(complaint_id,kind);
  ` },
  { version: 10, name: 'technician_whatsapp', sql: `
    ALTER TABLE users ADD COLUMN whatsapp TEXT DEFAULT '';
  ` },
  { version: 11, name: 'analysis_zaroori_features', sql: `
    ALTER TABLE pcb_boards ADD COLUMN paid REAL DEFAULT 0;
    ALTER TABLE pcb_boards ADD COLUMN delivered_at TEXT;
    ALTER TABLE purchases ADD COLUMN paid REAL DEFAULT 0;
    ALTER TABLE invoices ADD COLUMN source_type TEXT DEFAULT '';
    ALTER TABLE invoices ADD COLUMN source_code TEXT DEFAULT '';
    ALTER TABLE attendance ADD COLUMN in_time TEXT DEFAULT '';
    ALTER TABLE attendance ADD COLUMN out_time TEXT DEFAULT '';
    ALTER TABLE amc ADD COLUMN visits_total INTEGER DEFAULT 0;
    ALTER TABLE amc ADD COLUMN visits_done INTEGER DEFAULT 0;
    ALTER TABLE used_units ADD COLUMN serial TEXT DEFAULT '';
    ALTER TABLE used_units ADD COLUMN sold_price REAL DEFAULT 0;
    ALTER TABLE used_units ADD COLUMN sold_date TEXT DEFAULT '';
    ALTER TABLE used_units ADD COLUMN customer_name TEXT DEFAULT '';
    ALTER TABLE gas_cylinders ADD COLUMN weight_kg REAL DEFAULT 0;
    ALTER TABLE gas_cylinders ADD COLUMN refill_date TEXT DEFAULT '';
    ALTER TABLE quotes ADD COLUMN valid_until TEXT DEFAULT '';
    ALTER TABLE parts ADD COLUMN unit TEXT DEFAULT '';
    ALTER TABLE parts ADD COLUMN shelf TEXT DEFAULT '';
    ALTER TABLE customers ADD COLUMN area TEXT DEFAULT '';
    CREATE INDEX IF NOT EXISTS idx_invoices_mobile ON invoices(mobile);
    CREATE INDEX IF NOT EXISTS idx_payments_at ON payments(at);
    CREATE INDEX IF NOT EXISTS idx_expenses_at ON expenses(at);
  ` },
  { version: 12, name: 'offline_sync_log', sql: `
    CREATE TABLE IF NOT EXISTS sync_log (
      id TEXT PRIMARY KEY, client_id TEXT UNIQUE, complaint_code TEXT,
      username TEXT, payload_json TEXT, result TEXT, at TEXT, created_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_sync_code ON sync_log(complaint_code);
  ` },
  { version: 13, name: 'custom_commission_per_technician', sql: `
    ALTER TABLE users ADD COLUMN commission_percent REAL;
    ALTER TABLE users ADD COLUMN worker_type TEXT DEFAULT 'technician';
    ALTER TABLE users ADD COLUMN experience_years REAL DEFAULT 0;
    ALTER TABLE users ADD COLUMN daily_rate REAL DEFAULT 0;
    ALTER TABLE complaints ADD COLUMN helper_id TEXT;
    ALTER TABLE complaints ADD COLUMN helper_commission_amount REAL;
  ` },
  { version: 14, name: 'customer_tracking_token', sql: `
    ALTER TABLE complaints ADD COLUMN track_token TEXT;
    ALTER TABLE pcb_boards ADD COLUMN track_token TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_complaints_track ON complaints(track_token);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pcb_track ON pcb_boards(track_token);
  ` },
  { version: 15, name: 'upgrade_2026_12_15', sql: `
    ALTER TABLE pcb_boards ADD COLUMN ready_at TEXT;
    ALTER TABLE parts ADD COLUMN vendor_name TEXT DEFAULT '';
    ALTER TABLE gas_cylinders ADD COLUMN tare_weight_kg REAL DEFAULT 0;
    ALTER TABLE gas_cylinders ADD COLUMN current_weight_kg REAL DEFAULT 0;
    ALTER TABLE gas_cylinders ADD COLUMN capacity_kg REAL DEFAULT 0;
    ALTER TABLE complaints ADD COLUMN route_order INTEGER DEFAULT 0;
    CREATE TABLE IF NOT EXISTS photo_annotations (
      id TEXT PRIMARY KEY, photo_type TEXT NOT NULL, photo_id TEXT NOT NULL,
      x_percent REAL NOT NULL, y_percent REAL NOT NULL, label TEXT DEFAULT '',
      voltage TEXT DEFAULT '', note TEXT DEFAULT '', by_username TEXT DEFAULT '',
      at TEXT, deleted_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_photo_ann ON photo_annotations(photo_type,photo_id);
    CREATE TABLE IF NOT EXISTS donor_parts (
      id TEXT PRIMARY KEY, source_board_code TEXT DEFAULT '', part_name TEXT NOT NULL,
      condition TEXT DEFAULT 'Tested OK', qty REAL DEFAULT 1, status TEXT DEFAULT 'Available',
      used_in_board_code TEXT DEFAULT '', note TEXT DEFAULT '', created_at TEXT, deleted_at TEXT);
    CREATE TABLE IF NOT EXISTS part_price_history (
      id TEXT PRIMARY KEY, part_id TEXT NOT NULL, purchase_rate REAL DEFAULT 0,
      sale_rate REAL DEFAULT 0, by_username TEXT DEFAULT '', at TEXT);
    CREATE INDEX IF NOT EXISTS idx_price_hist ON part_price_history(part_id,at);
    CREATE TABLE IF NOT EXISTS gas_moves (
      id TEXT PRIMARY KEY, cylinder_id TEXT NOT NULL, kind TEXT DEFAULT 'use',
      weight_before_kg REAL DEFAULT 0, weight_after_kg REAL DEFAULT 0,
      qty_kg REAL DEFAULT 0, complaint_code TEXT DEFAULT '', by_username TEXT DEFAULT '',
      note TEXT DEFAULT '', at TEXT, deleted_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_gas_moves ON gas_moves(cylinder_id,at);
  ` },
  { version: 16, name: 'service_center_full_module', sql: `
    ALTER TABLE service_centers ADD COLUMN brand TEXT DEFAULT '';
    ALTER TABLE service_centers ADD COLUMN contact_person TEXT DEFAULT '';
    ALTER TABLE service_centers ADD COLUMN whatsapp TEXT DEFAULT '';
    ALTER TABLE service_centers ADD COLUMN city TEXT DEFAULT '';
    ALTER TABLE service_centers ADD COLUMN area TEXT DEFAULT '';
    ALTER TABLE service_centers ADD COLUMN timing TEXT DEFAULT '';
    ALTER TABLE service_centers ADD COLUMN note TEXT DEFAULT '';
    ALTER TABLE service_centers ADD COLUMN created_at TEXT;
    CREATE TABLE IF NOT EXISTS sc_jobs (
      id TEXT PRIMARY KEY, code TEXT UNIQUE, center_id TEXT NOT NULL,
      source_type TEXT DEFAULT 'manual', source_id TEXT DEFAULT '', source_code TEXT DEFAULT '',
      customer_name TEXT DEFAULT '', mobile TEXT DEFAULT '', item TEXT DEFAULT '',
      brand TEXT DEFAULT '', model TEXT DEFAULT '', fault TEXT DEFAULT '',
      status TEXT DEFAULT 'Sent', forward_date TEXT, expected_date TEXT DEFAULT '',
      returned_date TEXT DEFAULT '', reference_no TEXT DEFAULT '',
      approval TEXT DEFAULT '', part_received TEXT DEFAULT '', note TEXT DEFAULT '',
      center_fee REAL DEFAULT 0, history_json TEXT DEFAULT '[]',
      created_at TEXT, deleted_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_sc_jobs_center ON sc_jobs(center_id,status);
    CREATE INDEX IF NOT EXISTS idx_sc_jobs_source ON sc_jobs(source_type,source_id);
    CREATE TABLE IF NOT EXISTS sc_payments (
      id TEXT PRIMARY KEY, center_id TEXT NOT NULL, job_id TEXT DEFAULT '',
      direction TEXT NOT NULL, amount REAL DEFAULT 0, method TEXT DEFAULT 'Cash',
      note TEXT DEFAULT '', by_username TEXT DEFAULT '', at TEXT, deleted_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_sc_pay_center ON sc_payments(center_id,at);
    CREATE INDEX IF NOT EXISTS idx_sc_pay_job ON sc_payments(job_id);
  ` },
  { version: 17, name: 'skills_cooling_board_2026_12_23', sql: `
    ALTER TABLE pcb_boards ADD COLUMN diagnosis_json TEXT DEFAULT '{}';
    ALTER TABLE pcb_boards ADD COLUMN error_code TEXT DEFAULT '';
    ALTER TABLE pcb_boards ADD COLUMN serial_no TEXT DEFAULT '';
    ALTER TABLE complaints ADD COLUMN skill_needed TEXT DEFAULT '';
    ALTER TABLE complaints ADD COLUMN eta_time TEXT DEFAULT '';
    ALTER TABLE complaints ADD COLUMN on_route_at TEXT;
    ALTER TABLE complaints ADD COLUMN visit_result TEXT DEFAULT '';
    ALTER TABLE complaints ADD COLUMN parts_needed TEXT DEFAULT '';
    ALTER TABLE users ADD COLUMN skills TEXT DEFAULT '';
    ALTER TABLE quotes ADD COLUMN lines_json TEXT DEFAULT '[]';
    ALTER TABLE quotes ADD COLUMN exclusions TEXT DEFAULT '';
    ALTER TABLE quotes ADD COLUMN allowances TEXT DEFAULT '';
    ALTER TABLE quotes ADD COLUMN deposit_amount REAL DEFAULT 0;
    ALTER TABLE quotes ADD COLUMN payment_schedule TEXT DEFAULT '';
    ALTER TABLE quotes ADD COLUMN followup_note TEXT DEFAULT '';
    ALTER TABLE rate_card ADD COLUMN unit TEXT DEFAULT '';
    ALTER TABLE rate_card ADD COLUMN category TEXT DEFAULT '';
    CREATE INDEX IF NOT EXISTS idx_complaints_visit ON complaints(visit_result,status);
  ` },
  // Aindah migrations yahan jurengi — purani kabhi edit nahi hogi.
];

let db = null;
function open() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  db = new DatabaseSync(DB_FILE);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version));
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    db.exec('BEGIN');
    try {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (version,name,applied_at) VALUES (?,?,?)')
        .run(m.version, m.name, new Date().toISOString());
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  try { require('./fault-seed').seedFaultLibrary(db); } catch (e) { console.error('fault seed:', e.message); }
  try { require('./vendor-seed').seedVendors(db); } catch (e) { console.error('vendor seed:', e.message); }
  try { require('./board-seed').seedBoardPages(db); } catch (e) { console.error('board seed:', e.message); }
  return db;
}
function get() { if (!db) open(); return db; }

function dailyBackup() {
  get();
  const day = new Date().toISOString().slice(0, 10);
  const file = path.join(BACKUP_DIR, 'alfa-' + day + '.db');
  if (!fs.existsSync(file)) {
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  }
  return file;
}
function manualBackup() {
  /* Owner "Take Backup Now" dabaye to hamesha NAyi timestamp file —
     usi din ki subah wali auto-backup wapas nahi karni. */
  get();
  const now = new Date();
  const stamp = now.toISOString().slice(0, 10) + '-' +
    String(now.getHours()).padStart(2, '0') + String(now.getMinutes()).padStart(2, '0') +
    String(now.getSeconds()).padStart(2, '0');
  let file = path.join(BACKUP_DIR, 'alfa-' + stamp + '.db');
  for (let n = 2; fs.existsSync(file); n++)
    file = path.join(BACKUP_DIR, 'alfa-' + stamp + '-' + n + '.db');
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}
function backupStatus() {
  let files = [];
  try { files = fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith('.db'))
      .sort((a, b) => fs.statSync(path.join(BACKUP_DIR, a)).mtimeMs - fs.statSync(path.join(BACKUP_DIR, b)).mtimeMs); } catch {}
  return { backup_dir: BACKUP_DIR, backups: files, latest: files[files.length - 1] || null };
}
function copyBackupTo(dir) {
  /* Doosri copy owner ke diye hue folder/USB path par — cloud account nahi,
     jo path owner Settings mein likhe wahi. Folder na bane to error wapas. */
  get();
  const target = String(dir || '').trim();
  if (!target) throw new Error('Second backup folder is not set / دوسرا بیک اپ فولڈر درج نہیں');
  fs.mkdirSync(target, { recursive: true });
  const now = new Date();
  const stamp = now.toISOString().slice(0, 10) + '-' +
    String(now.getHours()).padStart(2, '0') + String(now.getMinutes()).padStart(2, '0') +
    String(now.getSeconds()).padStart(2, '0');
  let file = path.join(target, 'alfa-second-' + stamp + '.db');
  for (let n = 2; fs.existsSync(file); n++)
    file = path.join(target, 'alfa-second-' + stamp + '-' + n + '.db');
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}
function backupHealth() {
  const st = backupStatus();
  let latestAgeHours = null, latestSize = 0;
  if (st.latest) {
    const f = path.join(BACKUP_DIR, st.latest);
    try { const s = fs.statSync(f); latestSize = s.size;
      latestAgeHours = Math.round((Date.now() - s.mtimeMs) / 360000) / 10; } catch {}
  }
  return { ...st, count: st.backups.length, latest_age_hours: latestAgeHours,
    latest_size_bytes: latestSize, integrity: integrity(),
    healthy: integrity() === 'ok' && !!st.latest };
}
function restoreDrill() {
  /* Asal data ko chhue baghair: nayi backup copy bana kar alag khol kar
     integrity + table counts check, phir drill copy hata di jati hai. */
  const file = manualBackup();
  const drill = file.replace(/\.db$/, '-drill.db');
  fs.copyFileSync(file, drill);
  try {
    const ro = new DatabaseSync(drill, { readOnly: true });
    const integ = Object.values(ro.prepare('PRAGMA integrity_check').get())[0];
    const tables = ro.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table'").get().c;
    const counts = {};
    for (const t of ['customers','pcb_boards','complaints','parts','users','board_pages','fault_library'])
      try { counts[t] = ro.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c; } catch { counts[t] = null; }
    ro.close();
    return { ok: integ === 'ok', integrity: integ, tables, counts, backup_file: path.basename(file) };
  } finally { try { fs.unlinkSync(drill); } catch {} }
}
function integrity() {
  const row = get().prepare('PRAGMA integrity_check').get();
  return row ? Object.values(row)[0] : 'unknown';
}

module.exports = { open, get, dailyBackup, manualBackup, copyBackupTo, backupStatus, backupHealth, restoreDrill, integrity, DATA_DIR, DB_FILE, BACKUP_DIR, MIGRATIONS };
