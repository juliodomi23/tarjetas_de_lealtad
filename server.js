const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const {
  openDb, listBusinesses, getBusinessBySlug, createBusiness, updateBusiness, deleteBusiness,
  join, addStamp, redeemReward, getRewardTiers, addRewardTier, updateRewardTier, deleteRewardTier,
  stats, listCustomers, verifyPass,
  registerAppleDevice, unregisterAppleDevice, serialsForDevice, pushTokensForSerial,
  deleteCustomer,
} = require('./db');
const {
  generateApplePass, googleWalletSaveUrl, appleConfigured, googleConfigured,
  sendApplePush, updateGoogleLoyaltyObject, updateGoogleLoyaltyClass,
} = require('./wallet');

const PORT       = process.env.PORT || 3000;
const SUPER_PASS = process.env.SUPER_PASS || 'super-cambiar';
const DEFAULT_SLUG = process.env.DEFAULT_SLUG || 'negocio-1';

const db = openDb(process.env.DB_FILE || 'loyalty.db', {
  slug:          DEFAULT_SLUG,
  name:          process.env.BUSINESS_NAME  || 'Mi Negocio',
  primary_color: process.env.PRIMARY_COLOR  || '#E23B3B',
  logo_url:      process.env.LOGO_URL       || '',
  cycle_days:    Number(process.env.CYCLE_DAYS || 30),
  admin_pass:    process.env.ADMIN_PASS     || 'cambiar',
});

const app = express();
app.set('trust proxy', 1); // nginx delante: usar la IP real del cliente para el rate-limit
app.use(express.json());

// Headers de seguridad básicos (equivalente mínimo a helmet)
app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000',
  });
  next();
});

// La landing vive en la raíz para que Google la indexe sin redirección
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'public/landing.html')));
app.use(express.static(path.join(__dirname, 'public')));

if (SUPER_PASS === 'super-cambiar')
  console.warn('⚠️  SUPER_PASS sigue en el valor por defecto — cámbialo en ecosystem.config.js / entorno');

// ── Middlewares ───────────────────────────────────────────────────────────────

// ponytail: rate-limit en memoria por IP; pasar a express-rate-limit si hay varios procesos
const failedAuth = new Map(); // ip -> { count, until }
const MAX_FAILS = 10, BLOCK_MS = 15 * 60 * 1000;

function authBlocked(req, res) {
  const rec = failedAuth.get(req.ip);
  if (rec && rec.count >= MAX_FAILS && Date.now() < rec.until) {
    res.status(429).json({ error: 'Demasiados intentos, espera 15 minutos' });
    return true;
  }
  return false;
}

function authFailed(req) {
  const rec = failedAuth.get(req.ip) || { count: 0, until: 0 };
  rec.count++;
  rec.until = Date.now() + BLOCK_MS;
  failedAuth.set(req.ip, rec);
}

function checkPass(req, res, verify) {
  if (authBlocked(req, res)) return false;
  const pass = (req.headers.authorization || '').replace('Bearer ', '');
  const ok = verify(pass);
  if (!ok) { authFailed(req); res.status(401).json({ error: 'No autorizado' }); }
  else failedAuth.delete(req.ip);
  return ok;
}

// SUPER_PASS viene del entorno (no de la BD), se compara en texto plano tiempo-constante
function superPassOk(pass) {
  return pass.length === SUPER_PASS.length &&
    crypto.timingSafeEqual(Buffer.from(pass), Buffer.from(SUPER_PASS));
}

function superAdmin(req, res, next) {
  if (checkPass(req, res, superPassOk)) next();
}

function withBusiness(req, res, next) {
  const slug = req.params.slug || req.query.b;
  if (!slug) return res.status(400).json({ error: 'Falta el negocio (b=slug)' });
  const biz = getBusinessBySlug(db, slug);
  if (!biz || !biz.active) return res.status(404).json({ error: 'Negocio no encontrado' });
  req.biz = biz;
  next();
}

function staff(req, res, next) {
  if (checkPass(req, res, pass => verifyPass(pass, req.biz.admin_pass))) next();
}

// El gestor fija el total: no hay escaneos, premios automáticos ni cooldown.
app.put('/api/integration/dentu/carnet', (req, res) => {
  const key = process.env.DENTU_SERVER_KEY;
  if (!key) return res.status(503).json({ error: 'Dentu no configurado' });
  if (!checkPass(req, res, pass => {
    const digest = value => crypto.createHash('sha256').update(value).digest();
    return crypto.timingSafeEqual(digest(pass), digest(key));
  })) return;
  const { name, phone, stamps } = req.body;
  if (typeof name !== 'string' || !name.trim() || name.length > 160 ||
      typeof phone !== 'string' || !/^(?:\+?52)?\d{10}$/.test(phone) ||
      !Number.isSafeInteger(stamps) || stamps < 0)
    return res.status(400).json({ error: 'Nombre, teléfono o consultas inválidos' });
  const result = db.transaction(() => {
    let biz = getBusinessBySlug(db, 'dentu');
    if (!biz) biz = createBusiness(db, { slug: 'dentu', name: 'Dentu', cycle_days: 0,
      primary_color: '#0EA5E9', admin_pass: crypto.randomBytes(32).toString('hex') });
    if (!biz.active) return null;
    db.prepare('UPDATE businesses SET cycle_days=0 WHERE id=?').run(biz.id);
    const token = join(db, biz.id, phone.replace(/^\+?52(?=\d{10}$)/, ''), name.trim());
    const previous = db.prepare('SELECT * FROM customers WHERE token=?').get(token);
    const changed = previous.stamps !== stamps || previous.name !== name.trim();
    if (changed) db.prepare('UPDATE customers SET name=?,stamps=?,wallet_updated_at=? WHERE token=?')
      .run(name.trim(), stamps, new Date().toISOString(), token);
    return { token, changed };
  })();
  if (!result) return res.status(403).json({ error: 'Negocio desactivado' });
  if (result.changed) notifyWalletChanged(result.token);
  const base = (process.env.APP_URL || 'https://lealtad.ambarrojostudios.cloud').replace(/\/$/, '');
  res.set('Cache-Control', 'no-store').json({
    stamps,
    apple_url: appleConfigured() ? `${base}/api/pass/apple?t=${result.token}` : null,
    google_url: googleConfigured() ? `${base}/api/pass/google?t=${result.token}` : null,
  });
});

const { validKey, cards, resolveCard } = require('./integration').installIntegration(app, db, { checkPass, getBusinessBySlug, verifyPass });
app.use((req, res, next) => {
  const pass = (req.headers.authorization || '').replace('Bearer ', '');
  if (!pass.startsWith('aurum_')) return next();
  const permitted = (req.method === 'GET' && /^\/api\/[^/]+\/(stats|customers)$/.test(req.path)) ||
    (req.method === 'POST' && ['/api/stamp', '/api/redeem', '/api/integration/revoke'].includes(req.path));
  if (!permitted) return res.status(403).json({ error: 'Esta llave no permite esa operación' });
  if (req.method === 'POST' && ['/api/stamp','/api/redeem'].includes(req.path)) {
    const token = resolveCard(pass,req.body.token);
    if (!checkPass(req,res,()=>!!token)) return;
    req.body.token = token;
  }
  next();
});
function integrationReader(req, res, next) {
 if (checkPass(req, res, pass => validKey(pass, req.biz.id) || verifyPass(pass, req.biz.admin_pass))) next();
}

// ── Negocios (público y super-admin) ─────────────────────────────────────────

// Lista pública: solo campos que el cliente necesita para mostrar el picker
app.get('/api/businesses', (req, res) =>
  res.json(listBusinesses(db).map(b => ({
    id: b.id, slug: b.slug, name: b.name,
    primary_color: b.primary_color, logo_url: b.logo_url,
    card_bg: b.card_bg, card_bg_image: b.card_bg_image, card_text_color: b.card_text_color, tagline: b.tagline,
  }))));

app.post('/api/businesses', superAdmin, (req, res) => {
  const { slug, name, primary_color, logo_url, cycle_days, admin_pass } = req.body;
  if (!slug || !name || !admin_pass) return res.status(400).json({ error: 'Faltan campos: slug, name, admin_pass' });
  try {
    const biz = createBusiness(db, { slug, name, primary_color, logo_url, cycle_days, admin_pass });
    res.json(biz);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Super-admin puede editar cualquier negocio sin necesitar su admin_pass
app.put('/api/admin/businesses/:slug', superAdmin, (req, res) => {
  const biz = getBusinessBySlug(db, req.params.slug);
  if (!biz) return res.status(404).json({ error: 'Negocio no encontrado' });
  try {
    const updated = updateBusiness(db, req.params.slug, req.body);
    updateGoogleLoyaltyClass(updated).catch(() => {});
    res.json(updated);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Borrado definitivo: negocio + todos sus clientes, sellos y recompensas
app.delete('/api/admin/businesses/:slug', superAdmin, (req, res) => {
  const biz = getBusinessBySlug(db, req.params.slug);
  if (!biz) return res.status(404).json({ error: 'Negocio no encontrado' });
  deleteBusiness(db, req.params.slug);
  res.json({ ok: true });
});

// Vista enriquecida para el panel de Ámbar Rojo (incluye métricas, activos e inactivos)
app.get('/api/admin/businesses', superAdmin, (req, res) => {
  const list = listBusinesses(db, { all: true });
  const enriched = list.map(b => ({
    ...b,
    customers: db.prepare('SELECT COUNT(*) n FROM customers WHERE business_id=?').get(b.id).n,
    total_stamps: db.prepare('SELECT COUNT(*) n FROM stamps_log WHERE business_id=?').get(b.id).n,
    new_today: db.prepare(`SELECT COUNT(*) n FROM customers WHERE business_id=? AND date(created_at,'localtime')=date('now','localtime')`).get(b.id).n,
  }));
  res.json(enriched);
});

// ── Subida de logo (dueño o super-admin) ──────────────────────────────────────

// Se guarda junto a la base de datos (volumen persistente), no en public/:
// el código de la app se reemplaza en cada deploy, /data no.
const LOGO_DIR = path.join(path.dirname(path.resolve(process.env.DB_FILE || 'loyalty.db')), 'uploads', 'logos');
fs.mkdirSync(LOGO_DIR, { recursive: true });
app.use('/uploads/logos', express.static(LOGO_DIR));

const uploadLogo = multer({
  storage: multer.diskStorage({
    destination: LOGO_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(8).toString('hex') + path.extname(file.originalname).toLowerCase()),
  }),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /^image\/(png|jpe?g|webp)$/.test(file.mimetype)),
}).single('logo');

function handleLogoUpload(req, res) {
  uploadLogo(req, res, err => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Imagen muy pesada (máx 2MB)' : 'Error al subir imagen' });
    if (!req.file) return res.status(400).json({ error: 'Sube una imagen png, jpg o webp' });
    // URL absoluta: Google/Apple Wallet la descargan desde sus propios servidores,
    // una ruta relativa (/uploads/...) no significa nada para ellos.
    res.json({ url: `${req.protocol}://${req.get('host')}/uploads/logos/${req.file.filename}` });
  });
}

app.post('/api/uploads/logo', superAdmin, handleLogoUpload);
app.post('/api/:slug/logo', withBusiness, staff, handleLogoUpload);

// ── Config por negocio (público) ──────────────────────────────────────────────

app.get('/api/config', withBusiness, (req, res) => {
  const b = req.biz;
  res.json({
    id: b.id, slug: b.slug, business: b.name,
    primary_color: b.primary_color, logo_url: b.logo_url,
    card_bg: b.card_bg, card_bg_image: b.card_bg_image, card_text_color: b.card_text_color, tagline: b.tagline,
    cycle_days: b.cycle_days,
    reward_tiers: getRewardTiers(db, b.id),
  });
});

// ── Clientes ──────────────────────────────────────────────────────────────────

// ponytail: rate-limit en memoria por IP; suficiente para un solo proceso
const joinLog = new Map(); // ip -> [timestamps]
const JOIN_MAX = 5, JOIN_WINDOW_MS = 10 * 60 * 1000;

app.post('/api/join', (req, res) => {
  const now = Date.now();
  const hits = (joinLog.get(req.ip) || []).filter(t => now - t < JOIN_WINDOW_MS);
  if (hits.length >= JOIN_MAX)
    return res.status(429).json({ error: 'Demasiados registros, intenta más tarde' });
  hits.push(now);
  joinLog.set(req.ip, hits);

  const biz = getBusinessBySlug(db, req.body.business_slug);
  if (!biz || !biz.active) return res.status(404).json({ error: 'Negocio no encontrado' });
  try {
    const token = join(db, biz.id, req.body.phone, req.body.name);
    res.json({ token, business: { id: biz.id, slug: biz.slug, name: biz.name, primary_color: biz.primary_color, logo_url: biz.logo_url,
      card_bg: biz.card_bg, card_bg_image: biz.card_bg_image, card_text_color: biz.card_text_color, tagline: biz.tagline } });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/card', (req, res) => {
  const c = db.prepare(`SELECT c.*, b.name AS business_name, b.slug, b.primary_color, b.logo_url, b.card_bg, b.card_bg_image, b.card_text_color, b.tagline, b.cycle_days, b.id AS business_id
    FROM customers c JOIN businesses b ON c.business_id=b.id WHERE c.token=?`).get(req.query.t);
  if (!c) return res.status(404).json({ error: 'No encontrado' });
  res.json({
    name: c.name, stamps: c.stamps, total_rewards: c.total_rewards,
    pending_rewards: c.total_rewards - (c.redeemed_rewards || 0), cycle_start: c.cycle_start,
    business: c.business_name, slug: c.slug, primary_color: c.primary_color, logo_url: c.logo_url,
    card_bg: c.card_bg, card_bg_image: c.card_bg_image, card_text_color: c.card_text_color, tagline: c.tagline,
    cycle_days: c.cycle_days,
    reward_tiers: getRewardTiers(db, c.business_id),
  });
});

// Borrar cuenta del cliente (App Store 5.1.1(v): toda app con alta de cuenta
// debe permitir borrarla desde la misma app).
app.delete('/api/card', (req, res) => {
  const token = req.query.t || req.body.token;
  if (!token) return res.status(400).json({ error: 'Falta token' });
  const ok = deleteCustomer(db, token);
  if (!ok) return res.status(404).json({ error: 'No encontrado' });
  res.json({ ok: true });
});

// ── Staff: sellar ─────────────────────────────────────────────────────────────

// Sellar/canjear aceptan la clave del personal (si existe) o la del dueño.
// El panel (stats, clientes, settings) sigue siendo solo del dueño.
const stampPassOk = biz => pass =>
  validKey(pass, biz.id) || (biz.staff_pass && verifyPass(pass, biz.staff_pass)) || verifyPass(pass, biz.admin_pass);

// Aviso a n8n cuando un cliente gana premio (fire-and-forget, opcional)
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
function notifyEarned(biz, customer, result) {
  if (!WEBHOOK_URL || !result.earned.length) return;
  fetch(WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      event: 'reward_earned',
      business: biz.name, slug: biz.slug,
      name: customer.name, phone: customer.phone,
      earned: result.earned.map(t => t.description),
      pending_rewards: result.total_rewards - (customer.redeemed_rewards || 0),
    }),
  }).catch(e => console.error('webhook n8n falló:', e.message));
}

// Avisa a Apple/Google Wallet que el pase de este cliente cambio (sellos o
// canje) — sin esto la tarjeta se queda pegada con el numero de cuando se
// agrego. Nunca bloquea la respuesta al staff: fire-and-forget con su propio catch.
function notifyWalletChanged(token) {
  const c = db.prepare('SELECT * FROM customers WHERE token=?').get(token);
  if (!c) return;
  const biz = db.prepare('SELECT * FROM businesses WHERE id=?').get(c.business_id);
  const tiers = getRewardTiers(db, c.business_id);
  updateGoogleLoyaltyObject(
    { token: c.token, name: c.name, stamps: c.stamps, phone: c.phone, pending_rewards: c.total_rewards - c.redeemed_rewards, reward_label: c.last_reward_label },
    { name: biz.name, slug: biz.slug },
    tiers,
  ).catch(() => {});
  pushTokensForSerial(db, token).forEach(pt => sendApplePush(pt).catch(() => {}));
}

// El token ya identifica al negocio; verificamos el pass contra ese negocio.
app.post('/api/stamp', (req, res) => {
  const token = req.body.token;
  if (!token) return res.status(400).json({ error: 'Falta token' });
  const customer = db.prepare('SELECT * FROM customers WHERE token=?').get(token);
  if (!customer) return res.status(404).json({ error: 'Cliente no encontrado' });
  const biz = db.prepare('SELECT * FROM businesses WHERE id=?').get(customer.business_id);
  if (!biz.active) return res.status(403).json({ error: 'Negocio desactivado' });
  if (!checkPass(req, res, stampPassOk(biz))) return;
  if (biz.slug === 'dentu') return res.status(403).json({ error: 'El carnet se actualiza desde el gestor' });
  try {
    const result = addStamp(db, token, biz);
    notifyEarned(biz, customer, result);
    notifyWalletChanged(token);
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Canjear un premio pendiente (misma autenticación que sellar)
app.post('/api/redeem', (req, res) => {
  const token = req.body.token;
  if (!token) return res.status(400).json({ error: 'Falta token' });
  const customer = db.prepare('SELECT business_id FROM customers WHERE token=?').get(token);
  if (!customer) return res.status(404).json({ error: 'Cliente no encontrado' });
  const biz = db.prepare('SELECT * FROM businesses WHERE id=?').get(customer.business_id);
  if (!biz.active) return res.status(403).json({ error: 'Negocio desactivado' });
  if (!checkPass(req, res, stampPassOk(biz))) return;
  if (biz.slug === 'dentu') return res.status(403).json({ error: 'Los beneficios se aplican desde el gestor' });
  try {
    const result = redeemReward(db, token, biz);
    notifyWalletChanged(token);
    res.json(result);
  }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// ── Staff: panel por negocio ──────────────────────────────────────────────────

app.get('/api/:slug/stats',      withBusiness, integrationReader, (req, res) => res.json(stats(db, req.biz.id)));
app.get('/api/:slug/customers',  withBusiness, integrationReader, (req, res) => res.json(validKey((req.headers.authorization || '').replace('Bearer ', ''), req.biz.id) ? cards(req.biz.id, listCustomers(db, req.biz.id)) : listCustomers(db, req.biz.id)));
app.get('/api/:slug/reward-tiers', withBusiness, staff, (req, res) => res.json(getRewardTiers(db, req.biz.id)));

app.post('/api/:slug/reward-tiers', withBusiness, staff, (req, res) => {
  const stamps_required = Number(req.body.stamps_required);
  const { description } = req.body;
  if (!stamps_required || !description) return res.status(400).json({ error: 'Faltan campos' });
  res.json(addRewardTier(db, req.biz.id, stamps_required, description));
});

app.put('/api/:slug/reward-tiers/:id', withBusiness, staff, (req, res) => {
  const stamps_required = Number(req.body.stamps_required);
  const { description } = req.body;
  if (!stamps_required || !description) return res.status(400).json({ error: 'Faltan campos' });
  res.json(updateRewardTier(db, req.biz.id, req.params.id, stamps_required, description));
});

app.delete('/api/:slug/reward-tiers/:id', withBusiness, staff, (req, res) =>
  res.json(deleteRewardTier(db, req.biz.id, req.params.id)));

app.put('/api/:slug/settings', withBusiness, staff, (req, res) => {
  try {
    const biz = updateBusiness(db, req.biz.slug, {
      name:          req.body.name,
      primary_color: req.body.primary_color,
      logo_url:      req.body.logo_url,
      card_bg:         req.body.card_bg,
      card_bg_image:   req.body.card_bg_image,
      card_text_color: req.body.card_text_color,
      tagline:         req.body.tagline,
      staff_pass:      req.body.staff_pass,
      cycle_days:    req.body.cycle_days !== undefined ? Number(req.body.cycle_days) : undefined,
    });
    updateGoogleLoyaltyClass(biz).catch(() => {});
    res.json(biz);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ── Wallet ─────────────────────────────────────────────────────────────────────

// Página de registro / tarjeta del cliente
app.get('/join', (_req, res) => res.sendFile(path.join(__dirname, 'public/join.html')));

// Qué wallets están configurados (para la UI)
app.get('/api/wallets', (_req, res) => res.json({ apple: appleConfigured(), google: googleConfigured() }));

function customerWithBusiness(token) {
  return db.prepare(`SELECT c.*, b.name AS business_name, b.slug, b.primary_color, b.logo_url, b.card_bg_image, b.card_text_color, b.id AS business_id
    FROM customers c JOIN businesses b ON c.business_id=b.id WHERE c.token=?`).get(token);
}

async function buildApplePassBuffer(c) {
  return generateApplePass(
    { token: c.token, name: c.name, stamps: c.stamps, phone: c.phone, pending_rewards: c.total_rewards - c.redeemed_rewards, reward_label: c.last_reward_label },
    { name: c.business_name, slug: c.slug, primary_color: c.primary_color, logo_url: c.logo_url, card_bg_image: c.card_bg_image, card_text_color: c.card_text_color },
    getRewardTiers(db, c.business_id),
  );
}

// Descarga .pkpass para Apple Wallet
app.get('/api/pass/apple', async (req, res) => {
  const c = customerWithBusiness(req.query.t);
  if (!c) return res.status(404).json({ error: 'No encontrado' });
  try {
    const buf = await buildApplePassBuffer(c);
    res.set({ 'Content-Type': 'application/vnd.apple.pkpass', 'Content-Disposition': 'attachment; filename="aurum.pkpass"' });
    res.send(buf);
  } catch (e) { res.status(503).json({ error: e.message }); }
});

// ── Apple Wallet: Web Service (protocolo de actualizaciones push) ─────────────
// El pase trae authenticationToken=token del cliente; Apple manda
// "Authorization: ApplePass <token>" en cada llamada de este servicio.
function appleAuthOk(req, token) {
  return (req.headers.authorization || '') === `ApplePass ${token}`;
}

// El telefono registra el device+pase la primera vez que lo agrega a Wallet.
app.post('/apple-wallet/v1/devices/:deviceId/registrations/:passTypeId/:serial', (req, res) => {
  const c = customerWithBusiness(req.params.serial);
  if (!c || !appleAuthOk(req, c.token)) return res.status(401).end();
  const pushToken = req.body && req.body.pushToken;
  if (!pushToken) return res.status(400).end();
  registerAppleDevice(db, req.params.deviceId, req.params.passTypeId, req.params.serial, pushToken);
  res.status(201).json({});
});

// Apple pregunta, para un dispositivo, cuales de sus pases registrados cambiaron.
app.get('/apple-wallet/v1/devices/:deviceId/registrations/:passTypeId', (req, res) => {
  const { serialNumbers, lastUpdated } = serialsForDevice(db, req.params.deviceId, req.params.passTypeId, req.query.passesUpdatedSince);
  if (!serialNumbers.length) return res.status(204).end();
  res.json({ serialNumbers, lastUpdated });
});

// El telefono pide el pase actualizado (llega solo despues del push, o de vez en cuando).
app.get('/apple-wallet/v1/passes/:passTypeId/:serial', async (req, res) => {
  const c = customerWithBusiness(req.params.serial);
  if (!c || !appleAuthOk(req, c.token)) return res.status(401).end();
  try {
    const buf = await buildApplePassBuffer(c);
    res.set({ 'Content-Type': 'application/vnd.apple.pkpass', 'Last-Modified': c.wallet_updated_at });
    res.send(buf);
  } catch (e) { res.status(503).json({ error: e.message }); }
});

// El usuario quito el pase de Wallet — dejar de mandarle push.
app.delete('/apple-wallet/v1/devices/:deviceId/registrations/:passTypeId/:serial', (req, res) => {
  const c = customerWithBusiness(req.params.serial);
  if (!c || !appleAuthOk(req, c.token)) return res.status(401).end();
  unregisterAppleDevice(db, req.params.deviceId, req.params.serial);
  res.status(200).end();
});

// Apple manda aqui errores del propio telefono; solo hay que responder 200.
app.post('/apple-wallet/v1/log', (_req, res) => res.status(200).end());

// Cualquier llamada de Apple a una ruta que no matcheamos (ej. por un typo en
// webServiceURL) antes daba 404 en total silencio, sin quedar rastro en ningun
// lado — asi se nos fue un bug real varias horas. Ahora al menos queda logueado.
app.use('/apple-wallet', (req, res) => {
  console.warn(`apple-wallet: ruta no encontrada ${req.method} ${req.originalUrl}`);
  res.status(404).end();
});

// Redirige al link de Google Wallet
app.get('/api/pass/google', (req, res) => {
  const c = db.prepare(`SELECT c.*, b.name AS business_name, b.slug, b.primary_color, b.logo_url, b.card_bg_image, b.id AS business_id
    FROM customers c JOIN businesses b ON c.business_id=b.id WHERE c.token=?`).get(req.query.t);
  if (!c) return res.status(404).json({ error: 'No encontrado' });
  try {
    const url = googleWalletSaveUrl(
      { token: c.token, name: c.name, stamps: c.stamps, phone: c.phone, pending_rewards: c.total_rewards - c.redeemed_rewards, reward_label: c.last_reward_label },
      { name: c.business_name, slug: c.slug, primary_color: c.primary_color, logo_url: c.logo_url, card_bg_image: c.card_bg_image },
      getRewardTiers(db, c.business_id),
    );
    res.redirect(url);
  } catch (e) { res.status(503).json({ error: e.message }); }
});

app.listen(PORT, () => console.log(`Lealtad multi-tenant en http://localhost:${PORT}`));
