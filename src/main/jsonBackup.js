// JSON backup: dump every table to one portable file, and replace the whole database from
// such a file. Works on any better-sqlite3 handle (or our ShopDatabase wrapper, which has
// the same prepare/exec/transaction/pragma methods) so it can be tested outside Electron.
//
// File shape: { format, version, appVersion, exportedAt, tables: { name: [row, ...] },
//               sequences: { name: seq }, logo?: { ext, base64 } }
//
// Import is tolerant of version drift: tables/columns the running app does not know are
// ignored, and columns missing from an older file take their column defaults.

const fs = require('fs');
const path = require('path');

const FORMAT = 'mfb-json-backup';
const VERSION = 1;
const LOGO_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'];

function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map(r => r.name);
}

function columnNames(db, table) {
  return db.prepare(`PRAGMA table_info("${table}")`).all().map(c => c.name);
}

// Everything in the database as a plain object, ready for JSON.stringify
function buildBackup(db, appVersion) {
  const tables = {};
  for (const name of tableNames(db)) {
    tables[name] = db.prepare(`SELECT * FROM "${name}"`).all();
  }
  const sequences = {};
  for (const s of db.prepare('SELECT name, seq FROM sqlite_sequence').all()) sequences[s.name] = s.seq;

  const backup = { format: FORMAT, version: VERSION, appVersion: appVersion || null, exportedAt: new Date().toISOString(), tables, sequences };

  // The logo is a file on disk, not a column - embed it so the restored shop looks the same
  try {
    const logoPath = db.prepare('SELECT logo_path FROM shop_settings WHERE id = 1').get()?.logo_path;
    const ext = logoPath ? path.extname(logoPath).toLowerCase() : '';
    if (logoPath && LOGO_EXTS.includes(ext) && fs.existsSync(logoPath)) {
      backup.logo = { ext, base64: fs.readFileSync(logoPath).toString('base64') };
    }
  } catch (e) { /* no logo - not an error */ }
  return backup;
}

// Throws a readable Error if the file is not something we can safely import
function validateBackup(data) {
  if (!data || typeof data !== 'object' || data.format !== FORMAT) {
    throw new Error('This is not a Modern Fashion Bazaar JSON backup file');
  }
  if (typeof data.version !== 'number' || data.version > VERSION) {
    throw new Error('This backup was made by a newer version of the app - update the app first');
  }
  if (!data.tables || typeof data.tables !== 'object' || Array.isArray(data.tables)) {
    throw new Error('Backup file is damaged (no tables)');
  }
  for (const [name, rows] of Object.entries(data.tables)) {
    if (!Array.isArray(rows) || rows.some(r => !r || typeof r !== 'object' || Array.isArray(r))) {
      throw new Error(`Backup file is damaged (bad rows in "${name}")`);
    }
  }
  // Without a way to log in, the restored shop would be locked
  const users = data.tables.users || [];
  const adminRoleIds = (data.tables.roles || []).filter(r => r.role_name === 'Admin').map(r => r.id);
  if (!users.some(u => adminRoleIds.includes(u.role_id))) {
    throw new Error('Backup has no Admin user, so you could not log in after restoring it');
  }
}

function cellValue(v, table, col) {
  if (v === null || typeof v === 'string' || typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  throw new Error(`Backup file is damaged (unsupported value in ${table}.${col})`);
}

// Replace all data with the backup's. All-or-nothing: any problem rolls everything back.
// Returns { tables, rows } counts. Does not touch the logo file (see restoreLogo).
function applyBackup(db, data) {
  validateBackup(data);

  const known = tableNames(db);
  const toLoad = known.filter(t => Array.isArray(data.tables[t]));

  // Foreign keys must be OFF while tables are emptied/refilled out of dependency order
  // (the pragma cannot change inside a transaction); the check below re-validates at the end.
  db.pragma('foreign_keys = OFF');
  try {
    let rowCount = 0;
    db.transaction(() => {
      for (const t of known) db.exec(`DELETE FROM "${t}"`);
      db.exec('DELETE FROM sqlite_sequence');

      for (const t of toLoad) {
        const dbCols = columnNames(db, t);
        for (const row of data.tables[t]) {
          const cols = Object.keys(row).filter(c => dbCols.includes(c));
          if (cols.length === 0) continue;
          db.prepare(`INSERT INTO "${t}" (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
            .run(...cols.map(c => cellValue(row[c], t, c)));
          rowCount++;
        }
      }

      // Keep AUTOINCREMENT counters where they were, so ids of deleted rows are never reused
      for (const [name, seq] of Object.entries(data.sequences || {})) {
        if (!known.includes(name) || typeof seq !== 'number') continue;
        const res = db.prepare('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?').run(seq, name);
        if (res.changes === 0) db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(name, seq);
      }

      const broken = db.prepare('PRAGMA foreign_key_check').all();
      if (broken.length > 0) {
        throw new Error(`Backup is inconsistent: ${broken.length} row(s) point to records that are not in the file (e.g. in "${broken[0].table}")`);
      }
    })();
    return { tables: toLoad.length, rows: rowCount };
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

// After a successful import: put the embedded logo file back (or drop a logo path whose file is gone)
function restoreLogo(db, data, userDataDir) {
  const row = db.prepare('SELECT logo_path FROM shop_settings WHERE id = 1').get();
  if (data.logo && LOGO_EXTS.includes(data.logo.ext) && typeof data.logo.base64 === 'string' && row) {
    const dest = path.join(userDataDir, `shop-logo${data.logo.ext}`);
    fs.writeFileSync(dest, Buffer.from(data.logo.base64, 'base64'));
    db.prepare('UPDATE shop_settings SET logo_path = ? WHERE id = 1').run(dest);
  } else if (row?.logo_path && !fs.existsSync(row.logo_path)) {
    db.prepare('UPDATE shop_settings SET logo_path = NULL WHERE id = 1').run();
  }
}

module.exports = { buildBackup, validateBackup, applyBackup, restoreLogo, FORMAT, VERSION };
