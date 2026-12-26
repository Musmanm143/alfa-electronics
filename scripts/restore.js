'use strict';
/* Backup restore: node scripts/restore.js data/backups/alfa-YYYY-MM-DD.db
   Mojooda DB ko pehle alfa-before-restore-<waqt>.db mein mehfooz rakhta hai —
   restore mein bhi kuch delete nahi hota. Software band karke chalain. */
const fs = require('fs');
const path = require('path');
const src = process.argv[2];
if (!src || !fs.existsSync(src)) { console.error('Backup file dein: node scripts/restore.js <backup.db>'); process.exit(1); }
const dataDir = process.env.ALFA_DATA_DIR || path.join(__dirname, '..', 'data');
const dbFile = path.join(dataDir, 'alfa.db');
fs.mkdirSync(dataDir, { recursive: true });
if (fs.existsSync(dbFile)) {
  const keep = path.join(dataDir, 'alfa-before-restore-' + new Date().toISOString().replace(/[:.]/g, '-') + '.db');
  fs.copyFileSync(dbFile, keep);
  console.log('Mojooda DB mehfooz rakha:', keep);
}
for (const suf of ['-wal', '-shm']) { try { fs.unlinkSync(dbFile + suf); } catch {} }
fs.copyFileSync(src, dbFile);
console.log('Restore ho gaya:', src, '->', dbFile);
