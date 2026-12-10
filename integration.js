const crypto = require('crypto');
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const equal = (a, b) => crypto.timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
function installIntegration(app, db, { checkPass, getBusinessBySlug, verifyPass }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS integration_cards (
      alias TEXT PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      customer_token TEXT NOT NULL, UNIQUE(business_id, customer_token)
    );
    CREATE TABLE IF NOT EXISTS integration_codes (
      hash TEXT PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      redirect_uri TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS integration_keys (
      id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, revoked_at INTEGER
    );
  `);
  const secret = process.env.AURUM_INTEGRATION_SECRET;
  const allowed = uri => {
    try {
      const url = new URL(uri);
      return !url.username && !url.password && !url.hash &&
        ['https:', 'http:'].includes(url.protocol) &&
        (process.env.CRM_ORIGINS || '').split(',').map(x => x.trim()).includes(url.origin);
    } catch { return false; }
  };
  const validKey = (pass, businessId) => pass.startsWith('aurum_') &&
    !!db.prepare('SELECT id FROM integration_keys WHERE hash=? AND business_id=? AND revoked_at IS NULL').get(hash(pass), businessId);
  app.post('/api/integration/authorize', (req, res) => {
    const { slug, redirect_uri, state, clave } = req.body;
    if (!secret) return res.status(503).json({ error: 'Integración no configurada' });
    if (!allowed(redirect_uri) || typeof state !== 'string' || !/^[a-f0-9]{64}$/.test(state))
      return res.status(400).json({ error: 'Destino no permitido' });
    const biz = getBusinessBySlug(db, slug);
    if (!checkPass(req, res, () => !!biz?.active && verifyPass(String(clave || ''), biz.admin_pass))) return;
    const code = crypto.randomBytes(32).toString('hex');
    db.prepare('INSERT INTO integration_codes(hash,business_id,redirect_uri,expires_at) VALUES(?,?,?,?)')
      .run(hash(code), biz.id, redirect_uri, Date.now() + 300000);
    const url = new URL(redirect_uri);
    url.searchParams.set('state', state); url.searchParams.set('code', code);
    res.set('Cache-Control', 'no-store').json({ url: url.href });
  });
  app.post('/api/integration/token', (req, res) => {
    if (!checkPass(req, res, pass => !!secret && equal(pass, secret))) return;
    const { code, redirect_uri } = req.body;
    if (!allowed(redirect_uri)) return res.status(400).json({ error: 'Destino no permitido' });
    const token = crypto.randomBytes(32).toString('hex');
    const issue = db.transaction(() => {
      const row = db.prepare('SELECT * FROM integration_codes WHERE hash=?').get(hash(code));
      if (!row || row.used_at || row.expires_at <= Date.now() || row.redirect_uri !== redirect_uri) return null;
      const biz = db.prepare('SELECT slug,active FROM businesses WHERE id=?').get(row.business_id);
      if (!biz?.active) return null;
      db.prepare('UPDATE integration_codes SET used_at=? WHERE hash=?').run(Date.now(), row.hash);
      db.prepare('INSERT INTO integration_keys(business_id,hash,created_at) VALUES(?,?,?)').run(row.business_id, hash('aurum_' + token), Date.now());
      return biz.slug;
    });
    const slug = issue();
    if (!slug) return res.status(400).json({ error: 'Código inválido, usado o vencido' });
    res.set('Cache-Control', 'no-store').json({ slug, token: 'aurum_' + token });
  });
  app.post('/api/integration/revoke', (req, res) => {
    const pass = (req.headers.authorization || '').replace('Bearer ', '');
    const row = db.prepare('SELECT * FROM integration_keys WHERE hash=?').get(hash(pass));
    if (!checkPass(req, res, () => !!row)) return;
    db.prepare('UPDATE integration_keys SET revoked_at=COALESCE(revoked_at,?) WHERE id=?').run(Date.now(), row.id);
    res.json({ ok: true });
  });
  const owner = (req, res, next) => {
    const biz = getBusinessBySlug(db, req.params.slug);
    if (!checkPass(req, res, pass => !!biz && verifyPass(pass, biz.admin_pass))) return;
    req.biz = biz; next();
  };
  app.get('/api/:slug/integrations', owner, (req, res) => res.json(db.prepare('SELECT id,created_at FROM integration_keys WHERE business_id=? AND revoked_at IS NULL').all(req.biz.id)));
  app.delete('/api/:slug/integrations/:id', owner, (req, res) => {
    db.prepare('UPDATE integration_keys SET revoked_at=? WHERE id=? AND business_id=?').run(Date.now(), req.params.id, req.biz.id);
    res.json({ ok: true });
  });
  const cards = (businessId, customers) => customers.map(customer => {
    let row = db.prepare('SELECT alias FROM integration_cards WHERE business_id=? AND customer_token=?').get(businessId, customer.token);
    if (!row) {
      row = {alias:'crmcard_' + crypto.randomBytes(32).toString('hex')};
      db.prepare('INSERT INTO integration_cards(alias,business_id,customer_token) VALUES(?,?,?)').run(row.alias,businessId,customer.token);
    }
    return {...customer,token:row.alias};
  });
  const resolveCard = (pass, alias) => {
    const row = db.prepare('SELECT * FROM integration_cards WHERE alias=?').get(String(alias));
    return row && validKey(pass,row.business_id) ? row.customer_token : null;
  };
  return { validKey, cards, resolveCard };
}
module.exports = { installIntegration };

