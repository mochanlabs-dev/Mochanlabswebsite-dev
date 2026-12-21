// Tests for CLMS: the copy from the old database, the app protocol, the mobile endpoints and the admin API.
//
// They need a throwaway Postgres, never a real database. Easiest is pglite over a socket:
//   npx pglite-server --db=memory:// --port=5434 --max-connections=5       (from any project that has pglite-socket)
//   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5434/postgres DATABASE_SSL=disable node --test server/test/*.test.js
// Without DATABASE_URL every test is skipped. With one, the test REFUSES to run unless the host is local, because it
// drops and creates schemas.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');

const URL_ENV = process.env.DATABASE_URL || '';
const skip = !URL_ENV;
if (!skip) {
  const host = new URL(URL_ENV).hostname;
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
    throw new Error(`Refusing to run the licence tests against a non-local database host (${host}).`);
  }
}

// Environment for the code under test (set before it is loaded).
delete process.env.CLMS_DATABASE_URL;
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' });
process.env.LICENSE_SIGNING_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
const SECRET = 'test-mobile-service-secret-0123456789-abcdefghijkl';
process.env.MOBILE_SERVICE_SECRET = SECRET;
process.env.ADMIN_TOKEN_SECRET = 'test-admin-token-secret';
process.env.WEIGHBRIDGE_WEB_OPS_KEY = 'test-ops-key-0123456789-abcdefghijklmnop';
process.env.VERCEL = '1'; // logger: console only, no log files
process.env.DATABASE_SSL = 'disable';

let server, webServer, base, db, adminToken;
const read = (...p) => fs.readFileSync(path.join(__dirname, ...p), 'utf8');

// A stand-in for the hosted Weighbridge's operations API.
const web = { clients: new Map(), calls: [], down: false };
function fakeWeb(req, res) {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers['x-ops-key'] !== process.env.WEIGHBRIDGE_WEB_OPS_KEY) return send(404, {});
    if (web.down) return send(500, { error: 'asleep' });
    const body = raw ? JSON.parse(raw) : {};
    const url = req.url.replace('/api/ops', '');
    web.calls.push([req.method, url, body]);
    if (req.method === 'GET') return send(200, { clients: [...web.clients.values()], spareDatabases: 2 });
    if (url === '/clients') {
      web.clients.set(body.code, { code: body.code, name: body.name, active: true, usable: true });
      return send(200, { code: body.code, userName: 'Admin', password: 'temp-pass', expiresAtUtc: new Date().toISOString() });
    }
    if (url.endsWith('/reset-password')) return send(200, { userName: 'Admin', password: 'temp-pass-2' });
    return send(200, { success: true });
  });
}

const listen = async (handler) => {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return s;
};

const LEGACY_LICENCE = '11111111-1111-4111-8111-111111111111';
const LEGACY_WEB = '22222222-2222-4222-8222-222222222222';
const LEGACY_KEY = 'WB-AAAA-BBBB-CCCC-DDDD';

before(async () => {
  if (skip) return;
  const express = require('express');
  const { Client } = require('pg');
  db = new Client({ connectionString: URL_ENV, ssl: false });
  await db.connect();
  await db.query('drop schema if exists clms cascade; drop schema if exists weighbridge cascade; drop schema if exists portal cascade;');

  // The database as it is in production today, with a little data in it.
  await db.query(read('fixtures', 'base-schema.sql'));
  await db.query(read('..', 'db', 'licensing-mobile.sql'));
  await db.query(
    `insert into weighbridge.licenses (id, key, customer_name, expires_at, features) values
       ($1, $2, 'Legacy Stone Co', now() + interval '200 days', '{mobile}'),
       ($3, 'WB-EEEE-FFFF-GGGG-HHHH', 'legacy stone co', now() + interval '100 days', '{}')`,
    [LEGACY_LICENCE, LEGACY_KEY, LEGACY_WEB]);
  await db.query(`update weighbridge.licenses set notes = 'Web account "oldweb"' where id = $1`, [LEGACY_WEB]);
  await db.query(`insert into weighbridge.activations (license_id, machine_id, machine_name) values ($1, 'machine-legacy-1', 'OLD-PC')`, [LEGACY_LICENCE]);
  await db.query(`insert into weighbridge.mobile_accounts (license_id, username, password_hash) values ($1, 'wbm-legacy', 'x')`, [LEGACY_LICENCE]);
  await db.query(`insert into weighbridge.activity_log (actor, action, license_id) values ('admin', 'license-created', $1)`, [LEGACY_LICENCE]);

  webServer = await listen(fakeWeb);
  process.env.WEIGHBRIDGE_WEB_URL = `http://127.0.0.1:${webServer.address().port}`;

  const app = express();
  app.use(express.json());
  app.use('/api/v1/mobile', require('../routes/mobileApp'));
  app.use('/api/v1', require('../routes/licenseApp'));
  app.use('/api/clms', require('../routes/clms'));
  server = await listen(app);
  base = `http://127.0.0.1:${server.address().port}`;
  adminToken = require('../services/adminToken').issue('test-admin');
});

after(async () => {
  if (skip) return;
  await new Promise((r) => server.close(r));
  await new Promise((r) => webServer.close(r));
  await db.end();
  await require('../services/licenseDb').end();
});

// ------------------------------------------------------------------ helpers

async function call(url, body, method = 'POST', auth) {
  const res = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}
const admin = (url, body, method = 'POST') => call(`/api/clms${url}`, body, method, adminToken);
const get = (url) => admin(url, undefined, 'GET');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function appCall(kind, key, machineId, productCode) {
  const r = await call(`/api/v1/${kind}`, { licenseKey: key, machineId, machineName: 'PC', nonce: crypto.randomBytes(8).toString('hex'), ...(productCode ? { productCode } : {}) });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(r.json.payload, 'utf8');
  assert.ok(verifier.verify(PUBLIC_PEM, r.json.signature, 'base64'), 'signature verifies');
  return JSON.parse(r.json.payload);
}

const PAYLOAD_KEYS = ['clientCode', 'customerName', 'expiresAt', 'features', 'graceDays', 'issuedAt', 'licenseId', 'machineId', 'nonce', 'reason', 'valid'];
const productId = async (code) => (await db.query('select product_id from clms.products where product_code = $1', [code])).rows[0].product_id;
const newLicence = async (over = {}) => {
  const r = await admin('/licenses', { product_id: await productId('WBMS'), client_name: 'Test Co', desktop: true, plan: '1y', max_machines: 1, ...over });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.data;
};

// ------------------------------------------------------------------ the copy

test('copy keeps ids and keys, merges clients by name, links old web accounts, and can run twice', { skip }, async () => {
  const { migrate } = require('../scripts/migrate-to-clms');
  const first = await migrate(db, db);
  assert.deepEqual(first, { clients: 1, licenses: 2, activations: 1, mobile: 1, events: 1, attempts: 0 });
  const again = await migrate(db, db);
  assert.deepEqual(again, { clients: 0, licenses: 0, activations: 0, mobile: 0, events: 0, attempts: 0 });

  const rows = (await db.query('select * from clms.product_licenses order by license_key')).rows;
  assert.deepEqual(rows.map((r) => r.license_id), [LEGACY_LICENCE, LEGACY_WEB]);
  assert.deepEqual([rows[0].has_desktop, rows[0].web_code, rows[0].features], [true, null, ['mobile']]);
  assert.deepEqual([rows[1].has_desktop, rows[1].web_code], [false, 'oldweb']);
  // The client of an old web account takes its code, so desktop and web share one.
  assert.equal((await db.query("select c.client_code from clms.clients c join clms.product_licenses l using (client_id) where l.web_code = 'oldweb'")).rows[0].client_code, 'oldweb');
  assert.equal(rows[0].client_id, rows[1].client_id);
});

test('an app installed before the move carries on: same key, same id, same answer shape', { skip }, async () => {
  const c = await appCall('check', LEGACY_KEY.toLowerCase().replace(/-/g, ''), 'machine-legacy-1');
  assert.deepEqual([c.valid, c.licenseId, c.customerName, c.features], [true, LEGACY_LICENCE, 'Legacy Stone Co', ['mobile']]);
  assert.deepEqual(Object.keys(c).sort(), PAYLOAD_KEYS);
  assert.equal((await appCall('activate', LEGACY_KEY, 'machine-second')).reason, 'machine-limit');
  assert.equal((await appCall('check', 'WB-ZZZZ-ZZZZ-ZZZZ-ZZZZ', 'machine-legacy-1')).reason, 'invalid-key');
});

// ------------------------------------------------------------------ licences

test('keys carry the product prefix, and another product\'s key does not open Weighbridge', { skip }, async () => {
  const odts = await newLicence({ product_id: await productId('ODTS'), client_name: 'Dealer Co' });
  assert.match(odts.key, /^ODTS(-[2-9A-HJKMN-Z]{4}){4}$/);
  assert.equal((await appCall('activate', odts.key, 'machine-odts-1')).reason, 'invalid-key');
});

test('admin only, and a licence needs a product, a client and something to cover', { skip }, async () => {
  assert.equal((await call('/api/clms/licenses', undefined, 'GET')).status, 401);
  const product_id = await productId('WBMS');
  assert.equal((await admin('/licenses', { client_name: 'X', desktop: true, plan: '1y' })).status, 400);
  assert.equal((await admin('/licenses', { product_id, desktop: true, plan: '1y' })).status, 400);
  assert.equal((await admin('/licenses', { product_id, client_name: 'X', plan: '1y' })).status, 400);
});

test('a web licence makes the login and keeps the web server in step', { skip }, async () => {
  const licence = await newLicence({ client_name: 'Web Co', client_code: 'webco', desktop: false, web: true, mobile: true });
  assert.equal(licence.web_code, 'webco');
  assert.equal(licence.client_code, 'webco');
  assert.equal(licence.webLogin.password, 'temp-pass');
  assert.equal(licence.warning, null);
  const access = () => web.calls.filter((c) => c[1] === '/clients/webco/access').at(-1)[2];
  assert.equal(access().active, true);
  assert.equal(access().expiresAtUtc, new Date(licence.expires_at).toISOString());

  // The browser version may still enter the key (mobile app page), but no other computer may.
  assert.equal((await appCall('activate', licence.key, 'some-desktop-pc')).reason, 'invalid-key');
  assert.equal((await appCall('activate', licence.key, sha('weighbridge-web-v1:webco'))).valid, true);

  await admin(`/licenses/${licence.id}/revoke`);
  assert.equal(access().active, false);
  await admin(`/licenses/${licence.id}/reinstate`);
  assert.equal(access().active, true);
  const extended = await admin(`/licenses/${licence.id}/extend`, { plan: '6m' });
  assert.equal(access().expiresAtUtc, extended.json.data.expires_at);

  // Web server unreachable: the licence change stands and the admin is told.
  web.down = true;
  const r = await admin(`/licenses/${licence.id}/revoke`);
  assert.equal(r.status, 200);
  assert.match(r.json.data.warning, /not updated/);
  web.down = false;
  assert.equal((await admin(`/licenses/${licence.id}/web/sync`)).json.data.warning, null);
  assert.equal(access().active, false);

  assert.equal((await admin(`/licenses/${licence.id}/web/password`)).json.data.password, 'temp-pass-2');
  // One client, one web login: a second licence of the same client cannot make another. Nor can another client take the code.
  const second = await newLicence({ client_name: 'Web Co' });
  assert.equal((await admin(`/licenses/${second.id}/web`, {})).status, 409);
  assert.equal((await admin('/clients', { client_name: 'Other Co', client_code: 'WEBCO' })).status, 409);
  const webCo = (await get('/clients')).json.data.find((c) => c.client_name === 'Web Co');
  assert.equal(webCo.web_logins, 1);
  assert.equal((await admin(`/clients/${webCo.client_id}`, { client_name: 'Web Co', client_code: 'changed' }, 'PUT')).status, 409);
});

test('a web login that cannot be made leaves the licence and says so', { skip }, async () => {
  web.down = true;
  const licence = await newLicence({ client_name: 'Down Co', web: true });
  web.down = false;
  assert.equal(licence.web_code, null);
  assert.equal(licence.client_code, 'down-co'); // made from the name
  assert.equal(licence.webLogin, null);
  assert.match(licence.warning, /web login was not/);
});

test('an existing web account can be linked to a licence', { skip }, async () => {
  web.clients.set('demo1', { code: 'demo1', name: 'Demo', active: true });
  const list = (await get('/web-accounts')).json.data;
  assert.ok(list.unlinked.some((c) => c.code === 'demo1'));
  const licence = await newLicence({ client_name: 'Demo' });
  assert.equal((await admin(`/licenses/${licence.id}/web`, { code: 'demo1', existing: true })).status, 200);
  assert.ok(!(await get('/web-accounts')).json.data.unlinked.some((c) => c.code === 'demo1'));
});

// ------------------------------------------------------------------ mobile

test('mobile login: create, sign in, switch off', { skip }, async () => {
  const licence = await newLicence({ client_name: 'Phone Co', mobile: true });
  const made = (await admin(`/licenses/${licence.id}/mobile/credentials`)).json.data;
  const login = () => call('/api/v1/mobile/login', { username: made.username, password: made.password, ip: 'ip-1' }, 'POST', SECRET);
  let r = await login();
  assert.deepEqual([r.json.ok, r.json.licenseId, r.json.customerName], [true, licence.id, 'Phone Co']);
  r = await call('/api/v1/mobile/entitlement', { licenseKey: licence.key, machineId: 'machine-phone', ip: 'ip-1' }, 'POST', SECRET);
  assert.deepEqual([r.json.found, r.json.mobile, r.json.machineActive], [true, true, false]);
  await admin(`/licenses/${licence.id}/features`, { mobile: false });
  assert.equal((await login()).json.reason, 'mobile-not-enabled');
});

// ------------------------------------------------------------------ clients, products, logs

test('clients and products can be added; duplicates are refused; admin actions are audited', { skip }, async () => {
  assert.equal((await admin('/clients', { client_name: 'New Client', gst_number: '22aaaaa0000a1z5' })).status, 201);
  assert.equal((await admin('/clients', { client_name: 'new client' })).status, 409);
  assert.equal((await admin('/products', { product_code: 'SCMS', product_name: 'School Management' })).status, 201);
  assert.equal((await admin('/products', { product_code: 'scms', product_name: 'Again' })).status, 409);
  assert.equal((await admin('/products', { product_code: 'S', product_name: 'Too short' })).status, 400);
  // Phone and email checks, on create and on edit.
  assert.equal((await admin('/clients', { client_name: 'Bad Phone', phone: '12345' })).status, 400);
  assert.equal((await admin('/clients', { client_name: 'Bad Phone', phone: '98765 4321x' })).status, 400);
  assert.equal((await admin('/clients', { client_name: 'Bad Email', email: 'nobody.example.com' })).status, 400);
  assert.equal((await admin('/clients', { client_name: 'Good Details', phone: '98765 43210', email: 'a@b.co' })).status, 201);
  const good = (await get('/clients')).json.data.find((c) => c.client_name === 'Good Details');
  assert.equal(good.phone, '9876543210');
  assert.equal((await admin('/clients/' + good.client_id, { client_name: 'Good Details', email: 'oops' }, 'PUT')).status, 400);
  // A new key starts with the product code itself, and typing it loosely still finds it.
  const made = await newLicence({ product_id: await productId('SCMS'), client_name: 'New Client', plan: '6m' });
  assert.match(made.key, /^SCMS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal((await appCall('check', made.key.toLowerCase().replace(/-/g, ' '), 'machine-new', 'SCMS')).reason, 'not-activated');
  const clients = (await get('/clients')).json.data;
  assert.equal(clients.find((c) => c.client_name === 'Legacy Stone Co').licenses, 2);
  assert.equal((await get('/overview')).status, 200);
  assert.ok((await get('/activity')).json.data.length > 0);
  const audit = (await db.query(`select action_code from clms.audit_logs`)).rows.map((r) => r.action_code);
  for (const a of ['LICENSE_CREATED', 'CLIENT_CREATED', 'PRODUCT_CREATED', 'WEB_ACCOUNT_CREATED']) assert.ok(audit.includes(a), a);
  assert.ok(!audit.includes('ACTIVATION_SUCCESS'), 'what the apps do is activity, not audit');
});

// ------------------------------------------------------------------ product code changes

test('a product code can change: old keys and installed apps carry on, new keys use the new code', { skip }, async () => {
  const id = await productId('ODTS');
  const old = await newLicence({ product_id: id, client_name: 'Rename Co' });
  assert.ok(old.key.startsWith('ODTS-'));
  assert.equal((await admin(`/products/${id}`, { product_name: 'Order Dispatch Tracking System', product_code: 'wbms' }, 'PUT')).status, 409);
  assert.equal((await admin(`/products/${id}`, { product_name: 'Order Dispatch Tracking System', product_code: 'X' }, 'PUT')).status, 400);
  assert.equal((await admin(`/products/${id}`, { product_name: 'Order Dispatch Tracking System', product_code: 'dispatch' }, 'PUT')).status, 200);

  const fresh = await newLicence({ product_id: id, client_name: 'Rename Co' });
  assert.ok(fresh.key.startsWith('DISPATCH-'), fresh.key);
  // The key made before the change, and an app that still says ODTS, both still work. So does the new code.
  assert.equal((await appCall('activate', old.key, 'machine-rename-1', 'ODTS')).valid, true);
  assert.equal((await appCall('check', old.key, 'machine-rename-1', 'DISPATCH')).valid, true);
  assert.equal((await appCall('activate', fresh.key, 'machine-rename-2', 'DISPATCH')).valid, true);
  // The old code is taken: no other product may claim it.
  assert.equal((await admin('/products', { product_code: 'ODTS', product_name: 'Impostor' })).status, 409);
  // A Weighbridge key is still refused by another product's code.
  assert.equal((await appCall('check', old.key, 'machine-rename-1', 'WBMS')).reason, 'invalid-key');
});

// ------------------------------------------------------------------ save as Excel / PDF

test('every list can be saved as Excel or PDF, with the screen\'s filters, for admins only', { skip }, async () => {
  const file = async (what, query, token = adminToken) => {
    const res = await fetch(`${base}/api/clms/export/${what}?${query}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: res.status, type: res.headers.get('content-type'), name: res.headers.get('content-disposition'), body: Buffer.from(await res.arrayBuffer()) };
  };
  assert.equal((await file('licenses', 'format=xlsx', null)).status, 401);
  assert.equal((await file('licenses', 'format=docx')).status, 404);
  assert.equal((await file('secrets', 'format=pdf')).status, 404);

  for (const what of ['licenses', 'clients', 'products', 'activity']) {
    const x = await file(what, 'format=xlsx');
    assert.equal(x.status, 200, what);
    assert.match(x.name, new RegExp(`clms-${what}-\\d{4}-\\d{2}-\\d{2}\\.xlsx`));
    assert.equal(x.body.subarray(0, 2).toString(), 'PK'); // an .xlsx is a zip
    const p = await file(what, 'format=pdf');
    assert.equal(p.status, 200, what);
    assert.equal(p.type, 'application/pdf');
    assert.equal(p.body.subarray(0, 4).toString(), '%PDF');
  }

  // The workbook holds what the screen shows: the filter narrows it, and headers lead.
  const ExcelJS = require('exceljs');
  const read = async (query) => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await file('licenses', query)).body);
    return wb.worksheets[0];
  };
  const everything = await read('format=xlsx');
  assert.equal(everything.getRow(1).getCell(1).value, 'Product');
  const total = everything.rowCount - 1;
  assert.ok(total >= 5);
  const revoked = await read('format=xlsx&status=revoked');
  assert.ok(revoked.rowCount - 1 < total);
  const none = await read('format=xlsx&q=no-such-client-anywhere');
  assert.equal(none.rowCount, 1);
  // Text is never run as a formula.
  await admin('/clients', { client_name: '=SUM(A1:A9)' });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load((await file('clients', 'format=xlsx')).body);
  const names = []; wb.worksheets[0].eachRow((r) => names.push(r.getCell(1).value));
  assert.ok(names.includes('=SUM(A1:A9)'));
});
