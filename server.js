// JM Crew Central — standalone deployable app
// Node + Express. Storage: Postgres when DATABASE_URL is set, otherwise
// a local SQLite file (data/jmcrew.db). Photos are stored as data URLs in
// the database so the app works the same on both backends.
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------- DB layer
let db; // { get, all, run, exec, close, kind }
const usePg = !!process.env.DATABASE_URL;

if (usePg) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  const conv = (sql) => {
    let i = 0;
    return sql.replace(/\?/g, () => '$' + (++i));
  };
  db = {
    kind: 'postgres',
    get: async (sql, p = []) => (await pool.query(conv(sql), p)).rows[0] || null,
    all: async (sql, p = []) => (await pool.query(conv(sql), p)).rows,
    run: async (sql, p = []) => {
      const r = await pool.query(conv(sql), p);
      const row = r.rows && r.rows[0];
      return { lastID: row ? row.id : null, changes: r.rowCount };
    },
    exec: async (sql) => { await pool.query(sql); },
    close: async () => pool.end(),
  };
} else {
  const { DatabaseSync } = require('node:sqlite');
  const sql = new DatabaseSync(path.join(DATA_DIR, 'jmcrew.db'));
  sql.exec('PRAGMA journal_mode = WAL;');
  db = {
    kind: 'sqlite',
    get: async (s, p = []) => sql.prepare(s).get(...p) || null,
    all: async (s, p = []) => sql.prepare(s).all(...p),
    run: async (s, p = []) => {
      const r = sql.prepare(s).run(...p);
      const row = s.trim().toUpperCase().startsWith('INSERT') && s.includes('RETURNING')
        ? null : null;
      return { lastID: r.lastInsertRowid ?? null, changes: r.changes };
    },
    exec: async (s) => { sql.exec(s); },
    close: async () => sql.close(),
  };
  // SQLite RETURNING: handle inserts that ask for RETURNING id via get()
  const origRun = db.run;
  db.run = async (s, p = []) => {
    if (/RETURNING/i.test(s)) {
      const row = sql.prepare(s).get(...p);
      return { lastID: row ? row.id : null, changes: row ? 1 : 0 };
    }
    return origRun(s, p);
  };
}

const SCHEMA_SQLITE = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, role TEXT, employee_id INTEGER, created_at TEXT);
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL, position TEXT DEFAULT '', store TEXT DEFAULT '',
  salary_base REAL, commission REAL, start_date TEXT,
  code TEXT UNIQUE NOT NULL, status TEXT DEFAULT 'activo', created_at TEXT
);
CREATE TABLE IF NOT EXISTS attendance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL, date TEXT NOT NULL,
  kind TEXT DEFAULT 'trabajo',
  store_chain TEXT DEFAULT '', store_name TEXT DEFAULT '',
  checkin_time TEXT, checkout_time TEXT,
  checkin_photo_key TEXT, checkout_photo_key TEXT,
  checkin_lat REAL, checkin_lng REAL, checkout_lat REAL, checkout_lng REAL,
  note TEXT DEFAULT '',
  UNIQUE(employee_id, date)
);
CREATE TABLE IF NOT EXISTS incidences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL, type TEXT NOT NULL,
  start_date TEXT NOT NULL, end_date TEXT NOT NULL,
  detail TEXT DEFAULT '', status TEXT DEFAULT 'pendiente', created_at TEXT
);
CREATE TABLE IF NOT EXISTS credentials (
  employee_id INTEGER PRIMARY KEY,
  photo_key TEXT, nss TEXT DEFAULT '', curp TEXT DEFAULT '', rfc TEXT DEFAULT '',
  status TEXT DEFAULT 'activa', updated_at TEXT
);
CREATE TABLE IF NOT EXISTS assets (key TEXT PRIMARY KEY, data TEXT NOT NULL, kind TEXT DEFAULT '', created_at TEXT);
-- Inventarios (solo productos EcoFlow)
CREATE TABLE IF NOT EXISTS inventory_products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL, sku TEXT DEFAULT '', store TEXT DEFAULT '',
  quantity INTEGER NOT NULL DEFAULT 0, min_stock INTEGER NOT NULL DEFAULT 0,
  created_at TEXT, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS inventory_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL, type TEXT NOT NULL,
  quantity INTEGER NOT NULL, date TEXT NOT NULL,
  note TEXT DEFAULT '', by_name TEXT DEFAULT '', created_at TEXT
);
-- Evidencia de afluencia: fotos que sube el promotor como evidencia de la
-- afluencia de gente en su tienda. La foto vive en assets (kind 'afluencia',
-- clave 'afluencia_<empId>_<millis>'); esta tabla guarda a qué empleado,
-- fecha y tienda del día pertenece, para agruparlas al final del reporte.
CREATE TABLE IF NOT EXISTS afluencia_evidencias (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL, date TEXT NOT NULL,
  photo_key TEXT NOT NULL,
  store_chain TEXT DEFAULT '', store_name TEXT DEFAULT '',
  created_at TEXT
);
-- Monitoreo de afluencia (Fase 1): conteos de 5 minutos anclados a la hora
-- reloj, uno por hora, dentro de la entrada/salida reales y fuera de la
-- comida. Es COMPLEMENTARIO a la evidencia fotográfica de arriba, no la
-- sustituye. La comida la elige el promotor cada día (exactamente 1 hora) y
-- cada selección/cambio queda en el log; el cambio NO es retroactivo: los
-- registros ya guardados nunca se borran ni se esconden por mover la comida.
CREATE TABLE IF NOT EXISTS monitoreo_comidas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL, date TEXT NOT NULL,
  meal_start TEXT NOT NULL, meal_end TEXT NOT NULL,
  created_at TEXT, updated_at TEXT,
  UNIQUE(employee_id, date)
);
CREATE TABLE IF NOT EXISTS monitoreo_comida_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL, date TEXT NOT NULL,
  old_start TEXT, new_start TEXT NOT NULL,
  changed_by TEXT DEFAULT '', created_at TEXT
);
-- Un registro por empleado+fecha+periodo (clave única = idempotencia de la
-- sincronización offline). status: 'completado' (con count) u 'omitido'
-- (con motivo del catálogo y su etiqueta de reporte). El promotor no edita
-- después de guardar: solo el admin corrige, y cada corrección se audita en
-- monitoreo_correcciones.
CREATE TABLE IF NOT EXISTS monitoreo_conteos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL, date TEXT NOT NULL,
  period_start TEXT NOT NULL, period_end TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completado',
  count INTEGER,
  omit_reason TEXT DEFAULT '', omit_note TEXT DEFAULT '', omit_tag TEXT DEFAULT '',
  store_chain TEXT DEFAULT '', store_name TEXT DEFAULT '',
  client_key TEXT DEFAULT '', source TEXT DEFAULT 'online',
  created_at TEXT, updated_at TEXT,
  UNIQUE(employee_id, date, period_start)
);
CREATE TABLE IF NOT EXISTS monitoreo_correcciones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conteo_id INTEGER NOT NULL,
  employee_id INTEGER NOT NULL, date TEXT NOT NULL, period_start TEXT NOT NULL,
  field TEXT NOT NULL, old_value TEXT, new_value TEXT,
  changed_by TEXT DEFAULT 'admin', created_at TEXT
);
`;
const SCHEMA_PG = SCHEMA_SQLITE
  .replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'SERIAL PRIMARY KEY')
  .replace(/PRAGMA journal_mode = WAL;/g, '');

async function ensureColumn(table, col, def) {
  if (usePg) {
    // Postgres sí soporta ADD COLUMN IF NOT EXISTS
    await db.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col} ${def}`);
  } else {
    // El SQLite incluido no soporta IF NOT EXISTS: revisar PRAGMA primero
    const cols = await db.all(`PRAGMA table_info(${table})`);
    if (!cols.some(c => c.name === col)) await db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  }
}

async function initDb() {
  await db.exec(usePg ? SCHEMA_PG : SCHEMA_SQLITE);
  // Migración: tienda elegida en el check-in (bases ya creadas antes de esta columna)
  await ensureColumn('attendance', 'store_chain', "TEXT DEFAULT ''");
  await ensureColumn('attendance', 'store_name', "TEXT DEFAULT ''");
  // Migración: origen de la foto (cámara en vivo o galería) y hora real de la foto
  await ensureColumn('attendance', 'checkin_photo_source', "TEXT DEFAULT ''");
  await ensureColumn('attendance', 'checkin_photo_taken_at', "TEXT");
  await ensureColumn('attendance', 'checkout_photo_source', "TEXT DEFAULT ''");
  await ensureColumn('attendance', 'checkout_photo_taken_at', "TEXT");
  // Migración: integridad antifraude de comprobación/gastos — hash SHA-256 de
  // la imagen y metadatos de captura (EXIF) en JSON, por asset.
  await ensureColumn('assets', 'hash', 'TEXT');
  await ensureColumn('assets', 'meta', 'TEXT');
  // Migración: interruptor del módulo Monitoreo de afluencia por empleado
  // (default activo; el admin lo apaga por empleado sin programador).
  await ensureColumn('employees', 'monitoreo_enabled', 'INTEGER DEFAULT 1');
  // Backfill: calcular el hash de los gastos/comprobaciones subidos antes de
  // esta migración, para que el control de duplicados también los cubra.
  const pending = await db.all("SELECT key, data FROM assets WHERE kind IN ('gasto', 'comprobacion') AND (hash IS NULL OR hash = '')");
  for (const r of pending) {
    const h = hashDataUrl(r.data);
    if (h) await db.run('UPDATE assets SET hash = ? WHERE key = ?', [h, r.key]);
  }
}

// ---------------------------------------------------------------- helpers
function nowMX() {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date()).map(p => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}
function isoNow() { return new Date().toISOString(); }
function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c = '';
  for (let i = 0; i < 8; i++) c += chars[crypto.randomInt(chars.length)];
  return c;
}
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(pw, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const h = crypto.scryptSync(pw, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash));
}
function newToken() { return crypto.randomBytes(32).toString('hex'); }

async function getSetting(key) {
  const row = await db.get('SELECT value FROM settings WHERE key = ?', [key]);
  return row ? row.value : null;
}
async function setSetting(key, value) {
  if (usePg) {
    await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);
  } else {
    await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);
  }
}

// Image validation by real bytes (same rule as the Muse app: never trust the label)
function sniffImage(dataUrl) {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl || '');
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length < 12 || buf.length > 8 * 1024 * 1024) return null;
  let ext = null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ext = 'jpg';
  else if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ext = 'png';
  else if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) ext = 'gif';
  else if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') ext = 'webp';
  if (!ext) return null;
  return { ext, mime: 'image/' + (ext === 'jpg' ? 'jpeg' : ext), size: buf.length };
}

// ------------------------------------------------- integridad de comprobantes
// Hash SHA-256 de los bytes reales de la imagen (nunca de la etiqueta).
function hashDataUrl(dataUrl) {
  const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/.exec(dataUrl || '');
  if (!m) return null;
  return crypto.createHash('sha256').update(Buffer.from(m[1], 'base64')).digest('hex');
}

// Lee los metadatos de captura EXIF de un JPEG: DateTimeOriginal (tag 0x9003
// del IFD EXIF, apuntado por 0x8769), Make (0x010F) y Model (0x0110) del IFD0.
// Devuelve null si la imagen no trae nada de eso (p.ej. una captura de
// pantalla o un recibo generado/descargado, que no pasan por una cámara).
function jpegExifCapture(buf) {
  try {
    if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      const segLen = buf.readUInt16BE(i + 2);
      if (segLen < 2) break;
      if (marker === 0xe1 && buf.toString('ascii', i + 4, i + 10) === 'Exif\0\0') {
        const t = i + 10; // inicio del TIFF (offsets relativos a t)
        const le = buf.toString('ascii', t, t + 2) === 'II';
        const u16 = (p) => (le ? buf.readUInt16LE(p) : buf.readUInt16BE(p));
        const u32 = (p) => (le ? buf.readUInt32LE(p) : buf.readUInt32BE(p));
        if (u16(t + 2) !== 42) return null;
        const readIfd = (off) => {
          const entries = {};
          const n = u16(off);
          for (let k = 0; k < n; k++) {
            const e = off + 2 + k * 12;
            const type = u16(e + 2), cnt = u32(e + 4);
            const typeSize = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 }[type] || 1;
            const valOff = (cnt * typeSize <= 4) ? e + 8 : t + u32(e + 8);
            entries[u16(e)] = { type, cnt, valOff };
          }
          return entries;
        };
        const ascii = (ent) => {
          if (!ent) return null;
          let s = '';
          for (let k = 0; k < ent.cnt; k++) { const c = buf[ent.valOff + k]; if (!c) break; s += String.fromCharCode(c); }
          return s.trim() || null;
        };
        const ifd0 = readIfd(t + u32(t + 4));
        const out = { make: ascii(ifd0[0x010f]), model: ascii(ifd0[0x0110]), datetime: null };
        if (ifd0[0x8769]) {
          const exif = readIfd(t + u32(ifd0[0x8769].valOff));
          const raw = ascii(exif[0x9003]);
          const m = raw && /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(raw);
          if (m) out.datetime = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
        }
        return (out.make || out.model || out.datetime) ? out : null;
      }
      i += 2 + segLen;
    }
  } catch { /* sin EXIF válido */ }
  return null;
}

function cleanMetaStr(v, max = 80) {
  return (typeof v === 'string' && v.trim()) ? v.trim().slice(0, max) : null;
}

// Junta los metadatos de captura de una foto de comprobación/gasto: los que
// manda el cliente (leídos del archivo original ANTES de que el navegador lo
// re-codifique, porque el canvas pierde el EXIF) y, como respaldo, los que se
// pueden leer aquí de los bytes subidos. sin_exif/captura_dudosa: sin fecha
// EXIF y sin marca/modelo de cámara. NO bloquea la subida (un recibo de Uber
// descargado legítimamente no trae EXIF): solo marca el asset para revisión.
function captureMetaForUpload(dataUrl, body) {
  const b = body || {};
  const pm = photoMetaFromBody(b);
  const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/.exec(dataUrl || '');
  const serverExif = m ? jpegExifCapture(Buffer.from(m[1], 'base64')) : null;
  const clientDt = (typeof b.exif_datetime === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(b.exif_datetime)) ? b.exif_datetime : null;
  const meta = {
    photo_source: pm.source,
    photo_taken_at: pm.takenAt || clientDt,
    exif_datetime: clientDt || (serverExif && serverExif.datetime) || null,
    exif_make: cleanMetaStr(b.exif_make) || (serverExif && serverExif.make) || null,
    exif_model: cleanMetaStr(b.exif_model) || (serverExif && serverExif.model) || null,
  };
  meta.sin_exif = !(meta.exif_datetime || meta.exif_make || meta.exif_model);
  meta.captura_dudosa = meta.sin_exif;
  return meta;
}

// Busca un gasto/comprobación ya guardado con el MISMO hash (imagen idéntica),
// de cualquier empleado y cualquier periodo. excludeKey permite que la
// comprobación única de un empleado se reemplace por sí misma.
async function findDuplicateComprobante(hash, excludeKey) {
  if (!hash) return null;
  const row = await db.get(
    "SELECT key, kind, created_at FROM assets WHERE hash = ? AND kind IN ('gasto', 'comprobacion') AND key <> ? ORDER BY created_at ASC LIMIT 1",
    [hash, excludeKey || '']);
  if (!row) return null;
  const mm = /^(?:gasto|comprobacion)_(\d+)/.exec(row.key);
  let employeeName = null;
  if (mm) {
    const e = await db.get('SELECT name FROM employees WHERE id = ?', [Number(mm[1])]);
    if (e) employeeName = e.name;
  }
  return { key: row.key, kind: row.kind, created_at: row.created_at, employee_name: employeeName };
}

function duplicateError(dup) {
  let msg = 'Este comprobante ya fue subido';
  if (dup) {
    if (dup.employee_name) msg += ` por ${dup.employee_name}`;
    if (dup.created_at) msg += ` el ${String(dup.created_at).slice(0, 10)}`;
  }
  return msg + '. No se puede subir el mismo comprobante dos veces; si es otro gasto, sube su propio comprobante.';
}

// Vista de los metadatos de captura de un asset, para las respuestas de la API.
function parseAssetMeta(row) {
  let meta = {};
  try { meta = (row && row.meta) ? JSON.parse(row.meta) : {}; } catch { meta = {}; }
  return {
    sin_exif: !!meta.sin_exif,
    captura_dudosa: !!meta.captura_dudosa,
    photo_source: meta.photo_source || null,
    photo_taken_at: meta.photo_taken_at || null,
    exif_datetime: meta.exif_datetime || null,
    exif_make: meta.exif_make || null,
    exif_model: meta.exif_model || null,
  };
}

// ---------------------------------------------------------------- app
const app = express();
app.use(express.json({ limit: '12mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function sendErr(res, code, msg) { return res.status(code).json({ ok: false, error: msg }); }

async function auth(req, res, next) {
  const tok = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!tok) return sendErr(res, 401, 'No has iniciado sesión');
  const s = await db.get('SELECT * FROM sessions WHERE token = ?', [tok]);
  if (!s) return sendErr(res, 401, 'Sesión inválida, vuelve a entrar');
  req.session = s;
  next();
}
function needAdmin(req, res, next) {
  if (req.session.role !== 'admin') return sendErr(res, 403, 'Solo el administrador puede hacer esto');
  next();
}
function needEmployeeSelf(req, res, next, employeeId) {
  if (req.session.role === 'admin') return next();
  if (req.session.role === 'employee' && req.session.employee_id === employeeId) return next();
  return sendErr(res, 403, 'No tienes permiso para esto');
}

// ---------------------------------------------------------------- state / admin
app.get('/api/health', (req, res) => res.json({ ok: true, db: db.kind }));

app.get('/api/state', async (req, res) => {
  const hasAdmin = !!(await getSetting('admin_password'));
  const cuadro = await db.get('SELECT key FROM assets WHERE key = ?', ['cuadro_pago']);
  res.json({ hasAdmin, hasCuadroPago: !!cuadro });
});

app.post('/api/admin/setup', async (req, res) => {
  const { password } = req.body || {};
  if (!password || password.length < 4) return sendErr(res, 400, 'La contraseña debe tener al menos 4 caracteres');
  if (await getSetting('admin_password')) return sendErr(res, 400, 'Ya existe una contraseña de administrador');
  await setSetting('admin_password', hashPassword(password));
  const token = newToken();
  await db.run('INSERT INTO sessions (token, role, employee_id, created_at) VALUES (?, ?, ?, ?)', [token, 'admin', null, isoNow()]);
  res.json({ ok: true, token });
});

app.post('/api/admin/login', async (req, res) => {
  const { password } = req.body || {};
  const stored = await getSetting('admin_password');
  if (!stored || !verifyPassword(password || '', stored)) return sendErr(res, 401, 'Contraseña incorrecta');
  const token = newToken();
  await db.run('INSERT INTO sessions (token, role, employee_id, created_at) VALUES (?, ?, ?, ?)', [token, 'admin', null, isoNow()]);
  res.json({ ok: true, token });
});

app.post('/api/admin/change-password', auth, needAdmin, async (req, res) => {
  const { current, next } = req.body || {};
  const stored = await getSetting('admin_password');
  if (!verifyPassword(current || '', stored || '')) return sendErr(res, 401, 'La contraseña actual no es correcta');
  if (!next || next.length < 4) return sendErr(res, 400, 'La contraseña nueva debe tener al menos 4 caracteres');
  await setSetting('admin_password', hashPassword(next));
  res.json({ ok: true });
});

// ---------------------------------------------------------------- employees
function publicEmployee(e) {
  if (!e) return null;
  return { id: e.id, name: e.name, position: e.position, store: e.store, salary_base: e.salary_base, commission: e.commission, start_date: e.start_date, code: e.code, status: e.status, created_at: e.created_at, monitoreo_enabled: e.monitoreo_enabled == null ? true : !!e.monitoreo_enabled };
}

app.post('/api/employee/login', async (req, res) => {
  const { code } = req.body || {};
  if (!code) return sendErr(res, 400, 'Escribe tu código');
  const e = await db.get('SELECT * FROM employees WHERE UPPER(code) = UPPER(?)', [String(code).trim()]);
  if (!e) return sendErr(res, 401, 'Código incorrecto');
  if (e.status !== 'activo') return sendErr(res, 401, 'Este empleado está dado de baja');
  const token = newToken();
  await db.run('INSERT INTO sessions (token, role, employee_id, created_at) VALUES (?, ?, ?, ?)', [token, 'employee', e.id, isoNow()]);
  res.json({ ok: true, token, employee: publicEmployee(e) });
});

app.get('/api/employees/me', auth, async (req, res) => {
  if (req.session.role !== 'employee') return sendErr(res, 403, 'Solo para empleados');
  const e = await db.get('SELECT * FROM employees WHERE id = ?', [req.session.employee_id]);
  res.json({ employee: publicEmployee(e) });
});

app.get('/api/employees', auth, needAdmin, async (req, res) => {
  const rows = await db.all('SELECT * FROM employees ORDER BY name');
  const out = [];
  for (const e of rows) {
    const cred = await db.get('SELECT status FROM credentials WHERE employee_id = ?', [e.id]);
    out.push({ ...publicEmployee(e), hasCredential: !!cred, credential_status: cred ? cred.status : 'sin_credencial' });
  }
  res.json({ employees: out });
});

app.post('/api/employees', auth, needAdmin, async (req, res) => {
  const { name, position = '', store = '', salary_base = null, commission = null, start_date = null } = req.body || {};
  if (!name || !String(name).trim()) return sendErr(res, 400, 'El nombre es obligatorio');
  let code = makeCode();
  for (let i = 0; i < 5; i++) {
    const exists = await db.get('SELECT id FROM employees WHERE code = ?', [code]);
    if (!exists) break;
    code = makeCode();
  }
  const r = await db.run(
    'INSERT INTO employees (name, position, store, salary_base, commission, start_date, code, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
    [String(name).trim(), String(position || ''), String(store || ''), salary_base, commission, start_date, code, 'activo', isoNow()]);
  const e = await db.get('SELECT * FROM employees WHERE id = ?', [r.lastID]);
  res.json({ ok: true, employee: publicEmployee(e) });
});

app.put('/api/employees/:id', auth, needAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const { name, position, store, salary_base, commission, start_date } = req.body || {};
  const e = await db.get('SELECT * FROM employees WHERE id = ?', [id]);
  if (!e) return sendErr(res, 404, 'Empleado no encontrado');
  await db.run('UPDATE employees SET name = ?, position = ?, store = ?, salary_base = ?, commission = ?, start_date = ? WHERE id = ?',
    [name ?? e.name, position ?? e.position, store ?? e.store, salary_base ?? e.salary_base, commission ?? e.commission, start_date ?? e.start_date, id]);
  res.json({ ok: true, employee: publicEmployee(await db.get('SELECT * FROM employees WHERE id = ?', [id])) });
});

app.post('/api/employees/:id/status', auth, needAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const { status } = req.body || {};
  if (!['activo', 'baja'].includes(status)) return sendErr(res, 400, 'Estatus inválido');
  await db.run('UPDATE employees SET status = ? WHERE id = ?', [status, id]);
  res.json({ ok: true });
});

app.post('/api/employees/:id/regenerate-code', auth, needAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const code = makeCode();
  await db.run('UPDATE employees SET code = ? WHERE id = ?', [code, id]);
  res.json({ ok: true, code });
});

// Eliminar empleado por completo (para borrar pruebas): empleado, sus
// asistencias y sus fotos, credencial, incidencias, comprobante y sesiones.
app.delete('/api/employees/:id', auth, needAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const e = await db.get('SELECT id FROM employees WHERE id = ?', [id]);
  if (!e) return sendErr(res, 404, 'Empleado no encontrado');
  const photos = await db.all(
    'SELECT checkin_photo_key AS k FROM attendance WHERE employee_id = ? AND checkin_photo_key IS NOT NULL UNION SELECT checkout_photo_key FROM attendance WHERE employee_id = ? AND checkout_photo_key IS NOT NULL',
    [id, id]);
  for (const p of photos) { if (p.k) await db.run('DELETE FROM assets WHERE key = ?', [p.k]); }
  await db.run('DELETE FROM assets WHERE key = ?', ['comprobante_' + id]);
  await db.run('DELETE FROM assets WHERE key = ?', ['comprobacion_' + id]);
  for (const g of await listGastoAssets(id)) await db.run('DELETE FROM assets WHERE key = ?', [g.key]);
  for (const ev of await db.all('SELECT photo_key FROM afluencia_evidencias WHERE employee_id = ?', [id])) {
    if (ev.photo_key) await db.run('DELETE FROM assets WHERE key = ?', [ev.photo_key]);
  }
  await db.run('DELETE FROM afluencia_evidencias WHERE employee_id = ?', [id]);
  await db.run('DELETE FROM monitoreo_conteos WHERE employee_id = ?', [id]);
  await db.run('DELETE FROM monitoreo_comidas WHERE employee_id = ?', [id]);
  await db.run('DELETE FROM monitoreo_comida_log WHERE employee_id = ?', [id]);
  await db.run('DELETE FROM monitoreo_correcciones WHERE employee_id = ?', [id]);
  await db.run('DELETE FROM attendance WHERE employee_id = ?', [id]);
  await db.run('DELETE FROM credentials WHERE employee_id = ?', [id]);
  await db.run('DELETE FROM incidences WHERE employee_id = ?', [id]);
  await db.run('DELETE FROM sessions WHERE employee_id = ?', [id]);
  await db.run('DELETE FROM employees WHERE id = ?', [id]);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- uploads / images
app.post('/api/upload', auth, async (req, res) => {
  const { dataUrl, kind = '' } = req.body || {};
  const info = sniffImage(dataUrl);
  if (!info) return sendErr(res, 400, 'La foto no es una imagen válida (JPG, PNG, GIF o WebP). Si es HEIC, súbela como captura de pantalla.');
  const key = crypto.randomBytes(12).toString('hex') + '.' + info.ext;
  await db.run('INSERT INTO assets (key, data, kind, created_at) VALUES (?, ?, ?, ?)', [key, dataUrl, String(kind || ''), isoNow()]);
  res.json({ ok: true, key });
});

app.get('/api/uploads/:key', async (req, res) => {
  const row = await db.get('SELECT data FROM assets WHERE key = ?', [req.params.key]);
  if (!row) return res.status(404).send('No encontrada');
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(row.data);
  if (!m) return res.status(404).send('No encontrada');
  res.set('Content-Type', m[1]);
  res.set('Cache-Control', 'public, max-age=86400');
  res.send(Buffer.from(m[2], 'base64'));
});

// ---------------------------------------------------------------- attendance
// Origen de la foto: 'camara' (foto en vivo) o 'galeria' (elegida de la galería).
// La hora de registro sigue siendo la hora del servidor; photo_taken_at es la
// hora real de la foto (EXIF DateTimeOriginal o la hora del dispositivo).
function photoMetaFromBody(body) {
  const src = (body || {}).photo_source;
  const taken = (body || {}).photo_taken_at;
  return {
    source: src === 'galeria' ? 'galeria' : 'camara',
    takenAt: (typeof taken === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(taken)) ? taken : null,
  };
}

app.post('/api/attendance/checkin', auth, async (req, res) => {
  const { employee_id, date, photo_key, lat, lng, store_chain = '', store_name = '' } = req.body || {};
  const empId = Number(employee_id);
  if (req.session.role !== 'admin' && req.session.employee_id !== empId) return sendErr(res, 403, 'Solo puedes registrar tu propia entrada');
  if (!date || !photo_key || lat == null || lng == null) return sendErr(res, 400, 'Faltan datos: foto y ubicación son obligatorias');
  if (!String(store_chain).trim() || !String(store_name).trim()) return sendErr(res, 400, 'Elige la tienda (Office Depot o Sam\'s Club) en la que te presentas hoy');
  const chain = String(store_chain).trim(), sname = String(store_name).trim();
  if (!['Office Depot', "Sam's Club"].includes(chain)) return sendErr(res, 400, 'La tienda debe ser Office Depot o Sam\'s Club');
  const e = await db.get('SELECT * FROM employees WHERE id = ?', [empId]);
  if (!e || e.status !== 'activo') return sendErr(res, 400, 'Empleado no activo');
  const photo = await db.get('SELECT key FROM assets WHERE key = ?', [photo_key]);
  if (!photo) return sendErr(res, 400, 'La foto no se guardó, vuelve a subirla');
  const existing = await db.get('SELECT * FROM attendance WHERE employee_id = ? AND date = ?', [empId, date]);
  if (existing) {
    if (existing.kind !== 'trabajo') return sendErr(res, 400, 'Ese día ya está marcado como ' + (existing.kind === 'descanso' ? 'descanso' : 'capacitación'));
    if (existing.checkin_time) return sendErr(res, 400, 'Ya registraste tu entrada hoy');
  }
  const t = nowMX();
  const pm = photoMetaFromBody(req.body);
  if (existing) {
    await db.run('UPDATE attendance SET store_chain = ?, store_name = ?, checkin_time = ?, checkin_photo_key = ?, checkin_lat = ?, checkin_lng = ?, checkin_photo_source = ?, checkin_photo_taken_at = ? WHERE id = ?', [chain, sname, t.time, photo_key, Number(lat), Number(lng), pm.source, pm.takenAt, existing.id]);
  } else {
    await db.run('INSERT INTO attendance (employee_id, date, kind, store_chain, store_name, checkin_time, checkin_photo_key, checkin_lat, checkin_lng, checkin_photo_source, checkin_photo_taken_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [empId, date, 'trabajo', chain, sname, t.time, photo_key, Number(lat), Number(lng), pm.source, pm.takenAt]);
  }
  res.json({ ok: true, time: t.time, date: t.date });
});

app.post('/api/attendance/checkout', auth, async (req, res) => {
  const { employee_id, date, photo_key, lat, lng, store_chain = '', store_name = '' } = req.body || {};
  const empId = Number(employee_id);
  if (req.session.role !== 'admin' && req.session.employee_id !== empId) return sendErr(res, 403, 'Solo puedes registrar tu propia salida');
  if (!date || !photo_key || lat == null || lng == null) return sendErr(res, 400, 'Faltan datos: foto y ubicación son obligatorias');
  const existing = await db.get('SELECT * FROM attendance WHERE employee_id = ? AND date = ?', [empId, date]);
  if (!existing || !existing.checkin_time) return sendErr(res, 400, 'Primero registra tu entrada de hoy');
  if (existing.checkout_time) return sendErr(res, 400, 'Ya registraste tu salida hoy');
  const photo = await db.get('SELECT key FROM assets WHERE key = ?', [photo_key]);
  if (!photo) return sendErr(res, 400, 'La foto no se guardó, vuelve a subirla');
  const t = nowMX();
  const chain = String(store_chain || '').trim(), sname = String(store_name || '').trim();
  const pm = photoMetaFromBody(req.body);
  if (chain && sname) {
    if (!['Office Depot', "Sam's Club"].includes(chain)) return sendErr(res, 400, 'La tienda debe ser Office Depot o Sam\'s Club');
    await db.run('UPDATE attendance SET store_chain = ?, store_name = ?, checkout_time = ?, checkout_photo_key = ?, checkout_lat = ?, checkout_lng = ?, checkout_photo_source = ?, checkout_photo_taken_at = ? WHERE id = ?', [chain, sname, t.time, photo_key, Number(lat), Number(lng), pm.source, pm.takenAt, existing.id]);
  } else {
    await db.run('UPDATE attendance SET checkout_time = ?, checkout_photo_key = ?, checkout_lat = ?, checkout_lng = ?, checkout_photo_source = ?, checkout_photo_taken_at = ? WHERE id = ?', [t.time, photo_key, Number(lat), Number(lng), pm.source, pm.takenAt, existing.id]);
  }
  res.json({ ok: true, time: t.time, date: t.date });
});

app.post('/api/attendance/special', auth, async (req, res) => {
  const { employee_id, date, kind, note = '' } = req.body || {};
  const empId = Number(employee_id);
  if (req.session.role !== 'admin' && req.session.employee_id !== empId) return sendErr(res, 403, 'Solo puedes marcar tus propios días');
  if (!['descanso', 'capacitacion'].includes(kind)) return sendErr(res, 400, 'Tipo inválido');
  const existing = await db.get('SELECT * FROM attendance WHERE employee_id = ? AND date = ?', [empId, date]);
  if (existing) return sendErr(res, 400, 'Ese día ya tiene un registro');
  await db.run('INSERT INTO attendance (employee_id, date, kind, note) VALUES (?, ?, ?, ?)', [empId, date, kind, String(note || '')]);
  res.json({ ok: true });
});

app.get('/api/attendance', auth, async (req, res) => {
  const { start, end, employee_id } = req.query;
  let sql = `SELECT a.*, e.name AS employee_name, e.store AS store FROM attendance a JOIN employees e ON e.id = a.employee_id WHERE 1=1`;
  const params = [];
  if (req.session.role === 'employee') { sql += ' AND a.employee_id = ?'; params.push(req.session.employee_id); }
  else if (employee_id) { sql += ' AND a.employee_id = ?'; params.push(Number(employee_id)); }
  if (start) { sql += ' AND a.date >= ?'; params.push(start); }
  if (end) { sql += ' AND a.date <= ?'; params.push(end); }
  sql += ' ORDER BY a.date, e.name';
  const days = await db.all(sql, params);
  res.json({ days });
});

app.delete('/api/attendance/:id', auth, needAdmin, async (req, res) => {
  await db.run('DELETE FROM attendance WHERE id = ?', [Number(req.params.id)]);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- incidences
app.post('/api/incidences', auth, async (req, res) => {
  const { employee_id, type, start_date, end_date, detail = '' } = req.body || {};
  const empId = Number(employee_id);
  if (req.session.role !== 'admin' && req.session.employee_id !== empId) return sendErr(res, 403, 'Solo puedes registrar tus propias incidencias');
  if (!['falta', 'retardo', 'horas_extra', 'vacaciones', 'incapacidad', 'permiso'].includes(type)) return sendErr(res, 400, 'Tipo de incidencia inválido');
  if (!start_date || !end_date) return sendErr(res, 400, 'Faltan las fechas');
  const r = await db.run('INSERT INTO incidences (employee_id, type, start_date, end_date, detail, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id',
    [empId, type, start_date, end_date, String(detail || ''), 'pendiente', isoNow()]);
  res.json({ ok: true, id: r.lastID });
});

app.get('/api/incidences', auth, async (req, res) => {
  let sql = `SELECT i.*, e.name AS employee_name FROM incidences i JOIN employees e ON e.id = i.employee_id WHERE 1=1`;
  const params = [];
  if (req.session.role === 'employee') { sql += ' AND i.employee_id = ?'; params.push(req.session.employee_id); }
  sql += ' ORDER BY i.created_at DESC';
  res.json({ incidences: await db.all(sql, params) });
});

app.post('/api/incidences/:id/resolve', auth, needAdmin, async (req, res) => {
  const { status } = req.body || {};
  if (!['aprobada', 'rechazada'].includes(status)) return sendErr(res, 400, 'Estatus inválido');
  await db.run('UPDATE incidences SET status = ? WHERE id = ?', [status, Number(req.params.id)]);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- credentials
app.get('/api/credentials/:employee_id', auth, async (req, res) => {
  const empId = Number(req.params.employee_id);
  if (req.session.role !== 'admin' && req.session.employee_id !== empId) return sendErr(res, 403, 'No tienes permiso');
  const cred = await db.get('SELECT * FROM credentials WHERE employee_id = ?', [empId]);
  res.json({ credential: cred || null });
});

app.post('/api/credentials', auth, needAdmin, async (req, res) => {
  const { employee_id, photo_key, nss = '', curp = '', rfc = '' } = req.body || {};
  const empId = Number(employee_id);
  const e = await db.get('SELECT * FROM employees WHERE id = ?', [empId]);
  if (!e) return sendErr(res, 404, 'Empleado no encontrado');
  if (photo_key) {
    const photo = await db.get('SELECT key FROM assets WHERE key = ?', [photo_key]);
    if (!photo) return sendErr(res, 400, 'La foto no se guardó, vuelve a subirla');
  }
  const curpU = String(curp || '').toUpperCase();
  const rfcU = String(rfc || '').toUpperCase();
  if (usePg) {
    await db.run(`INSERT INTO credentials (employee_id, photo_key, nss, curp, rfc, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (employee_id) DO UPDATE SET photo_key = EXCLUDED.photo_key, nss = EXCLUDED.nss, curp = EXCLUDED.curp, rfc = EXCLUDED.rfc, status = 'activa', updated_at = EXCLUDED.updated_at`,
      [empId, photo_key || null, String(nss || ''), curpU, rfcU, 'activa', isoNow()]);
  } else {
    await db.run(`INSERT INTO credentials (employee_id, photo_key, nss, curp, rfc, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(employee_id) DO UPDATE SET photo_key = excluded.photo_key, nss = excluded.nss, curp = excluded.curp, rfc = excluded.rfc, status = 'activa', updated_at = excluded.updated_at`,
      [empId, photo_key || null, String(nss || ''), curpU, rfcU, 'activa', isoNow()]);
  }
  res.json({ ok: true, credential: await db.get('SELECT * FROM credentials WHERE employee_id = ?', [empId]) });
});

app.post('/api/credentials/:employee_id/status', auth, needAdmin, async (req, res) => {
  const { status } = req.body || {};
  if (!['activa', 'baja'].includes(status)) return sendErr(res, 400, 'Estatus inválido');
  await db.run('UPDATE credentials SET status = ? WHERE employee_id = ?', [status, Number(req.params.employee_id)]);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- cuadro de pago / comprobantes
app.post('/api/cuadro', auth, needAdmin, async (req, res) => {
  const { dataUrl } = req.body || {};
  const info = sniffImage(dataUrl);
  if (!info) return sendErr(res, 400, 'La imagen del cuadro de pago no es válida (JPG, PNG, GIF o WebP)');
  if (usePg) {
    await db.run('INSERT INTO assets (key, data, kind, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data', ['cuadro_pago', dataUrl, 'cuadro', isoNow()]);
  } else {
    await db.run('INSERT INTO assets (key, data, kind, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data', ['cuadro_pago', dataUrl, 'cuadro', isoNow()]);
  }
  res.json({ ok: true });
});

app.get('/api/cuadro', auth, async (req, res) => {
  const row = await db.get('SELECT data FROM assets WHERE key = ?', ['cuadro_pago']);
  res.json({ dataUrl: row ? row.data : null });
});

app.post('/api/employees/:id/comprobante', auth, needAdmin, async (req, res) => {
  const { dataUrl } = req.body || {};
  const info = sniffImage(dataUrl);
  if (!info) return sendErr(res, 400, 'El comprobante no es una imagen válida (JPG, PNG, GIF o WebP)');
  const key = 'comprobante_' + Number(req.params.id);
  if (usePg) {
    await db.run('INSERT INTO assets (key, data, kind, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data', [key, dataUrl, 'comprobante', isoNow()]);
  } else {
    await db.run('INSERT INTO assets (key, data, kind, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data', [key, dataUrl, 'comprobante', isoNow()]);
  }
  res.json({ ok: true });
});

app.get('/api/employees/:id/comprobante', auth, async (req, res) => {
  const row = await db.get('SELECT data FROM assets WHERE key = ?', ['comprobante_' + Number(req.params.id)]);
  res.json({ dataUrl: row ? row.data : null });
});

// ---------------------------------------------------------------- comprobación de gastos (la sube el empleado)
// El formato de comprobación es una sola imagen por empleado (se reemplaza al
// subir otra): clave 'comprobacion_<empId>'. Cada comprobante de gasto es su
// propia imagen: clave 'gasto_<empId>_<millis>', kind 'gasto', con created_at
// para poder ordenarlos cronológicamente en el concentrado.
function canAccessEmployee(req, empId) {
  return req.session.role === 'admin' || (req.session.role === 'employee' && req.session.employee_id === empId);
}
async function upsertAsset(key, dataUrl, kind, integrity) {
  const hash = integrity ? integrity.hash : null;
  const meta = integrity ? JSON.stringify(integrity.meta) : null;
  if (usePg) {
    await db.run('INSERT INTO assets (key, data, kind, created_at, hash, meta) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, hash = EXCLUDED.hash, meta = EXCLUDED.meta', [key, dataUrl, kind, isoNow(), hash, meta]);
  } else {
    await db.run('INSERT INTO assets (key, data, kind, created_at, hash, meta) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data, hash = excluded.hash, meta = excluded.meta', [key, dataUrl, kind, isoNow(), hash, meta]);
  }
}
async function listGastoAssets(empId) {
  const prefix = 'gasto_' + empId + '_';
  const rows = await db.all("SELECT key, data, created_at, hash, meta FROM assets WHERE kind = 'gasto'");
  return rows
    .filter(r => String(r.key).startsWith(prefix))
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')) || String(a.key).localeCompare(String(b.key)));
}

app.post('/api/employees/:id/comprobacion', auth, async (req, res) => {
  const empId = Number(req.params.id);
  if (!canAccessEmployee(req, empId)) return sendErr(res, 403, 'Solo puedes subir tu propia comprobación de gastos');
  const { dataUrl } = req.body || {};
  const info = sniffImage(dataUrl);
  if (!info) return sendErr(res, 400, 'La comprobación no es una imagen válida (JPG, PNG, GIF o WebP)');
  const key = 'comprobacion_' + empId;
  const hash = hashDataUrl(dataUrl);
  const dup = await findDuplicateComprobante(hash, key);
  if (dup) return sendErr(res, 409, duplicateError(dup));
  const meta = captureMetaForUpload(dataUrl, req.body);
  await upsertAsset(key, dataUrl, 'comprobacion', { hash, meta });
  res.json({ ok: true, sin_exif: meta.sin_exif });
});

app.get('/api/employees/:id/comprobacion', auth, async (req, res) => {
  const empId = Number(req.params.id);
  if (!canAccessEmployee(req, empId)) return sendErr(res, 403, 'No tienes permiso para esto');
  const row = await db.get('SELECT data, created_at, meta FROM assets WHERE key = ?', ['comprobacion_' + empId]);
  if (!row) return res.json({ dataUrl: null });
  res.json({ dataUrl: row.data, created_at: row.created_at, ...parseAssetMeta(row) });
});

app.post('/api/employees/:id/gastos', auth, async (req, res) => {
  const empId = Number(req.params.id);
  if (!canAccessEmployee(req, empId)) return sendErr(res, 403, 'Solo puedes subir tus propios comprobantes de gastos');
  const { dataUrl } = req.body || {};
  const info = sniffImage(dataUrl);
  if (!info) return sendErr(res, 400, 'El comprobante de gasto no es una imagen válida (JPG, PNG, GIF o WebP)');
  const hash = hashDataUrl(dataUrl);
  const dup = await findDuplicateComprobante(hash, null);
  if (dup) return sendErr(res, 409, duplicateError(dup));
  const meta = captureMetaForUpload(dataUrl, req.body);
  const created = isoNow();
  const key = 'gasto_' + empId + '_' + Date.now();
  await db.run('INSERT INTO assets (key, data, kind, created_at, hash, meta) VALUES (?, ?, ?, ?, ?, ?)', [key, dataUrl, 'gasto', created, hash, JSON.stringify(meta)]);
  res.json({ ok: true, key, created_at: created, sin_exif: meta.sin_exif });
});

app.get('/api/employees/:id/gastos', auth, async (req, res) => {
  const empId = Number(req.params.id);
  if (!canAccessEmployee(req, empId)) return sendErr(res, 403, 'No tienes permiso para esto');
  const gastos = await listGastoAssets(empId);
  res.json({ gastos: gastos.map(g => ({ key: g.key, created_at: g.created_at, dataUrl: g.data, ...parseAssetMeta(g) })) });
});

app.delete('/api/employees/:id/gastos/:key', auth, async (req, res) => {
  const empId = Number(req.params.id);
  if (!canAccessEmployee(req, empId)) return sendErr(res, 403, 'Solo puedes borrar tus propios comprobantes de gastos');
  const key = String(req.params.key || '');
  if (!key.startsWith('gasto_' + empId + '_')) return sendErr(res, 404, 'Comprobante de gasto no encontrado');
  const row = await db.get("SELECT key FROM assets WHERE key = ? AND kind = 'gasto'", [key]);
  if (!row) return sendErr(res, 404, 'Comprobante de gasto no encontrado');
  await db.run('DELETE FROM assets WHERE key = ?', [key]);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- evidencia de afluencia
// Fotos que sube el promotor como evidencia de la afluencia de gente en su
// tienda. Siguen el mismo patrón que los comprobantes de gastos: la imagen es
// un asset kind 'afluencia' con clave 'afluencia_<empId>_<millis>', con hash
// y metadatos de captura (EXIF) guardados, y su fila en afluencia_evidencias
// liga la foto con el empleado, la fecha y la tienda de ese día (la elegida
// en el check-in; si aún no hay check-in, queda vacía y se muestra la tienda
// asignada al empleado). NO se bloquean duplicados: dos fotos de la misma
// tienda concurrida pueden ser legítimamente casi iguales. Las evidencias
// aparecen agrupadas por fecha y empleado al FINAL del concentrado, en la
// sección "Evidencia de afluencia".
async function listAfluenciaRows(filter) {
  const f = filter || {};
  let sql = `SELECT ev.*, e.name AS employee_name, e.store AS assigned_store
             FROM afluencia_evidencias ev JOIN employees e ON e.id = ev.employee_id WHERE 1=1`;
  const params = [];
  if (f.employeeId) { sql += ' AND ev.employee_id = ?'; params.push(f.employeeId); }
  if (f.date) { sql += ' AND ev.date = ?'; params.push(f.date); }
  if (f.start) { sql += ' AND ev.date >= ?'; params.push(f.start); }
  if (f.end) { sql += ' AND ev.date <= ?'; params.push(f.end); }
  sql += ' ORDER BY ev.date, e.name, ev.id';
  return db.all(sql, params);
}

app.post('/api/employees/:id/afluencia', auth, async (req, res) => {
  const empId = Number(req.params.id);
  if (!canAccessEmployee(req, empId)) return sendErr(res, 403, 'Solo puedes subir tu propia evidencia de afluencia');
  const { dataUrl, date } = req.body || {};
  const info = sniffImage(dataUrl);
  if (!info) return sendErr(res, 400, 'La foto de evidencia no es una imagen válida (JPG, PNG, GIF o WebP)');
  const e = await db.get('SELECT * FROM employees WHERE id = ?', [empId]);
  if (!e || e.status !== 'activo') return sendErr(res, 400, 'Empleado no activo');
  const day = (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) ? date : nowMX().date;
  // Tienda del día: la del registro de asistencia de esa fecha, si ya existe.
  const att = await db.get('SELECT store_chain, store_name FROM attendance WHERE employee_id = ? AND date = ?', [empId, day]);
  const chain = att ? String(att.store_chain || '') : '';
  const sname = att ? String(att.store_name || '') : '';
  const created = isoNow();
  const key = 'afluencia_' + empId + '_' + Date.now();
  const hash = hashDataUrl(dataUrl);
  const meta = captureMetaForUpload(dataUrl, req.body);
  await db.run('INSERT INTO assets (key, data, kind, created_at, hash, meta) VALUES (?, ?, ?, ?, ?, ?)', [key, dataUrl, 'afluencia', created, hash, JSON.stringify(meta)]);
  const r = await db.run('INSERT INTO afluencia_evidencias (employee_id, date, photo_key, store_chain, store_name, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
    [empId, day, key, chain, sname, created]);
  res.json({ ok: true, key, id: r.lastID, date: day, created_at: created, store_chain: chain, store_name: sname, assigned_store: e.store || '', sin_exif: meta.sin_exif });
});

app.get('/api/employees/:id/afluencia', auth, async (req, res) => {
  const empId = Number(req.params.id);
  if (!canAccessEmployee(req, empId)) return sendErr(res, 403, 'No tienes permiso para esto');
  const { start, end, date } = req.query;
  const rows = await listAfluenciaRows({ employeeId: empId, start, end, date });
  const out = [];
  for (const r of rows) {
    const a = await db.get('SELECT data, meta FROM assets WHERE key = ?', [r.photo_key]);
    out.push({
      id: r.id, key: r.photo_key, date: r.date, created_at: r.created_at,
      store_chain: r.store_chain, store_name: r.store_name, assigned_store: r.assigned_store,
      dataUrl: a ? a.data : null, ...(a ? parseAssetMeta(a) : {}),
    });
  }
  res.json({ evidencias: out });
});

app.delete('/api/employees/:id/afluencia/:key', auth, async (req, res) => {
  const empId = Number(req.params.id);
  if (!canAccessEmployee(req, empId)) return sendErr(res, 403, 'Solo puedes borrar tu propia evidencia de afluencia');
  const key = String(req.params.key || '');
  if (!key.startsWith('afluencia_' + empId + '_')) return sendErr(res, 404, 'Evidencia de afluencia no encontrada');
  const row = await db.get('SELECT id FROM afluencia_evidencias WHERE employee_id = ? AND photo_key = ?', [empId, key]);
  if (!row) return sendErr(res, 404, 'Evidencia de afluencia no encontrada');
  await db.run('DELETE FROM afluencia_evidencias WHERE id = ?', [row.id]);
  await db.run('DELETE FROM assets WHERE key = ?', [key]);
  res.json({ ok: true });
});

// Consulta del administrador: evidencias por rango de fechas y/o empleado,
// para la pestaña "Evidencia" del panel. Las fotos se sirven por
// /api/uploads/:key, como el resto de las imágenes.
app.get('/api/afluencia', auth, needAdmin, async (req, res) => {
  const { start, end, employee_id } = req.query;
  const rows = await listAfluenciaRows({ employeeId: employee_id ? Number(employee_id) : null, start, end });
  const out = [];
  for (const r of rows) {
    const a = await db.get('SELECT meta FROM assets WHERE key = ?', [r.photo_key]);
    out.push({
      id: r.id, key: r.photo_key, employee_id: r.employee_id, employee_name: r.employee_name,
      date: r.date, created_at: r.created_at,
      store_chain: r.store_chain, store_name: r.store_name, assigned_store: r.assigned_store,
      url: '/api/uploads/' + r.photo_key, ...(a ? parseAssetMeta(a) : {}),
    });
  }
  res.json({ evidencias: out });
});

// ---------------------------------------------------------------- monitoreo de afluencia (Fase 1)
// Conteos de afluencia por periodos cortos anclados a la HORA RELOJ (con la
// duración configurada, default 5 min: 10:00–10:05, 11:00–11:05…), uno por
// cada hora. Un periodo es EXIGIBLE solo si cae completo dentro de la
// entrada/salida REALES del registro de asistencia y fuera de la hora de
// comida que el propio promotor elige cada día (exactamente 1 hora).
// Complementa —no sustituye— al apartado "Evidencia de afluencia" (fotos).
// El empleado, fecha, cadena, sucursal y proyecto se toman del registro de
// asistencia del día (el proyecto/cliente de la app es EcoFlow); no se
// duplica ningún catálogo. La salida (checkout) NUNCA se condiciona a los
// conteos: este módulo no toca los endpoints de asistencia.

// Catálogo cerrado de motivos de omisión y su etiqueta en reportes.
// 'sin_registro' no lo elige el promotor: lo pone el sistema cuando un
// periodo exigible venció (con su tolerancia) sin ningún registro, para que
// la omisión NUNCA se excluya en silencio ni cuente como cero.
const MONITOREO_REASONS = {
  atendiendo_cliente: { label: 'Atendiendo a un cliente', tag: 'falta' },
  demostracion: { label: 'En demostración', tag: 'falta' },
  cerrando_venta: { label: 'Cerrando una venta', tag: 'falta' },
  comida: { label: 'Hora de comida', tag: 'descanso' },
  incidencia_tienda: { label: 'Incidencia en tienda', tag: 'incidencia' },
  problema_tecnico: { label: 'Problema técnico', tag: 'incidencia' },
  otro: { label: 'Otro', tag: 'falta' },
  sin_registro: { label: 'Sin registro (nadie lo capturó)', tag: 'falta' },
};
const MONITOREO_STATUS_LABELS = { completado: 'Completado', disponible: 'Disponible', pendiente: 'Pendiente', omitido: 'Omitido' };

function hhmmToMin(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v >= 0 && v < 1440 ? v : null;
}
function minToHhmm(min) {
  const v = ((Math.round(min) % 1440) + 1440) % 1440;
  return String(Math.floor(v / 60)).padStart(2, '0') + ':' + String(v % 60).padStart(2, '0');
}
function nowMXFull() {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date()).map(p => [p.type, p.value]));
  const hh = Number(parts.hour) % 24;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${String(hh).padStart(2, '0')}:${parts.minute}`,
    minutes: hh * 60 + Number(parts.minute),
    seconds: Number(parts.second) || 0,
  };
}

// Configuración del módulo, editable por el admin sin programador (settings).
async function getMonitoreoConfig() {
  const d = parseInt(await getSetting('monitoreo_duration_min'), 10);
  const t = parseInt(await getSetting('monitoreo_tolerance_min'), 10);
  return {
    duration_min: Number.isFinite(d) && d >= 1 && d <= 60 ? d : 5,
    tolerance_min: Number.isFinite(t) && t >= 0 && t <= 240 ? t : 10,
  };
}
function monitoreoEnabled(emp) {
  return !emp || emp.monitoreo_enabled == null ? true : !!emp.monitoreo_enabled;
}
function semaforoDe(cumplimiento) {
  if (cumplimiento == null) return { nivel: 'sin_datos', etiqueta: 'Sin datos' };
  if (cumplimiento >= 95) return { nivel: 'excelente', etiqueta: 'Excelente' };
  if (cumplimiento >= 85) return { nivel: 'aceptable', etiqueta: 'Aceptable' };
  if (cumplimiento >= 70) return { nivel: 'seguimiento', etiqueta: 'Seguimiento' };
  return { nivel: 'atencion', etiqueta: 'Atención inmediata' };
}

// Vista de un periodo: si hay registro guardado manda el registro (por eso
// mover la comida después NUNCA borra una omisión o un conteo ya pasado);
// si no hay registro, el estatus se deriva del reloj: Disponible (futuro o
// en curso), Pendiente (terminó pero sigue dentro de la tolerancia) u
// Omitido sin registro (venció la tolerancia: se etiqueta, no se esconde).
function monitoreoPeriodView(row, pStart, pEnd, cfg, nowMin, factor) {
  const pStartMin = hhmmToMin(pStart), pEndMin = hhmmToMin(pEnd);
  if (row) {
    const status = row.status === 'omitido' ? 'omitido' : 'completado';
    const reason = status === 'omitido' ? (row.omit_reason || 'sin_registro') : '';
    return {
      period_start: pStart, period_end: pEnd, status,
      conteo_id: row.id,
      count: status === 'completado' ? row.count : null,
      omit_reason: reason,
      omit_reason_label: status === 'omitido' ? (MONITOREO_REASONS[reason] || {}).label || reason : '',
      omit_note: status === 'omitido' ? (row.omit_note || '') : '',
      omit_tag: status === 'omitido' ? (row.omit_tag || (MONITOREO_REASONS[reason] || {}).tag || 'falta') : '',
      estimada_hora: status === 'completado' && row.count != null ? Math.round(row.count * factor) : null,
      source: row.source || 'online',
    };
  }
  let status;
  if (nowMin < pEndMin) status = 'disponible';            // futuro o en curso
  else if (nowMin < pEndMin + cfg.tolerance_min) status = 'pendiente';
  else status = 'omitido';                                 // venció sin registro
  return {
    period_start: pStart, period_end: pEnd, status,
    conteo_id: null, count: null,
    omit_reason: status === 'omitido' ? 'sin_registro' : '',
    omit_reason_label: status === 'omitido' ? MONITOREO_REASONS.sin_registro.label : '',
    omit_note: '',
    omit_tag: status === 'omitido' ? MONITOREO_REASONS.sin_registro.tag : '',
    estimada_hora: null, source: null,
  };
}

// Arma el día completo de monitoreo de un empleado: asistencia, comida,
// periodos exigibles y el estatus de cada uno. nowMin es el "ahora" de
// referencia para derivar estatus: hoy = hora actual MX; días pasados = fin
// del día (todo vencido); días futuros = antes de todo (todo disponible).
async function monitoreoDay(empId, date, cfg) {
  const att = await db.get('SELECT * FROM attendance WHERE employee_id = ? AND date = ?', [empId, date]);
  const mealRow = await db.get('SELECT * FROM monitoreo_comidas WHERE employee_id = ? AND date = ?', [empId, date]);
  const conteos = await db.all('SELECT * FROM monitoreo_conteos WHERE employee_id = ? AND date = ? ORDER BY period_start', [empId, date]);
  const byStart = new Map(conteos.map(c => [c.period_start, c]));
  const now = nowMXFull();
  const nowMin = date === now.date ? now.minutes : (date < now.date ? 1440 : -1);
  const factor = 60 / cfg.duration_min;
  const out = {
    attendance: att || null,
    meal: mealRow ? { meal_start: mealRow.meal_start, meal_end: mealRow.meal_end } : null,
    periods: [], sin_salida: false,
  };
  if (!att || att.kind !== 'trabajo' || !att.checkin_time) return out;
  const inMin = hhmmToMin(att.checkin_time);
  let outMin = att.checkout_time ? hhmmToMin(att.checkout_time) : null;
  if (outMin == null) {
    // Sin salida registrada y el turno sigue abierto (hoy): el promotor está
    // en tienda, así que los periodos se generan hasta el fin del día — el
    // periodo EN CURSO debe existir para poder contarlo, y los próximos se
    // muestran como Disponibles; al registrar la salida real, los periodos
    // se recalculan contra esa salida. En un día PASADO sin salida no se
    // puede saber hasta qué hora trabajó: no se fabrican periodos exigibles
    // y el día se marca 'sin_salida' para que administración lo vea.
    if (date === now.date) outMin = 1439;
    else { out.sin_salida = true; return out; }
  }
  if (inMin == null || outMin == null || outMin <= inMin) return out;
  const mealStart = out.meal ? hhmmToMin(out.meal.meal_start) : null;
  const mealEnd = out.meal ? hhmmToMin(out.meal.meal_end) : null;
  const seen = new Set();
  for (let h = Math.floor(inMin / 60) * 60; h + cfg.duration_min <= outMin; h += 60) {
    const pStart = h, pEnd = h + cfg.duration_min;
    if (pStart < inMin || pEnd > outMin) continue; // debe caer completo en el turno real
    if (mealStart != null && mealEnd != null && pStart < mealEnd && pEnd > mealStart) continue; // hora de comida
    const key = minToHhmm(pStart);
    seen.add(key);
    out.periods.push(monitoreoPeriodView(byStart.get(key) || null, key, minToHhmm(pEnd), cfg, nowMin, factor));
  }
  // Registros guardados en periodos que hoy ya no serían exigibles (p.ej. la
  // comida se movió después de registrarlos): se quedan visibles tal cual.
  // La selección de comida NO es retroactiva.
  for (const c of conteos) {
    if (!seen.has(c.period_start)) out.periods.push(monitoreoPeriodView(c, c.period_start, c.period_end, cfg, nowMin, factor));
  }
  out.periods.sort((a, b) => (a.period_start < b.period_start ? -1 : a.period_start > b.period_start ? 1 : 0));
  return out;
}

function monitoreoResumen(periods, date) {
  const now = nowMXFull();
  const nowMin = date === now.date ? now.minutes : (date < now.date ? 1440 : -1);
  const completados = periods.filter(p => p.status === 'completado').length;
  const omitidos = periods.filter(p => p.status === 'omitido').length;
  const pendientes = periods.filter(p => p.status === 'pendiente').length;
  const incidencias = periods.filter(p => p.status === 'omitido' && p.omit_tag === 'incidencia').length;
  // Cumplimiento: completados ÷ exigibles ya terminados (period_end <= ahora;
  // en días pasados, todos). Un periodo futuro o en curso aún no se puede
  // cumplir ni incumplir, así que no entra al denominador.
  const terminados = periods.filter(p => hhmmToMin(p.period_end) <= nowMin).length;
  const cumplimiento = terminados > 0 ? Math.round((completados / terminados) * 10000) / 100 : null;
  return {
    exigibles: periods.length, terminados, completados, omitidos, pendientes, incidencias,
    cumplimiento, semaforo: semaforoDe(cumplimiento),
    estimada_diaria: periods.reduce((s, p) => s + (p.estimada_hora || 0), 0),
  };
}

// Avisos en plataforma (base de recordatorios): periodo próximo (≤5 min),
// periodo en curso y periodos pendientes por capturar u omitir con motivo.
function monitoreoAvisos(periods, date) {
  const now = nowMXFull();
  if (date !== now.date) return [];
  const out = [];
  for (const p of periods) {
    const ps = hhmmToMin(p.period_start), pe = hhmmToMin(p.period_end);
    if (p.status === 'pendiente') {
      out.push({ tipo: 'pendiente', period_start: p.period_start, mensaje: `El conteo de las ${p.period_start} quedó pendiente: si no pudiste contarlo, regístralo como omisión con su motivo.` });
    } else if (p.status === 'disponible' && now.minutes >= ps && now.minutes < pe) {
      out.push({ tipo: 'en_curso', period_start: p.period_start, mensaje: `Tu conteo de las ${p.period_start} está en curso.` });
    } else if (p.status === 'disponible' && ps - now.minutes > 0 && ps - now.minutes <= 5) {
      out.push({ tipo: 'proximo', period_start: p.period_start, mensaje: `En ${ps - now.minutes} min empieza tu conteo de las ${p.period_start}.` });
    }
  }
  return out;
}

async function monitoreoDayFull(empId, date, cfg) {
  const day = await monitoreoDay(empId, date, cfg);
  return { ...day, resumen: monitoreoResumen(day.periods, date), avisos: monitoreoAvisos(day.periods, date) };
}

// Estado del día para el contador del promotor (o para el admin consultando
// a un empleado). Incluye la hora del servidor para que el temporizador del
// teléfono se guíe por el reloj de Central y no por el del dispositivo.
app.get('/api/employees/:id/monitoreo/hoy', auth, async (req, res) => {
  const empId = Number(req.params.id);
  if (!canAccessEmployee(req, empId)) return sendErr(res, 403, 'No tienes permiso para esto');
  const emp = await db.get('SELECT * FROM employees WHERE id = ?', [empId]);
  if (!emp) return sendErr(res, 404, 'Empleado no encontrado');
  const cfg = await getMonitoreoConfig();
  const now = nowMXFull();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : now.date;
  const day = await monitoreoDayFull(empId, date, cfg);
  res.json({
    ok: true, enabled: monitoreoEnabled(emp), config: cfg,
    server_now: { date: now.date, time: now.time, seconds: now.seconds },
    date, project: 'EcoFlow',
    employee: { id: emp.id, name: emp.name },
    attendance: day.attendance ? {
      checkin_time: day.attendance.checkin_time, checkout_time: day.attendance.checkout_time,
      store_chain: day.attendance.store_chain, store_name: day.attendance.store_name, kind: day.attendance.kind,
    } : null,
    sin_salida: day.sin_salida, meal: day.meal,
    periods: day.periods, avisos: day.avisos, resumen: day.resumen,
    reasons: Object.entries(MONITOREO_REASONS).filter(([k]) => k !== 'sin_registro').map(([key, v]) => ({ key, label: v.label })),
  });
});

// Selección/cambio de la hora de comida del día (exactamente 1 hora). Cada
// selección o cambio queda en monitoreo_comida_log con quién lo hizo. NO es
// retroactiva: los conteos/omisiones ya guardados no se tocan, y el empleado
// no puede fijar la comida de un día pasado (el admin sí, para correcciones
// operativas, y también queda en el log).
app.post('/api/employees/:id/monitoreo/comida', auth, async (req, res) => {
  const empId = Number(req.params.id);
  if (!canAccessEmployee(req, empId)) return sendErr(res, 403, 'No tienes permiso para esto');
  const emp = await db.get('SELECT * FROM employees WHERE id = ?', [empId]);
  if (!emp) return sendErr(res, 404, 'Empleado no encontrado');
  if (!monitoreoEnabled(emp)) return sendErr(res, 400, 'El monitoreo de afluencia está desactivado para este empleado');
  const { date, meal_start } = req.body || {};
  const now = nowMXFull();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : now.date;
  if (req.session.role !== 'admin' && day < now.date) return sendErr(res, 400, 'La hora de comida se elige el mismo día: no se puede fijar ni cambiar la de un día pasado.');
  const ms = hhmmToMin(meal_start);
  if (ms == null) return sendErr(res, 400, 'Hora de comida inválida (usa HH:MM)');
  if (ms + 60 > 1440) return sendErr(res, 400, 'La comida dura exactamente 1 hora y debe caber en el mismo día');
  const start = minToHhmm(ms), end = minToHhmm(ms + 60);
  const prev = await db.get('SELECT * FROM monitoreo_comidas WHERE employee_id = ? AND date = ?', [empId, day]);
  const ts = isoNow();
  if (prev) {
    await db.run('UPDATE monitoreo_comidas SET meal_start = ?, meal_end = ?, updated_at = ? WHERE id = ?', [start, end, ts, prev.id]);
  } else {
    await db.run('INSERT INTO monitoreo_comidas (employee_id, date, meal_start, meal_end, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [empId, day, start, end, ts, ts]);
  }
  await db.run('INSERT INTO monitoreo_comida_log (employee_id, date, old_start, new_start, changed_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [empId, day, prev ? prev.meal_start : null, start, req.session.role === 'admin' ? 'admin' : 'empleado', ts]);
  res.json({ ok: true, meal: { meal_start: start, meal_end: end }, changed: !!prev });
});

// Guardado de un conteo terminado. IDEMPOTENTE por (empleado, fecha,
// periodo): si el registro ya existe —por un reintento, una sincronización
// offline repetida o un doble envío— se devuelve el guardado SIN duplicar y
// SIN sobrescribir (el promotor no edita después de guardar; solo el admin
// corrige, con auditoría). El primer registro es el que queda.
app.post('/api/employees/:id/monitoreo/conteos', auth, async (req, res) => {
  const empId = Number(req.params.id);
  if (!canAccessEmployee(req, empId)) return sendErr(res, 403, 'No tienes permiso para esto');
  const emp = await db.get('SELECT * FROM employees WHERE id = ?', [empId]);
  if (!emp) return sendErr(res, 404, 'Empleado no encontrado');
  if (!monitoreoEnabled(emp)) return sendErr(res, 400, 'El monitoreo de afluencia está desactivado para este empleado');
  const { date, period_start, count, client_key, offline } = req.body || {};
  const cfg = await getMonitoreoConfig();
  const now = nowMXFull();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : now.date;
  const psMin = hhmmToMin(period_start);
  if (psMin == null || psMin % 60 !== 0) return sendErr(res, 400, 'Periodo inválido: los conteos empiezan en la hora en punto (ej. 10:00)');
  const pStart = minToHhmm(psMin);
  const n = Number(count);
  if (!Number.isInteger(n) || n < 0 || n > 100000) return sendErr(res, 400, 'El conteo debe ser un número entero de 0 en adelante');
  const existing = await db.get('SELECT * FROM monitoreo_conteos WHERE employee_id = ? AND date = ? AND period_start = ?', [empId, day, pStart]);
  if (existing) {
    const dayState = await monitoreoDay(empId, day, cfg);
    const view = dayState.periods.find(p => p.period_start === pStart)
      || monitoreoPeriodView(existing, existing.period_start, existing.period_end, cfg, 1440, 60 / cfg.duration_min);
    return res.json({ ok: true, duplicated: true, conteo: view });
  }
  if (day === now.date && psMin > now.minutes) return sendErr(res, 400, 'Ese periodo aún no empieza');
  const dayState = await monitoreoDay(empId, day, cfg);
  const per = dayState.periods.find(p => p.period_start === pStart);
  if (!per) return sendErr(res, 400, 'Ese periodo no es exigible en este día (queda fuera de tu entrada/salida o dentro de tu hora de comida)');
  const att = dayState.attendance;
  const ts = isoNow();
  const r = await db.run(
    'INSERT INTO monitoreo_conteos (employee_id, date, period_start, period_end, status, count, omit_reason, omit_note, omit_tag, store_chain, store_name, client_key, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
    [empId, day, pStart, per.period_end, 'completado', n, '', '', '', att ? String(att.store_chain || '') : '', att ? String(att.store_name || '') : '', String(client_key || ''), offline ? 'offline-sync' : 'online', ts, ts]);
  const row = await db.get('SELECT * FROM monitoreo_conteos WHERE id = ?', [r.lastID]);
  res.json({ ok: true, duplicated: false, conteo: monitoreoPeriodView(row, row.period_start, row.period_end, cfg, 1440, 60 / cfg.duration_min) });
});

// Registro de una omisión con su motivo (catálogo cerrado; "otro" exige
// texto). Misma idempotencia que los conteos: el primer registro queda y
// los reenvíos devuelven el guardado sin duplicar.
app.post('/api/employees/:id/monitoreo/omisiones', auth, async (req, res) => {
  const empId = Number(req.params.id);
  if (!canAccessEmployee(req, empId)) return sendErr(res, 403, 'No tienes permiso para esto');
  const emp = await db.get('SELECT * FROM employees WHERE id = ?', [empId]);
  if (!emp) return sendErr(res, 404, 'Empleado no encontrado');
  if (!monitoreoEnabled(emp)) return sendErr(res, 400, 'El monitoreo de afluencia está desactivado para este empleado');
  const { date, period_start, reason, note, client_key, offline } = req.body || {};
  const cfg = await getMonitoreoConfig();
  const now = nowMXFull();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : now.date;
  const psMin = hhmmToMin(period_start);
  if (psMin == null || psMin % 60 !== 0) return sendErr(res, 400, 'Periodo inválido: los conteos empiezan en la hora en punto (ej. 10:00)');
  const pStart = minToHhmm(psMin);
  const reasonKey = String(reason || '');
  if (!MONITOREO_REASONS[reasonKey] || reasonKey === 'sin_registro') return sendErr(res, 400, 'Elige el motivo de la omisión');
  const noteTxt = String(note || '').trim().slice(0, 300);
  if (reasonKey === 'otro' && !noteTxt) return sendErr(res, 400, 'Escribe el motivo de la omisión (elegiste "Otro")');
  const existing = await db.get('SELECT * FROM monitoreo_conteos WHERE employee_id = ? AND date = ? AND period_start = ?', [empId, day, pStart]);
  if (existing) {
    const dayState = await monitoreoDay(empId, day, cfg);
    const view = dayState.periods.find(p => p.period_start === pStart)
      || monitoreoPeriodView(existing, existing.period_start, existing.period_end, cfg, 1440, 60 / cfg.duration_min);
    return res.json({ ok: true, duplicated: true, conteo: view });
  }
  const dayState = await monitoreoDay(empId, day, cfg);
  const per = dayState.periods.find(p => p.period_start === pStart);
  if (!per) return sendErr(res, 400, 'Ese periodo no es exigible en este día (queda fuera de tu entrada/salida o dentro de tu hora de comida)');
  if (day === now.date && hhmmToMin(per.period_end) > now.minutes + 1) return sendErr(res, 400, 'Ese periodo aún no termina: primero haz el conteo o espera a que termine');
  const att = dayState.attendance;
  const ts = isoNow();
  const r = await db.run(
    'INSERT INTO monitoreo_conteos (employee_id, date, period_start, period_end, status, count, omit_reason, omit_note, omit_tag, store_chain, store_name, client_key, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
    [empId, day, pStart, per.period_end, 'omitido', null, reasonKey, noteTxt, MONITOREO_REASONS[reasonKey].tag, att ? String(att.store_chain || '') : '', att ? String(att.store_name || '') : '', String(client_key || ''), offline ? 'offline-sync' : 'online', ts, ts]);
  const row = await db.get('SELECT * FROM monitoreo_conteos WHERE id = ?', [r.lastID]);
  res.json({ ok: true, duplicated: false, conteo: monitoreoPeriodView(row, row.period_start, row.period_end, cfg, 1440, 60 / cfg.duration_min) });
});

// Arma el análisis admin (panel y exportación comparten el cálculo).
async function buildMonitoreoAnalisis(q) {
  const cfg = await getMonitoreoConfig();
  let sql = `SELECT a.*, e.name AS employee_name FROM attendance a JOIN employees e ON e.id = a.employee_id
             WHERE a.kind = 'trabajo' AND a.checkin_time IS NOT NULL AND a.date >= ? AND a.date <= ?`;
  const params = [q.start, q.end];
  if (q.employee_id) { sql += ' AND a.employee_id = ?'; params.push(Number(q.employee_id)); }
  if (q.store_chain) { sql += ' AND a.store_chain = ?'; params.push(String(q.store_chain)); }
  if (q.store_name) { sql += ' AND a.store_name LIKE ?'; params.push('%' + String(q.store_name) + '%'); }
  sql += ' ORDER BY a.date, e.name';
  const atts = await db.all(sql, params);
  const days = [];
  for (const a of atts) {
    const day = await monitoreoDayFull(a.employee_id, a.date, cfg);
    days.push({
      employee_id: a.employee_id, employee_name: a.employee_name, date: a.date,
      store_chain: a.store_chain || '', store_name: a.store_name || '',
      checkin_time: a.checkin_time, checkout_time: a.checkout_time,
      meal: day.meal, sin_salida: day.sin_salida,
      periods: day.periods, resumen: day.resumen,
    });
  }
  const totals = { exigibles: 0, terminados: 0, completados: 0, omitidos: 0, pendientes: 0, incidencias: 0, estimada_diaria: 0 };
  for (const d of days) for (const k of Object.keys(totals)) totals[k] += d.resumen[k] || 0;
  totals.cumplimiento = totals.terminados > 0 ? Math.round((totals.completados / totals.terminados) * 10000) / 100 : null;
  totals.semaforo = semaforoDe(totals.cumplimiento);
  return { cfg, days, totals };
}

app.get('/api/monitoreo/analisis', auth, needAdmin, async (req, res) => {
  const { start, end } = req.query;
  if (!start || !end) return sendErr(res, 400, 'Faltan las fechas del análisis');
  const r = await buildMonitoreoAnalisis(req.query);
  res.json({ ok: true, config: r.cfg, project: 'EcoFlow', days: r.days, totals: r.totals });
});

// Corrección del admin sobre un registro guardado (el promotor no puede
// editar). Cada campo cambiado queda auditado en monitoreo_correcciones con
// quién, cuándo, valor anterior y valor nuevo.
app.put('/api/monitoreo/conteos/:id', auth, needAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.get('SELECT * FROM monitoreo_conteos WHERE id = ?', [id]);
  if (!row) return sendErr(res, 404, 'Registro de monitoreo no encontrado');
  const { count, status, omit_reason, omit_note } = req.body || {};
  const newStatus = status === undefined ? row.status : String(status);
  if (!['completado', 'omitido'].includes(newStatus)) return sendErr(res, 400, 'Estatus inválido');
  let newCount = row.count, newReason = row.omit_reason || '', newNote = row.omit_note || '', newTag = row.omit_tag || '';
  if (newStatus === 'completado') {
    const n = count === undefined ? row.count : Number(count);
    if (!Number.isInteger(n) || n < 0 || n > 100000) return sendErr(res, 400, 'Para marcar completado se necesita un conteo entero de 0 en adelante');
    newCount = n; newReason = ''; newNote = ''; newTag = '';
  } else {
    const rk = omit_reason === undefined ? (row.omit_reason || '') : String(omit_reason);
    if (!MONITOREO_REASONS[rk]) return sendErr(res, 400, 'Elige el motivo de la omisión');
    newNote = omit_note === undefined ? (row.omit_note || '') : String(omit_note || '').trim().slice(0, 300);
    if (rk === 'otro' && !newNote) return sendErr(res, 400, 'El motivo "Otro" necesita el texto de la omisión');
    newCount = null; newReason = rk; newTag = MONITOREO_REASONS[rk].tag;
  }
  const changes = [];
  const track = (field, oldV, newV) => { if (String(oldV ?? '') !== String(newV ?? '')) changes.push({ field, old_value: oldV == null ? null : String(oldV), new_value: newV == null ? null : String(newV) }); };
  track('status', row.status, newStatus);
  track('count', row.count, newCount);
  track('omit_reason', row.omit_reason || '', newReason);
  track('omit_note', row.omit_note || '', newNote);
  if (!changes.length) return res.json({ ok: true, changed: false, conteo: row });
  const ts = isoNow();
  await db.run('UPDATE monitoreo_conteos SET status = ?, count = ?, omit_reason = ?, omit_note = ?, omit_tag = ?, updated_at = ? WHERE id = ?',
    [newStatus, newCount, newReason, newNote, newTag, ts, id]);
  for (const c of changes) {
    await db.run('INSERT INTO monitoreo_correcciones (conteo_id, employee_id, date, period_start, field, old_value, new_value, changed_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, row.employee_id, row.date, row.period_start, c.field, c.old_value, c.new_value, 'admin', ts]);
  }
  res.json({ ok: true, changed: true, conteo: await db.get('SELECT * FROM monitoreo_conteos WHERE id = ?', [id]) });
});

app.get('/api/monitoreo/correcciones', auth, needAdmin, async (req, res) => {
  const { employee_id, date, conteo_id } = req.query;
  let sql = `SELECT c.*, e.name AS employee_name FROM monitoreo_correcciones c JOIN employees e ON e.id = c.employee_id WHERE 1=1`;
  const params = [];
  if (employee_id) { sql += ' AND c.employee_id = ?'; params.push(Number(employee_id)); }
  if (date) { sql += ' AND c.date = ?'; params.push(date); }
  if (conteo_id) { sql += ' AND c.conteo_id = ?'; params.push(Number(conteo_id)); }
  sql += ' ORDER BY c.created_at DESC, c.id DESC';
  res.json({ correcciones: await db.all(sql, params) });
});

// Configuración del módulo (admin, sin programador): duración del conteo,
// tolerancia, y encendido/apagado por empleado.
app.get('/api/monitoreo/config', auth, needAdmin, async (req, res) => {
  res.json({ ok: true, config: await getMonitoreoConfig() });
});
app.put('/api/monitoreo/config', auth, needAdmin, async (req, res) => {
  const { duration_min, tolerance_min } = req.body || {};
  const d = Number(duration_min), t = Number(tolerance_min);
  if (!Number.isInteger(d) || d < 1 || d > 60) return sendErr(res, 400, 'La duración del conteo debe ser un entero entre 1 y 60 minutos');
  if (!Number.isInteger(t) || t < 0 || t > 240) return sendErr(res, 400, 'La tolerancia debe ser un entero entre 0 y 240 minutos');
  await setSetting('monitoreo_duration_min', String(d));
  await setSetting('monitoreo_tolerance_min', String(t));
  res.json({ ok: true, config: await getMonitoreoConfig() });
});
app.post('/api/employees/:id/monitoreo/activo', auth, needAdmin, async (req, res) => {
  const empId = Number(req.params.id);
  const emp = await db.get('SELECT * FROM employees WHERE id = ?', [empId]);
  if (!emp) return sendErr(res, 404, 'Empleado no encontrado');
  const enabled = !!(req.body || {}).enabled;
  await db.run('UPDATE employees SET monitoreo_enabled = ? WHERE id = ?', [enabled ? 1 : 0, empId]);
  res.json({ ok: true, monitoreo_enabled: enabled });
});

// Exportación a CSV (se abre en Excel): detalle por periodo o concentrado
// por sucursal. Las omisiones salen con su motivo y etiqueta; nunca se
// rellenan con cero ni se excluyen.
function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
app.get('/api/monitoreo/export.csv', auth, needAdmin, async (req, res) => {
  const { start, end } = req.query;
  if (!start || !end) return sendErr(res, 400, 'Faltan las fechas de la exportación');
  const tipo = req.query.tipo === 'concentrado' ? 'concentrado' : 'detalle';
  const r = await buildMonitoreoAnalisis(req.query);
  const corregidos = new Set((await db.all('SELECT DISTINCT conteo_id FROM monitoreo_correcciones')).map(x => x.conteo_id));
  const lines = [];
  if (tipo === 'detalle') {
    lines.push(['Fecha', 'Promotor', 'Cadena', 'Sucursal', 'Proyecto', 'Entrada', 'Salida', 'Comida', 'Periodo', 'Estatus', 'Conteo', 'Afluencia estimada por hora', 'Motivo de omisión', 'Detalle de omisión', 'Etiqueta', 'Corregido por admin', 'Origen'].map(csvCell).join(','));
    for (const d of r.days) {
      for (const p of d.periods) {
        lines.push([d.date, d.employee_name, d.store_chain, d.store_name, 'EcoFlow', d.checkin_time || '', d.checkout_time || '',
          d.meal ? d.meal.meal_start + '–' + d.meal.meal_end : '', p.period_start + '–' + p.period_end,
          MONITOREO_STATUS_LABELS[p.status] || p.status,
          p.status === 'completado' ? p.count : '', p.estimada_hora == null ? '' : p.estimada_hora,
          p.omit_reason_label || '', p.omit_note || '', p.omit_tag || '',
          p.conteo_id && corregidos.has(p.conteo_id) ? 'Sí' : 'No', p.source || ''].map(csvCell).join(','));
      }
    }
  } else {
    lines.push(['Fecha', 'Cadena', 'Sucursal', 'Proyecto', 'Promotores', 'Periodos exigibles', 'Completados', 'Omitidos', 'Incidencias', 'Cumplimiento %', 'Semáforo', 'Afluencia estimada del día'].map(csvCell).join(','));
    const groups = new Map();
    for (const d of r.days) {
      const k = [d.date, d.store_chain, d.store_name].join('|');
      if (!groups.has(k)) groups.set(k, { date: d.date, chain: d.store_chain, store: d.store_name, emps: new Set(), exigibles: 0, terminados: 0, completados: 0, omitidos: 0, incidencias: 0, estimada: 0 });
      const g = groups.get(k);
      g.emps.add(d.employee_id);
      g.exigibles += d.resumen.exigibles; g.terminados += d.resumen.terminados;
      g.completados += d.resumen.completados; g.omitidos += d.resumen.omitidos;
      g.incidencias += d.resumen.incidencias; g.estimada += d.resumen.estimada_diaria;
    }
    for (const g of groups.values()) {
      const cump = g.terminados > 0 ? Math.round((g.completados / g.terminados) * 10000) / 100 : null;
      lines.push([g.date, g.chain, g.store, 'EcoFlow', g.emps.size, g.exigibles, g.completados, g.omitidos, g.incidencias,
        cump == null ? '' : cump, semaforoDe(cump).etiqueta, g.estimada].map(csvCell).join(','));
    }
  }
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="monitoreo-afluencia-${tipo}-${start}-${end}.csv"`);
  res.send('﻿' + lines.join('\r\n'));
});

// ---------------------------------------------------------------- concentrado PowerPoint
app.get('/api/concentrado', auth, needAdmin, async (req, res) => {
  const { start, end, label } = req.query;
  if (!start || !end || !label) return sendErr(res, 400, 'Faltan fechas o el nombre de la quincena');
  const PptxGenJS = require('pptxgenjs');
  const pptx = new PptxGenJS();
  pptx.defineLayout({ name: 'W', width: 13.33, height: 7.5 });
  pptx.layout = 'W';
  const fmtDate = (d) => {
    const [y, m, day] = d.split('-');
    const meses = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
    return `${Number(day)} de ${meses[Number(m) - 1]} de ${y}`;
  };
  // Tienda del día: la elegida en el check-in; si es un registro viejo sin tienda,
  // se usa la tienda asignada al empleado (que ya puede venir como "Sam's Club X").
  const storeLine = (d, fallbackStore) => {
    const stripChain = (chain, name) => {
      const c = String(chain || '').trim();
      let n = String(name || '').trim();
      if (c) {
        const esc = c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        n = n.replace(new RegExp('^' + esc + '\\s+', 'i'), '');
        n = n.replace(/^Sams\s+Club\s+/i, '');
      }
      return n;
    };
    if (d.store_chain && d.store_name) return `Tienda ${d.store_chain} ${stripChain(d.store_chain, d.store_name)}`;
    const fb = String(fallbackStore || '').trim();
    if (!fb) return 'Tienda';
    if (/^(Office Depot|Sam's Club|Sams Club)\b/i.test(fb)) return `Tienda ${fb}`;
    return `Tienda Sam's Club ${fb}`;
  };
  const imgData = async (key) => {
    if (!key) return null;
    const row = await db.get('SELECT data FROM assets WHERE key = ?', [key]);
    return row ? row.data : null;
  };
  // Dimensiones reales de la imagen (sin confiar en la etiqueta) para no estirarla.
  // Orientación EXIF (tag 0x0112) de un JPEG: 1 = normal, 5-8 = girada 90°/270°.
  // PowerPoint muestra la foto girada según este valor, así que las dimensiones
  // que importan para colocarla son las mostradas, no las guardadas.
  function jpegOrientation(b, segStart) {
    try {
      const segLen = b.readUInt16BE(segStart + 2);
      if (segLen < 16) return 1;
      if (b.toString('ascii', segStart + 4, segStart + 10) !== 'Exif\0\0') return 1;
      const t = segStart + 10; // inicio del TIFF
      const le = b.toString('ascii', t, t + 2) === 'II';
      const u16 = (p) => (le ? b.readUInt16LE(p) : b.readUInt16BE(p));
      const u32 = (p) => (le ? b.readUInt32LE(p) : b.readUInt32BE(p));
      if (u16(t + 2) !== 42) return 1;
      const ifd0 = t + u32(t + 4);
      const n = u16(ifd0);
      for (let k = 0; k < n; k++) {
        const e = ifd0 + 2 + k * 12;
        if (u16(e) === 0x0112) return u16(e + 8); // SHORT: el valor cabe en los 4 bytes
      }
    } catch { /* sin EXIF válido: se asume orientación normal */ }
    return 1;
  }
  function imageDims(dataUrl) {
    const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/.exec(dataUrl || '');
    if (!m) return null;
    const b = Buffer.from(m[1], 'base64');
    try {
      if (b[0] === 0x89 && b[1] === 0x50) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; // PNG
      if (b[0] === 0x47 && b[1] === 0x49) return { w: b.readUInt16LE(6), h: b.readUInt16LE(8) }; // GIF
      if (b[0] === 0xff && b[1] === 0xd8) { // JPEG: buscar marcador SOF
        let i = 2, dims = null, orient = 1;
        while (i + 9 < b.length) {
          if (b[i] !== 0xff) { i++; continue; }
          const marker = b[i + 1];
          if (marker === 0xe1) { const o = jpegOrientation(b, i); if (o) orient = o; } // APP1 EXIF
          if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            dims = { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
            break;
          }
          const len = b.readUInt16BE(i + 2);
          i += 2 + len;
        }
        if (!dims) return null;
        // Foto guardada apaisada pero con EXIF de giro 90°/270°: PowerPoint la
        // muestra girada (vertical). Sin este intercambio, el encaje "contain"
        // la dimensionaba como apaisada y la foto se salía de su cuadro y se
        // veía "cambiada de lugar" en el PowerPoint.
        if (orient >= 5 && orient <= 8) return { w: dims.h, h: dims.w };
        return dims;
      }
      if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
        if (b.toString('ascii', 12, 16) === 'VP8L') return { w: (b.readUInt16LE(21) & 0x3fff) + 1, h: (b.readUInt16LE(23) & 0x3fff) + 1 };
        if (b.toString('ascii', 12, 16) === 'VP8X') return { w: b.readUIntLE(24, 3) + 1, h: b.readUIntLE(27, 3) + 1 };
        if (b.toString('ascii', 12, 15) === 'VP8') return { w: b.readUInt16LE(26), h: b.readUInt16LE(28) };
        return null;
      }
    } catch { return null; }
    return null;
  }
  const addPhoto = (slide, dataUrl, x, y, w, h) => {
    if (!dataUrl) return false;
    try {
      // Ajustar a la caja conservando la proporción real (sin estirar ni recortar),
      // centrada en la caja. pptxgenjs `sizing: contain` estiraba la imagen a la caja.
      let iw = w, ih = h;
      const d = imageDims(dataUrl);
      if (d && d.w > 0 && d.h > 0) {
        const s = Math.min(w / d.w, h / d.h);
        iw = d.w * s; ih = d.h * s;
      }
      slide.addImage({ data: dataUrl, x: x + (w - iw) / 2, y: y + (h - ih) / 2, w: iw, h: ih });
      return true;
    }
    catch { return false; }
  };

  // Portada + cuadro de pago en la primera hoja
  const cover = pptx.addSlide();
  cover.background = { color: '111111' };
  cover.addText('Attendance JM CREW', { x: 0.6, y: 0.5, w: 12.1, h: 1, fontSize: 40, bold: true, color: 'FFFFFF' });
  cover.addText(String(label), { x: 0.6, y: 1.5, w: 12.1, h: 0.6, fontSize: 22, color: 'DDDDDD' });
  const cuadro = await db.get('SELECT data FROM assets WHERE key = ?', ['cuadro_pago']);
  if (cuadro) {
    addPhoto(cover, cuadro.data, 0.6, 2.3, 12.1, 4.6);
  } else {
    cover.addText('Sin cuadro de pago cargado', { x: 0.6, y: 2.5, w: 12.1, h: 0.6, fontSize: 18, color: 'FFAAAA' });
  }

  const days = await db.all(
    `SELECT a.*, e.name AS employee_name, e.store AS store FROM attendance a JOIN employees e ON e.id = a.employee_id
     WHERE a.date >= ? AND a.date <= ? ORDER BY a.date, e.name, a.id`, [start, end]);
  const byEmp = {};
  for (const d of days) { (byEmp[d.employee_id] = byEmp[d.employee_id] || { name: d.employee_name, store: d.store, days: [] }).days.push(d); }
  // Los días de cada trabajador en orden cronológico explícito (por fecha y,
  // a igualdad de fecha, por id): el orden de las diapositivas no debe depender
  // del orden en que el motor devuelva las filas.
  for (const emp of Object.values(byEmp)) emp.days.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.id - y.id));
  // Orden del reporte: por trabajador, pero los trabajadores en el orden de su
  // PRIMER día en el periodo (cronológico), no por id ni por nombre. Antes el
  // Object.keys agrupaba por id y el 4 de diciembre salía antes que el 3.
  const empIds = Object.keys(byEmp).sort((a, b) => {
    const da = byEmp[a].days[0].date, db = byEmp[b].days[0].date;
    if (da !== db) return da < db ? -1 : 1;
    return String(byEmp[a].name).localeCompare(String(byEmp[b].name));
  });

  for (const empId of empIds) {
    const emp = byEmp[empId];
    for (const d of emp.days) {
      const s = pptx.addSlide();
      s.addText(`${fmtDate(d.date)} – ${emp.name}`, { x: 0.6, y: 0.3, w: 12.1, h: 0.6, fontSize: 24, bold: true });
      s.addText(storeLine(d, emp.store), { x: 0.6, y: 0.95, w: 12.1, h: 0.5, fontSize: 18, color: '444444' });
      if (d.kind === 'descanso') {
        s.addText('Dia de descanso', { x: 0.6, y: 2.5, w: 12.1, h: 1, fontSize: 32, bold: true, color: '2266AA' });
      } else if (d.kind === 'capacitacion') {
        s.addText('Capacitación con lecturas', { x: 0.6, y: 2.5, w: 12.1, h: 1, fontSize: 32, bold: true, color: '2266AA' });
        if (d.note) s.addText(d.note, { x: 0.6, y: 3.6, w: 12.1, h: 0.6, fontSize: 16 });
      } else {
        const inImg = await imgData(d.checkin_photo_key);
        const outImg = await imgData(d.checkout_photo_key);
        s.addText('Check in Selfie en tienda', { x: 0.6, y: 1.6, w: 5.8, h: 0.4, fontSize: 15, bold: true });
        s.addText('Check Out Selfie en tienda', { x: 6.9, y: 1.6, w: 5.8, h: 0.4, fontSize: 15, bold: true });
        if (inImg) addPhoto(s, inImg, 0.6, 2.1, 5.8, 4.2);
        else s.addText('Sin foto de entrada', { x: 0.6, y: 3.5, w: 5.8, h: 0.6, fontSize: 16, color: 'AA0000' });
        if (outImg) addPhoto(s, outImg, 6.9, 2.1, 5.8, 4.2);
        else s.addText('Sin foto de salida', { x: 6.9, y: 3.5, w: 5.8, h: 0.6, fontSize: 16, color: 'AA0000' });
        s.addText(`Entrada: ${d.checkin_time || '—'}    Salida: ${d.checkout_time || '—'}`, { x: 0.6, y: 6.6, w: 12.1, h: 0.5, fontSize: 15 });
      }
    }
    // Comprobante del trabajador al final de sus fotos
    const comp = await db.get('SELECT data FROM assets WHERE key = ?', ['comprobante_' + empId]);
    if (comp) {
      const s = pptx.addSlide();
      s.addText(`Recibo de nómina y comprobante de pago – ${emp.name}`, { x: 0.6, y: 0.3, w: 12.1, h: 0.6, fontSize: 24, bold: true });
      s.addText('Comprobante de pago y recibo de nómina como evidencia de cumplimiento de pago y prestaciones.', { x: 0.6, y: 0.95, w: 12.1, h: 0.5, fontSize: 15, color: '444444' });
      addPhoto(s, comp.data, 0.6, 1.6, 12.1, 5.5);
    }
    // Comprobación de gastos del trabajador (la sube el propio empleado),
    // después del recibo de nómina y comprobante de pago.
    const comprob = await db.get('SELECT data FROM assets WHERE key = ?', ['comprobacion_' + empId]);
    if (comprob) {
      const s = pptx.addSlide();
      s.addText(`Comprobación de gastos – ${emp.name}`, { x: 0.6, y: 0.3, w: 12.1, h: 0.6, fontSize: 24, bold: true });
      addPhoto(s, comprob.data, 0.6, 1.1, 12.1, 6.0);
    }
    // Comprobantes de gastos individuales, después de la comprobación:
    // ordenados por fecha de subida, 4 por hoja en cuadrícula 2x2.
    const gastos = await listGastoAssets(Number(empId));
    for (let i = 0; i < gastos.length; i += 4) {
      const s = pptx.addSlide();
      s.addText(`Gastos – ${emp.name}`, { x: 0.6, y: 0.3, w: 12.1, h: 0.6, fontSize: 24, bold: true });
      const cells = [[0.6, 1.1], [6.93, 1.1], [0.6, 4.15], [6.93, 4.15]];
      gastos.slice(i, i + 4).forEach((g, j) => {
        addPhoto(s, g.data, cells[j][0], cells[j][1], 5.8, 2.9);
      });
    }
  }

  // Evidencia de afluencia: la ÚLTIMA sección del reporte, después de todos
  // los promotores. Son las fotos que subió cada promotor como evidencia de
  // la afluencia de gente en su tienda, agrupadas por fecha y por
  // empleado/tienda, 4 por hoja en cuadrícula 2x2 (mismo acomodo que los
  // comprobantes de gastos), con su hoja de portada de sección.
  const afluencia = await listAfluenciaRows({ start, end });
  if (afluencia.length) {
    const groups = [];
    const gmap = new Map();
    for (const r of afluencia) {
      const gk = r.date + '|' + r.employee_id;
      if (!gmap.has(gk)) {
        const g = { date: r.date, name: r.employee_name, store_chain: r.store_chain, store_name: r.store_name, assigned_store: r.assigned_store, photos: [] };
        gmap.set(gk, g);
        groups.push(g);
      }
      gmap.get(gk).photos.push(r);
    }
    const section = pptx.addSlide();
    section.background = { color: '111111' };
    section.addText('Evidencia de afluencia', { x: 0.6, y: 2.9, w: 12.1, h: 1, fontSize: 40, bold: true, color: 'FFFFFF' });
    section.addText('Fotos de la afluencia de gente en tienda, subidas por los promotores durante el periodo.', { x: 0.6, y: 4.0, w: 12.1, h: 0.6, fontSize: 18, color: 'DDDDDD' });
    for (const g of groups) {
      const tienda = storeLine({ store_chain: g.store_chain, store_name: g.store_name }, g.assigned_store);
      for (let i = 0; i < g.photos.length; i += 4) {
        const s = pptx.addSlide();
        s.addText(`Evidencia de afluencia – ${fmtDate(g.date)} – ${g.name}`, { x: 0.6, y: 0.3, w: 12.1, h: 0.6, fontSize: 24, bold: true });
        s.addText(tienda, { x: 0.6, y: 0.95, w: 12.1, h: 0.5, fontSize: 18, color: '444444' });
        const cells = [[0.6, 1.6], [6.93, 1.6], [0.6, 4.45], [6.93, 4.45]];
        for (let j = 0; j < 4 && i + j < g.photos.length; j++) {
          const data = await imgData(g.photos[i + j].photo_key);
          if (data) addPhoto(s, data, cells[j][0], cells[j][1], 5.8, 2.7);
        }
      }
    }
  }

  const buf = await pptx.write({ outputType: 'nodebuffer' });
  const fname = `Attendance-JM-CREW-${String(label).replace(/[^A-Za-z0-9]+/g, '-')}.pptx`;
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
  res.set('Content-Disposition', `attachment; filename="${fname}"`);
  res.send(Buffer.from(buf));
});

// ---------------------------------------------------------------- respaldo JSON
app.get('/api/backup', auth, needAdmin, async (req, res) => {
  const employees = await db.all('SELECT * FROM employees ORDER BY id');
  const attendance = await db.all('SELECT * FROM attendance ORDER BY date, employee_id');
  const incidences = await db.all('SELECT * FROM incidences ORDER BY id');
  const credentials = await db.all('SELECT * FROM credentials ORDER BY employee_id');
  const inventory_products = await db.all('SELECT * FROM inventory_products ORDER BY id');
  const inventory_movements = await db.all('SELECT * FROM inventory_movements ORDER BY id');
  const afluencia_evidencias = await db.all('SELECT * FROM afluencia_evidencias ORDER BY id');
  const monitoreo_conteos = await db.all('SELECT * FROM monitoreo_conteos ORDER BY id');
  const monitoreo_comidas = await db.all('SELECT * FROM monitoreo_comidas ORDER BY id');
  const monitoreo_comida_log = await db.all('SELECT * FROM monitoreo_comida_log ORDER BY id');
  const monitoreo_correcciones = await db.all('SELECT * FROM monitoreo_correcciones ORDER BY id');
  const assets = await db.all("SELECT key, data, kind FROM assets WHERE kind IN ('cuadro', 'comprobante', 'comprobacion', 'gasto', 'afluencia')");
  res.set('Content-Type', 'application/json');
  res.set('Content-Disposition', 'attachment; filename="jm-crew-central-backup-v1.json"');
  res.json({ format: 'jm-crew-central-backup-v1', exported_at: isoNow(), employees, attendance, incidences, credentials, inventory_products, inventory_movements, afluencia_evidencias, monitoreo_conteos, monitoreo_comidas, monitoreo_comida_log, monitoreo_correcciones, assets });
});

// ---------------------------------------------------------------- SPA fallback + start
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return sendErr(res, 404, 'Ruta no encontrada');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

initDb().then(() => {
  app.listen(PORT, () => console.log(`JM Crew Central en puerto ${PORT} (db: ${db.kind})`));
}).catch((e) => { console.error('Error iniciando la base de datos', e); process.exit(1); });
