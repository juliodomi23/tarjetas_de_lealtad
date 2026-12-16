// Test de integración HTTP: levanta server.js real y ejercita el flujo completo.
// Corre con: node test-http.js (incluido en npm test)
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');

const PORT = 3997;
const DB = 'test-http-tmp.db';
const BASE = `http://localhost:${PORT}`;

const req = async (method, url, { body, auth } = {}) => {
  const r = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};

async function main() {
  // Alta de negocio (superadmin) y recompensa
  let r = await req('POST', '/api/businesses', { body: { slug: 'nuevo', name: 'Nuevo', admin_pass: 'dueno1' }, auth: 'sup' });
  assert.strictEqual(r.status, 200, 'superadmin crea negocio');
  r = await req('POST', '/api/businesses', { body: { slug: 'x', name: 'X', admin_pass: 'x' }, auth: 'clave-mala' });
  assert.strictEqual(r.status, 401, 'superadmin con clave mala → 401');

  await req('POST', '/api/nuevo/reward-tiers', { body: { stamps_required: 2, description: 'Premio' }, auth: 'dueno1' });

  // Clave de personal separada: sella pero no ve el panel
  r = await req('PUT', '/api/nuevo/settings', { body: { staff_pass: 'staff1' }, auth: 'dueno1' });
  assert.strictEqual(r.status, 200, 'dueño define clave de personal');

  // Registro de cliente
  r = await req('POST', '/api/join', { body: { business_slug: 'nuevo', phone: '9930000001', name: 'Ana' } });
  assert.strictEqual(r.status, 200, 'join ok');
  const token = r.data.token;

  // Sello con clave de personal
  r = await req('POST', '/api/stamp', { body: { token }, auth: 'staff1' });
  assert.strictEqual(r.status, 200, 'staff_pass sella');
  // El personal NO entra al panel
  r = await req('GET', '/api/nuevo/stats', { auth: 'staff1' });
  assert.strictEqual(r.status, 401, 'staff_pass no ve el panel');
  r = await req('GET', '/api/nuevo/stats', { auth: 'dueno1' });
  assert.strictEqual(r.status, 200, 'dueño sí ve el panel');

  // Segundo sello: el cooldown de 120s lo bloquea → lo saltamos moviendo el log
  require('better-sqlite3')(DB).prepare(`UPDATE stamps_log SET ts=datetime('now','-5 minutes')`).run();
  r = await req('POST', '/api/stamp', { body: { token }, auth: 'dueno1' });
  assert.strictEqual(r.data.earned.length, 1, 'segundo sello gana premio');

  // Canje con clave de personal; doble canje rechazado
  r = await req('GET', '/api/card?t=' + token);
  assert.strictEqual(r.data.pending_rewards, 1, 'card muestra pendiente');
  r = await req('POST', '/api/redeem', { body: { token }, auth: 'staff1' });
  assert.strictEqual(r.data.pending, 0, 'canje ok con staff_pass');
  r = await req('POST', '/api/redeem', { body: { token }, auth: 'staff1' });
  assert.strictEqual(r.status, 400, 'sin pendientes → 400');

  // Desactivar clave de personal: deja de funcionar, la del dueño sigue
  await req('PUT', '/api/nuevo/settings', { body: { staff_pass: '' }, auth: 'dueno1' });
  r = await req('POST', '/api/stamp', { body: { token: 'token-inexistente' }, auth: 'staff1' });
  assert.strictEqual(r.status, 404, 'valida token antes que clave');
  require('better-sqlite3')(DB).prepare(`UPDATE stamps_log SET ts=datetime('now','-5 minutes')`).run();
  r = await req('POST', '/api/stamp', { body: { token }, auth: 'staff1' });
  assert.strictEqual(r.status, 401, 'staff_pass desactivada → 401');

  // config pública no filtra claves
  r = await req('GET', '/api/config?b=nuevo');
  assert.strictEqual(r.data.admin_pass, undefined, 'config no expone claves');
  assert.strictEqual(r.data.staff_pass, undefined, 'config no expone staff_pass');

  const carnet = { name: 'Paciente prueba', phone: '9611234567', stamps: 12 };
  r = await req('PUT', '/api/integration/dentu/carnet', { body: carnet });
  assert.strictEqual(r.status, 401);
  r = await req('PUT', '/api/integration/dentu/carnet', { body: carnet, auth: 'dentu-test-key' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.data.stamps, 12);
  const local = require('better-sqlite3')(DB);
  const first = local.prepare("SELECT c.* FROM customers c JOIN businesses b ON b.id=c.business_id WHERE b.slug='dentu'").get();
  await req('PUT', '/api/integration/dentu/carnet', { body: carnet, auth: 'dentu-test-key' });
  assert.strictEqual(local.prepare('SELECT COUNT(*) n FROM customers WHERE business_id=?').get(first.business_id).n, 1);
  assert.strictEqual(local.prepare('SELECT wallet_updated_at FROM customers WHERE token=?').get(first.token).wallet_updated_at, first.wallet_updated_at);
  local.prepare("UPDATE customers SET cycle_start='2000-01-01' WHERE token=?").run(first.token);
  r = await req('GET', '/api/card?t=' + first.token);
  assert.strictEqual(r.data.stamps, 12);
  assert.strictEqual(local.prepare('SELECT cycle_days FROM businesses WHERE id=?').get(first.business_id).cycle_days, 0);
  r = await req('PUT', '/api/integration/dentu/carnet', { body: { ...carnet, stamps: 3 }, auth: 'dentu-test-key' });
  assert.strictEqual(r.data.stamps, 3, 'fija total y permite corregirlo sin cooldown');
  assert.strictEqual(local.prepare('SELECT stamps FROM customers WHERE token=?').get(first.token).stamps, 3);
  r = await req('PUT', '/api/integration/dentu/carnet', { body: { ...carnet, stamps: -1 }, auth: 'dentu-test-key' });
  assert.strictEqual(r.status, 400);
  local.close();
  console.log('OK http');
}

// En Windows el unlink del finally puede fallar si el server aún no soltó el
// archivo — limpiamos también antes de arrancar para no heredar datos sucios.
try { fs.unlinkSync(DB); } catch {}

const server = cp.spawn('node', ['server.js'], {
  env: { ...process.env, DB_FILE: DB, PORT: String(PORT), SUPER_PASS: 'sup', ADMIN_PASS: 'seed', DEFAULT_SLUG: 'seed', DENTU_SERVER_KEY: 'dentu-test-key', APPLE_TEAM_ID: '', GOOGLE_SERVICE_ACCOUNT: '' },
  stdio: ['ignore', 'ignore', 'inherit'],
});

async function waitForServer() {
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw new Error(`Servidor terminó: ${server.exitCode}`);
    try { if ((await fetch(BASE + '/api/businesses')).ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('El servidor de pruebas no inició');
}
waitForServer().then(() => {
  return main()
    .then(() => process.exitCode = 0)
    .catch(e => { console.error(e.message); process.exitCode = 1; })
    .finally(() => { server.kill(); try { fs.unlinkSync(DB); } catch {} });
}).catch(e => { console.error(e); server.kill(); process.exitCode = 1; });
