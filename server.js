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
  return { id: e.id, name: e.name, position: e.position, store: e.store, salary_base: e.salary_base, commission: e.commission, start_date: e.start_date, code: e.code, status: e.status, created_at: e.created_at };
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

// ---------------------------------------------------------------- inventarios (solo productos EcoFlow, solo admin)
app.get('/api/inventory', auth, needAdmin, async (req, res) => {
  const products = await db.all('SELECT * FROM inventory_products ORDER BY store, name');
  res.json({ products });
});

app.post('/api/inventory/products', auth, needAdmin, async (req, res) => {
  const { name, sku = '', store = '', quantity = 0, min_stock = 0 } = req.body || {};
  if (!name || !String(name).trim()) return sendErr(res, 400, 'El nombre del producto es obligatorio');
  if (!store || !String(store).trim()) return sendErr(res, 400, 'La tienda es obligatoria');
  const qty = Math.max(0, Math.floor(Number(quantity) || 0));
  const r = await db.run(
    'INSERT INTO inventory_products (name, sku, store, quantity, min_stock, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id',
    [String(name).trim(), String(sku || '').trim(), String(store).trim(), qty, Math.max(0, Math.floor(Number(min_stock) || 0)), isoNow(), isoNow()]);
  const product = await db.get('SELECT * FROM inventory_products WHERE id = ?', [r.lastID]);
  if (qty > 0) {
    await db.run('INSERT INTO inventory_movements (product_id, type, quantity, date, note, by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [product.id, 'entrada', qty, nowMX().date, 'Stock inicial', '', isoNow()]);
  }
  res.json({ ok: true, product });
});

app.put('/api/inventory/products/:id', auth, needAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const p = await db.get('SELECT * FROM inventory_products WHERE id = ?', [id]);
  if (!p) return sendErr(res, 404, 'Producto no encontrado');
  const { name, sku, store, min_stock } = req.body || {};
  await db.run('UPDATE inventory_products SET name = ?, sku = ?, store = ?, min_stock = ?, updated_at = ? WHERE id = ?',
    [name ?? p.name, sku ?? p.sku, store ?? p.store, min_stock == null ? p.min_stock : Math.max(0, Math.floor(Number(min_stock) || 0)), isoNow(), id]);
  res.json({ ok: true, product: await db.get('SELECT * FROM inventory_products WHERE id = ?', [id]) });
});

app.delete('/api/inventory/products/:id', auth, needAdmin, async (req, res) => {
  const id = Number(req.params.id);
  await db.run('DELETE FROM inventory_movements WHERE product_id = ?', [id]);
  await db.run('DELETE FROM inventory_products WHERE id = ?', [id]);
  res.json({ ok: true });
});

app.get('/api/inventory/movements', auth, needAdmin, async (req, res) => {
  const { product_id, limit } = req.query;
  let sql = `SELECT m.*, p.name AS product_name, p.store AS store FROM inventory_movements m JOIN inventory_products p ON p.id = m.product_id WHERE 1=1`;
  const params = [];
  if (product_id) { sql += ' AND m.product_id = ?'; params.push(Number(product_id)); }
  sql += ' ORDER BY m.date DESC, m.id DESC';
  const n = Math.min(200, Math.max(1, Number(limit) || 100));
  const rows = await db.all(sql, params);
  res.json({ movements: rows.slice(0, n) });
});

app.post('/api/inventory/movements', auth, needAdmin, async (req, res) => {
  const { product_id, type, quantity, date, note = '', by_name = '' } = req.body || {};
  const pid = Number(product_id);
  if (!['entrada', 'salida'].includes(type)) return sendErr(res, 400, 'El movimiento debe ser entrada o salida');
  const qty = Math.floor(Number(quantity) || 0);
  if (qty <= 0) return sendErr(res, 400, 'La cantidad debe ser mayor que cero');
  const p = await db.get('SELECT * FROM inventory_products WHERE id = ?', [pid]);
  if (!p) return sendErr(res, 404, 'Producto no encontrado');
  if (type === 'salida' && qty > p.quantity) return sendErr(res, 400, `No hay suficiente stock. Disponible: ${p.quantity}`);
  const d = date || nowMX().date;
  await db.run('INSERT INTO inventory_movements (product_id, type, quantity, date, note, by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [pid, type, qty, d, String(note || ''), String(by_name || ''), isoNow()]);
  const delta = type === 'entrada' ? qty : -qty;
  await db.run('UPDATE inventory_products SET quantity = quantity + ?, updated_at = ? WHERE id = ?', [delta, isoNow(), pid]);
  res.json({ ok: true, product: await db.get('SELECT * FROM inventory_products WHERE id = ?', [pid]) });
});

// ---------------------------------------------------------------- inventarios del empleado (solo su tienda)
// La tienda del empleado y la del producto se guardan como texto libre
// ("Sam's Club Santa Fe" o solo "Santa Fe"), por eso el cruce es por nombre
// normalizado: iguales, o todas las palabras de la más corta aparecen en la
// más larga ("Office Depot Querétaro" y "Office Depot Juriquilla" están dentro
// de "Office Depot Querétaro Juriquilla"). Nunca se expone ni se mueve stock
// de otra tienda.
function normStore(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}
function storeMatches(empStore, prodStore) {
  const a = normStore(empStore), b = normStore(prodStore);
  if (!a || !b) return false;
  if (a === b) return true;
  const wa = a.split(' '), wb = b.split(' ');
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  return short.every(w => long.includes(w));
}
async function myStoreProducts(req) {
  const e = await db.get('SELECT * FROM employees WHERE id = ?', [req.session.employee_id]);
  if (!e) return null;
  const all = await db.all('SELECT * FROM inventory_products ORDER BY name');
  return { employee: e, products: all.filter(p => storeMatches(e.store, p.store)) };
}

// Productos EcoFlow de la tienda asignada al empleado (solo lectura).
app.get('/api/inventory/mine', auth, async (req, res) => {
  if (req.session.role !== 'employee') return sendErr(res, 403, 'Solo para empleados');
  const mine = await myStoreProducts(req);
  if (!mine) return sendErr(res, 404, 'Empleado no encontrado');
  res.json({ products: mine.products, store: mine.employee.store });
});

// Historial de movimientos de la tienda del empleado (con quién lo hizo).
app.get('/api/inventory/mine/movements', auth, async (req, res) => {
  if (req.session.role !== 'employee') return sendErr(res, 403, 'Solo para empleados');
  const mine = await myStoreProducts(req);
  if (!mine) return sendErr(res, 404, 'Empleado no encontrado');
  const ids = new Set(mine.products.map(p => p.id));
  const rows = await db.all(`SELECT m.*, p.name AS product_name, p.store AS store FROM inventory_movements m JOIN inventory_products p ON p.id = m.product_id ORDER BY m.date DESC, m.id DESC`);
  res.json({ movements: rows.filter(m => ids.has(m.product_id)).slice(0, 50), store: mine.employee.store });
});

// Registrar entrada/salida en un producto de SU tienda. El empleado no puede
// crear/editar/eliminar productos ni mover stock de otra tienda. La salida no
// puede exceder el stock (misma regla que el admin). El nombre de quien lo
// registra se toma de la sesión, no del cliente.
app.post('/api/inventory/mine/movements', auth, async (req, res) => {
  if (req.session.role !== 'employee') return sendErr(res, 403, 'Solo para empleados');
  const { product_id, type, quantity, note = '' } = req.body || {};
  const pid = Number(product_id);
  if (!['entrada', 'salida'].includes(type)) return sendErr(res, 400, 'El movimiento debe ser entrada o salida');
  const qty = Math.floor(Number(quantity) || 0);
  if (qty <= 0) return sendErr(res, 400, 'La cantidad debe ser mayor que cero');
  const e = await db.get('SELECT * FROM employees WHERE id = ?', [req.session.employee_id]);
  if (!e) return sendErr(res, 404, 'Empleado no encontrado');
  const p = await db.get('SELECT * FROM inventory_products WHERE id = ?', [pid]);
  if (!p) return sendErr(res, 404, 'Producto no encontrado');
  if (!storeMatches(e.store, p.store)) return sendErr(res, 403, 'Ese producto no es de tu tienda');
  if (type === 'salida' && qty > p.quantity) return sendErr(res, 400, `No hay suficiente stock. Disponible: ${p.quantity}`);
  await db.run('INSERT INTO inventory_movements (product_id, type, quantity, date, note, by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [pid, type, qty, nowMX().date, String(note || ''), e.name, isoNow()]);
  const delta = type === 'entrada' ? qty : -qty;
  await db.run('UPDATE inventory_products SET quantity = quantity + ?, updated_at = ? WHERE id = ?', [delta, isoNow(), pid]);
  res.json({ ok: true, product: await db.get('SELECT * FROM inventory_products WHERE id = ?', [pid]) });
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
  // Dimensiones reales de la imagen (sin confiar en la etiqueta) para no estirarla
  function imageDims(dataUrl) {
    const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/.exec(dataUrl || '');
    if (!m) return null;
    const b = Buffer.from(m[1], 'base64');
    try {
      if (b[0] === 0x89 && b[1] === 0x50) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; // PNG
      if (b[0] === 0x47 && b[1] === 0x49) return { w: b.readUInt16LE(6), h: b.readUInt16LE(8) }; // GIF
      if (b[0] === 0xff && b[1] === 0xd8) { // JPEG: buscar marcador SOF
        let i = 2;
        while (i + 9 < b.length) {
          if (b[i] !== 0xff) { i++; continue; }
          const marker = b[i + 1];
          if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
          }
          const len = b.readUInt16BE(i + 2);
          i += 2 + len;
        }
        return null;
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
     WHERE a.date >= ? AND a.date <= ? ORDER BY a.date, e.name`, [start, end]);
  const byEmp = {};
  for (const d of days) { (byEmp[d.employee_id] = byEmp[d.employee_id] || { name: d.employee_name, store: d.store, days: [] }).days.push(d); }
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
      s.addText(`Comprobante de pago – ${emp.name}`, { x: 0.6, y: 0.3, w: 12.1, h: 0.6, fontSize: 24, bold: true });
      s.addText('Comprobante de pago y recibo de nómina como evidencia de cumplimiento de pago y prestaciones.', { x: 0.6, y: 0.95, w: 12.1, h: 0.5, fontSize: 15, color: '444444' });
      addPhoto(s, comp.data, 0.6, 1.6, 12.1, 5.5);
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
  const assets = await db.all("SELECT key, data, kind FROM assets WHERE kind IN ('cuadro', 'comprobante')");
  res.set('Content-Type', 'application/json');
  res.set('Content-Disposition', 'attachment; filename="jm-crew-central-backup-v1.json"');
  res.json({ format: 'jm-crew-central-backup-v1', exported_at: isoNow(), employees, attendance, incidences, credentials, inventory_products, inventory_movements, assets });
});

// ---------------------------------------------------------------- SPA fallback + start
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return sendErr(res, 404, 'Ruta no encontrada');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

initDb().then(() => {
  app.listen(PORT, () => console.log(`JM Crew Central en puerto ${PORT} (db: ${db.kind})`));
}).catch((e) => { console.error('Error iniciando la base de datos', e); process.exit(1); });
