// Admin API for CLMS: licences, clients, products and activity. Every route needs a signed-in admin.
const crypto = require('crypto');
const express = require('express');
const logger = require('../services/logger');
const authMiddleware = require('../middleware/authMiddleware');
const { query, queryOne } = require('../services/licenseDb');
const X = require('../services/clmsExport');
const L = require('../services/licensing');
const M = require('../services/mobileLicense');
const W = require('../services/webAccounts');

const router = express.Router();
router.use(authMiddleware);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WEB_CODE = /^[a-z0-9][a-z0-9-]{1,31}$/;
const NOT_SET_UP = 'The web version is not connected to this admin panel yet.';
const text = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const intIn = (v, min, max, fallback) => {
  const n = Number.parseInt(String(v == null ? '' : v), 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
};
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });
const clientIp = (req) => (req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.ip);
const fmtDate = (d) => new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
const log = (req, event, licenseId, detail) => L.logActivity(req.adminUser, event, licenseId, detail, clientIp(req));

// Express 4 does not catch rejected promises, so every handler goes through this.
// A refusal from the web server is a message for the admin, not a crash.
const wrap = (fn) => (req, res) => fn(req, res).catch((err) => {
  if (err instanceof W.WebServerError) return fail(res, err.status, err.message);
  logger.error(`[clms] ${req.method} ${req.originalUrl} failed: ${err.message}`);
  return fail(res, 500, 'Something went wrong. Please try again.');
});

// -------------------------------------------------------------------- licences

const SELECT_LICENCES = `
  select l.license_id as id, l.license_key as key, l.license_name, l.notes, l.max_machines, l.grace_days, l.expires_at,
         l.revoked_at, l.created_at, l.has_desktop, l.web_code, l.features,
         c.client_id, c.client_name, c.client_code, p.product_id, p.product_code, p.product_name,
         (p.product_code = 'WBMS' or 'WBMS' = any(p.previous_codes)) as is_weighbridge,
         coalesce(a.active_count, 0)::int as active_count, a.last_seen
    from clms.product_licenses l
    join clms.clients c using (client_id)
    join clms.products p using (product_id)
    left join (
      select license_id, count(*) filter (where deactivated_at is null) as active_count, max(last_seen_at) as last_seen
        from clms.license_activations group by license_id
    ) a on a.license_id = l.license_id`;

const withStatus = (row) => ({ ...row, status: L.licenseStatus(row) });
const licenceRows = async () => (await query(`${SELECT_LICENCES} order by l.created_at desc`)).map(withStatus);
const findLicence = async (id) => {
  if (!UUID.test(id)) return null;
  const row = await queryOne(`${SELECT_LICENCES} where l.license_id = $1`, [id]);
  return row && withStatus(row);
};

/** Handler for one licence: 404s on its own, hands the row to fn. */
const forLicence = (fn) => wrap(async (req, res) => {
  const licence = await findLicence(req.params.id);
  if (!licence) return fail(res, 404, 'License not found.');
  return fn(req, res, licence);
});

// ------------------------------------------------------------- the web version

/** Whole months from now to the end date, for a web server that does not take an exact date yet. */
function monthsLeft(expiresAt) {
  const now = new Date();
  let months = 1;
  while (months < 60 && L.addMonths(now, months) < new Date(expiresAt)) months++;
  return months;
}

/**
 * The licence is the source of truth: tell the web server whether this client may sign in, and until when.
 * Returns null, or a warning for the admin when the web server could not be told (the licence change stands).
 */
async function syncWeb(licence) {
  if (!licence.web_code) return null;
  if (!W.isConfigured()) return NOT_SET_UP;
  const expiresAt = new Date(licence.expires_at);
  const active = !licence.revoked_at && expiresAt.getTime() > Date.now();
  try {
    await W.setAccess(licence.web_code, active, active ? monthsLeft(expiresAt) : null, active ? expiresAt.toISOString() : null);
    return null;
  } catch (err) {
    if (!(err instanceof W.WebServerError)) throw err;
    logger.error(`[clms] web account ${licence.web_code} not updated: ${err.message}`);
    return `Saved, but the web version was not updated: ${err.message} Press "Sync now" on the license to try again.`;
  }
}

/** Makes a browser login for a licence and links the two. Returns what the admin must copy, or throws. */
async function createWebLogin(req, licence) {
  const code = String(licence.client_code || '').toLowerCase();
  if (!W.isConfigured()) throw new W.WebServerError(NOT_SET_UP, 503);
  if (!WEB_CODE.test(code)) throw new W.WebServerError(`The client code "${code}" cannot be used for a web sign-in. ${CODE_RULE}`, 400);
  if (licence.expires_at.getTime() <= Date.now() || licence.revoked_at) throw new W.WebServerError('This license is not in force.', 400);
  if (await queryOne('select 1 from clms.product_licenses where web_code = $1', [code])) {
    throw new W.WebServerError(`This client already has a web login (client code "${code}"), on another license.`, 409);
  }
  const made = await W.create(code, licence.client_name, monthsLeft(licence.expires_at));
  await query('update clms.product_licenses set web_code = $2, updated_at = now() where license_id = $1', [licence.id, made.code]);
  await log(req, 'WEB_ACCOUNT_CREATED', licence.id, `${licence.client_name} (${made.code})`);
  const warning = await syncWeb({ ...licence, web_code: made.code });
  return { code: made.code, userName: made.userName, password: made.password, siteUrl: W.siteUrl(), warning };
}

router.get('/web-accounts', wrap(async (req, res) => {
  if (!W.isConfigured()) return ok(res, { configured: false, unlinked: [], clients: [], spareDatabases: 0 });
  res.set('Cache-Control', 'no-store');
  const r = await W.list();
  const linked = new Set((await query('select web_code from clms.product_licenses where web_code is not null')).map((x) => x.web_code));
  return ok(res, {
    configured: true, siteUrl: W.siteUrl(), spareDatabases: r.spareDatabases,
    clients: r.clients, unlinked: r.clients.filter((c) => !linked.has(c.code)),
  });
}));

/** { code } makes a new login; { code, existing: true } links one made before CLMS. */
router.post('/licenses/:id/web', forLicence(async (req, res, licence) => {
  if (licence.web_code) return fail(res, 409, 'This license already has a web login.');
  res.set('Cache-Control', 'no-store');
  const b = req.body || {};
  if (b.existing !== true) return ok(res, await createWebLogin(req, licence), 201);

  if (!W.isConfigured()) return fail(res, 503, NOT_SET_UP);
  const code = text(b.code, 32).toLowerCase();
  if (!(await W.list()).clients.some((c) => c.code === code)) return fail(res, 404, 'There is no web account with that code.');
  if (await queryOne('select 1 from clms.product_licenses where web_code = $1', [code])) return fail(res, 409, 'That web account already has a license.');
  if (code !== licence.client_code) {
    // The account keeps its code, so the client takes it over, as long as nothing else uses either code.
    if (await queryOne('select 1 from clms.product_licenses where client_id = $1 and web_code is not null', [licence.client_id])) return fail(res, 409, 'This client already has a web login.');
    if (await queryOne('select 1 from clms.clients where lower(client_code) = $1', [code])) return fail(res, 409, `The client code "${code}" belongs to another client.`);
    await query('update clms.clients set client_code = $2, updated_at = now() where client_id = $1', [licence.client_id, code]);
  }
  await query('update clms.product_licenses set web_code = $2, updated_at = now() where license_id = $1', [licence.id, code]);
  await log(req, 'WEB_ACCOUNT_LINKED', licence.id, code);
  return ok(res, { code, warning: await syncWeb({ ...licence, web_code: code }) });
}));

router.post('/licenses/:id/web/sync', forLicence(async (req, res, licence) => {
  if (!licence.web_code) return fail(res, 404, 'This license has no web login.');
  return ok(res, { warning: await syncWeb(licence) });
}));

router.post('/licenses/:id/web/password', forLicence(async (req, res, licence) => {
  if (!licence.web_code) return fail(res, 404, 'This license has no web login.');
  if (!W.isConfigured()) return fail(res, 503, NOT_SET_UP);
  res.set('Cache-Control', 'no-store');
  const r = await W.resetPassword(licence.web_code);
  await log(req, 'WEB_PASSWORD_RESET', licence.id, licence.web_code);
  return ok(res, { code: licence.web_code, userName: r.userName, password: r.password, siteUrl: W.siteUrl() });
}));

// ------------------------------------------------------------- licence routes

router.get('/overview', wrap(async (req, res) => {
  const rows = await licenceRows();
  const count = (fn) => rows.filter(fn).length;
  const counts = {
    total: rows.length,
    inForce: count((r) => r.status === 'active' || r.status === 'expiring'),
    expiring: count((r) => r.status === 'expiring'),
    expired: count((r) => r.status === 'expired'),
    revoked: count((r) => r.status === 'revoked'),
    online: count((r) => r.last_seen && Date.now() - new Date(r.last_seen).getTime() < 24 * 3600 * 1000),
    clients: new Set(rows.map((r) => r.client_id)).size,
  };
  const attention = rows.filter((r) => r.status === 'expiring')
    .sort((a, b) => new Date(a.expires_at) - new Date(b.expires_at)).slice(0, 6);
  ok(res, { counts, attention, activity: await activity(12) });
}));

const activity = (limit) => query(
  `select a.activity_log_id as id, a.occurred_at as at, a.actor, a.event_code as event, a.license_id, a.details as detail,
          a.product_code, c.client_name
     from clms.activity_logs a left join clms.clients c using (client_id)
    where a.event_code <> 'LICENSE_VALIDATION_FAILED'
    order by a.occurred_at desc, a.activity_log_id desc limit $1`, [limit]);

router.get('/activity', wrap(async (req, res) => ok(res, await activity(200))));

router.get('/licenses', wrap(async (req, res) => ok(res, await licenceRows())));

/** One step: the client (existing or new), the key, and the web login when the licence covers the browser version. */
router.post('/licenses', wrap(async (req, res) => {
  const b = req.body || {};
  const product = UUID.test(b.product_id) ? await queryOne(`select * from clms.products where product_id = $1 and product_status = 'active'`, [b.product_id]) : null;
  if (!product) return fail(res, 400, 'Choose a product.');
  const desktop = b.desktop === true, web = b.web === true, mobile = b.mobile === true;
  if (!desktop && !web) return fail(res, 400, 'Tick Desktop, Web or both.');
  const expiry = L.expiryFrom(b, new Date());
  if (expiry.error) return fail(res, 400, expiry.error);
  const newCode = text(b.client_code, 32).toLowerCase();
  if (newCode && !WEB_CODE.test(newCode)) return fail(res, 400, CODE_RULE);

  let client;
  if (b.client_id) {
    client = UUID.test(b.client_id) ? await queryOne('select * from clms.clients where client_id = $1', [b.client_id]) : null;
    if (!client) return fail(res, 400, 'That client no longer exists.');
  } else {
    const name = text(b.client_name, 255);
    if (!name) return fail(res, 400, 'Client name is required.');
    if (newCode && await queryOne('select 1 from clms.clients where lower(client_name) <> lower($1) and lower(client_code) = $2', [name, newCode])) {
      return fail(res, 409, `The client code "${newCode}" belongs to another client.`);
    }
    client = await findOrCreateClient(req, name, newCode);
  }
  if (web && !WEB_CODE.test(client.client_code)) return fail(res, 400, `The client code "${client.client_code}" cannot be used for a web sign-in. ${CODE_RULE} Change it on the Clients tab first.`);

  const row = await queryOne(
    `insert into clms.product_licenses (license_key, client_id, product_id, notes, max_machines, grace_days, expires_at, has_desktop, features)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning license_id`,
    [L.generateKey(product.product_code), client.client_id, product.product_id, text(b.notes, 2000) || null,
      intIn(b.max_machines, 1, 50, 1), intIn(b.grace_days, 1, 60, 7), expiry.date, desktop, mobile ? [M.MOBILE_FEATURE] : []],
  );
  await log(req, 'LICENSE_CREATED', row.license_id, `${client.client_name}, ${product.product_code}, valid until ${fmtDate(expiry.date)}`);

  const licence = await findLicence(row.license_id);
  let webLogin = null, warning = null;
  if (web) {
    // The licence exists from here on, so a failing web server must not look like a failed licence.
    try {
      webLogin = await createWebLogin(req, licence);
    } catch (err) {
      if (!(err instanceof W.WebServerError)) logger.error(`[clms] web login for licence ${licence.id} failed: ${err.message}`);
      warning = `The license was created, but the web login was not: ${err instanceof W.WebServerError ? err.message : 'something went wrong.'}`;
    }
  }
  res.set('Cache-Control', 'no-store');
  return ok(res, { ...(await findLicence(row.license_id)), webLogin, warning }, 201);
}));

router.get('/licenses/:id', forLicence(async (req, res, licence) => {
  const machines = await query(
    `select activation_id as id, machine_name, os, app_version, local_ip, last_ip, activated_at, last_seen_at, deactivated_at
       from clms.license_activations where license_id = $1 order by (deactivated_at is not null), last_seen_at desc`, [licence.id]);
  const events = await query(
    `select occurred_at as at, actor, event_code as event, details as detail
       from clms.activity_logs where license_id = $1 order by occurred_at desc, activity_log_id desc limit 40`, [licence.id]);
  const mobile = await queryOne(
    'select username, created_at, last_login_at, disabled_at from clms.mobile_accounts where license_id = $1', [licence.id]);
  return ok(res, { license: licence, machines, log: events, mobile });
}));

router.put('/licenses/:id', forLicence(async (req, res, licence) => {
  const b = req.body || {};
  const desktop = b.desktop === undefined ? licence.has_desktop : b.desktop === true;
  if (!desktop && !licence.web_code) return fail(res, 400, 'A license without a web login must cover the desktop app.');
  await query(
    `update clms.product_licenses set notes = $2, max_machines = $3, grace_days = $4, has_desktop = $5, updated_at = now()
      where license_id = $1`,
    [licence.id, text(b.notes, 2000) || null, intIn(b.max_machines, 1, 50, 1), intIn(b.grace_days, 1, 60, 7), desktop]);
  await log(req, 'LICENSE_UPDATED', licence.id, null);
  return ok(res, {});
}));

router.post('/licenses/:id/extend', forLicence(async (req, res, licence) => {
  // Presets add time on top of whatever is left (or from today if it already lapsed), so
  // extending an almost-expired license never throws away the days the customer paid for.
  const from = licence.expires_at.getTime() > Date.now() ? licence.expires_at : new Date();
  const expiry = L.expiryFrom(req.body || {}, from);
  if (expiry.error) return fail(res, 400, expiry.error);
  await query('update clms.product_licenses set expires_at = $2, updated_at = now() where license_id = $1', [licence.id, expiry.date]);
  await log(req, 'LICENSE_EXTENDED', licence.id, `Now valid until ${fmtDate(expiry.date)}`);
  return ok(res, { expires_at: expiry.date, warning: await syncWeb({ ...licence, expires_at: expiry.date }) });
}));

const setRevoked = (revoked) => forLicence(async (req, res, licence) => {
  await query(`update clms.product_licenses set revoked_at = ${revoked ? 'coalesce(revoked_at, now())' : 'null'}, updated_at = now() where license_id = $1`, [licence.id]);
  await log(req, revoked ? 'LICENSE_REVOKED' : 'LICENSE_REINSTATED', licence.id, null);
  return ok(res, { warning: await syncWeb({ ...licence, revoked_at: revoked ? new Date() : null }) });
});
router.post('/licenses/:id/revoke', setRevoked(true));
router.post('/licenses/:id/reinstate', setRevoked(false));

router.post('/licenses/:id/machines/:aid/deactivate', forLicence(async (req, res, licence) => {
  if (!UUID.test(req.params.aid)) return fail(res, 404, 'Computer not found.');
  const row = await queryOne(
    `update clms.license_activations set deactivated_at = now()
      where activation_id = $1 and license_id = $2 and deactivated_at is null returning machine_name`,
    [req.params.aid, licence.id]);
  if (row) await log(req, 'DEACTIVATION_SUCCESS', licence.id, row.machine_name || 'unknown computer');
  return ok(res, {});
}));

// ---- Mobile app (premium): the feature switch and the licence's one phone login -----------------------------
// The mobile cloud checks both on every request (see routes/mobileApp.js), so a change here reaches the phone within minutes.

router.post('/licenses/:id/features', forLicence(async (req, res, licence) => {
  const on = (req.body || {}).mobile === true;
  const others = (licence.features || []).filter((f) => f !== M.MOBILE_FEATURE);
  const features = on ? [...others, M.MOBILE_FEATURE] : others;
  await query('update clms.product_licenses set features = $2, updated_at = now() where license_id = $1', [licence.id, features]);
  await log(req, 'FEATURES_UPDATED', licence.id, `Mobile app ${on ? 'turned on' : 'turned off'}`);
  return ok(res, { features });
}));

// Creates the licence's one mobile login or, if it exists, gives it a new password. The password is returned ONCE;
// only its bcrypt hash is kept.
router.post('/licenses/:id/mobile/credentials', forLicence(async (req, res, licence) => {
  if (!(licence.features || []).includes(M.MOBILE_FEATURE)) return fail(res, 400, 'Turn the Mobile app feature on for this license first.');

  const password = M.generatePassword();
  const hash = await M.hashPassword(password);
  res.set('Cache-Control', 'no-store');
  const reset = async (username) => {
    await query('update clms.mobile_accounts set password_hash = $2 where license_id = $1', [licence.id, hash]);
    await log(req, 'MOBILE_PASSWORD_RESET', licence.id, username);
    return ok(res, { username, password, created: false });
  };

  const existing = await queryOne('select username from clms.mobile_accounts where license_id = $1', [licence.id]);
  if (existing) return reset(existing.username);

  // A random 6-character suffix collides rarely; retry a few times rather than fail on the unique index.
  for (let attempt = 0; attempt < 5; attempt++) {
    const username = M.generateUsername();
    try {
      await query('insert into clms.mobile_accounts (license_id, username, password_hash) values ($1, $2, $3)', [licence.id, username, hash]);
      await log(req, 'MOBILE_ACCOUNT_CREATED', licence.id, username);
      return ok(res, { username, password, created: true }, 201);
    } catch (err) {
      if (err.code !== '23505') throw err;
      // Someone created this licence's login at the same moment: treat it as existing and reset instead.
      const raced = await queryOne('select username from clms.mobile_accounts where license_id = $1', [licence.id]);
      if (raced) return reset(raced.username);
    }
  }
  return fail(res, 500, 'Could not create a unique username. Try again.');
}));

router.post('/licenses/:id/mobile/disabled', forLicence(async (req, res, licence) => {
  const disabled = (req.body || {}).disabled === true;
  const row = await queryOne(
    `update clms.mobile_accounts set disabled_at = case when $2 then coalesce(disabled_at, now()) else null end
      where license_id = $1 returning username`, [licence.id, disabled]);
  if (!row) return fail(res, 404, 'This license has no mobile login.');
  await log(req, disabled ? 'MOBILE_ACCOUNT_DISABLED' : 'MOBILE_ACCOUNT_ENABLED', licence.id, row.username);
  return ok(res, {});
}));

router.delete('/licenses/:id/mobile', forLicence(async (req, res, licence) => {
  const row = await queryOne('delete from clms.mobile_accounts where license_id = $1 returning username', [licence.id]);
  if (row) await log(req, 'MOBILE_ACCOUNT_REMOVED', licence.id, row.username);
  return ok(res, {});
}));

// --------------------------------------------------------------------- clients

const CODE_RULE = 'Use 2 to 32 lowercase letters, numbers or dashes.';

const clientFields = (b) => ({
  code: text(b.client_code, 32).toLowerCase(),
  name: text(b.client_name, 255), phone: text(b.phone, 30).replace(/[\s-]/g, '') || null, email: text(b.email, 255) || null,
  gst: text(b.gst_number, 15).toUpperCase() || null, address: text(b.address, 500) || null,
  status: b.client_status === 'inactive' ? 'inactive' : 'active',
});

/** A mobile number is exactly 10 digits, and an email needs an @ with something on each side. Both are optional. */
function clientProblem(f) {
  if (f.phone && !/^\d{10}$/.test(f.phone)) return 'The mobile number must be exactly 10 digits.';
  if (f.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email)) return 'Enter a valid email address, with an @ sign, such as name@example.com.';
  return null;
}

/** Typing an existing client's name again must not make a second client. */
async function findOrCreateClient(req, name, code) {
  const same = await queryOne('select * from clms.clients where lower(client_name) = lower($1) order by created_at limit 1', [name]);
  return same || createClient(req, clientFields({ client_name: name, client_code: code }));
}

/** The client code the admin did not type: the name in lowercase with dashes, and a number if that is taken. */
async function freeCode(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28).replace(/-+$/, '') || 'client';
  for (let n = 1; n < 100; n++) {
    const code = n === 1 ? slug : `${slug}-${n}`;
    if (!(await queryOne('select 1 from clms.clients where lower(client_code) = $1', [code]))) return code;
  }
  return `${slug}-${crypto.randomBytes(2).toString('hex')}`;
}

async function createClient(req, f) {
  const row = await queryOne(
    `insert into clms.clients (client_code, client_name, address, phone, email, gst_number, client_status)
     values ($1, $2, $3, $4, $5, $6, $7) returning *`,
    [f.code || await freeCode(f.name), f.name, f.address, f.phone, f.email, f.gst, f.status]);
  await log(req, 'CLIENT_CREATED', null, f.name);
  return row;
}

const clientRows = () => query(
  `select c.*, count(l.license_id)::int as licenses, count(l.web_code)::int as web_logins,
          count(l.license_id) filter (where l.revoked_at is null and l.expires_at > now())::int as in_force
     from clms.clients c left join clms.product_licenses l using (client_id)
    group by c.client_id order by lower(c.client_name)`);

router.get('/clients', wrap(async (req, res) => ok(res, await clientRows())));

router.post('/clients', wrap(async (req, res) => {
  const f = clientFields(req.body || {});
  if (!f.name) return fail(res, 400, 'Client name is required.');
  if (clientProblem(f)) return fail(res, 400, clientProblem(f));
  if (f.code && !WEB_CODE.test(f.code)) return fail(res, 400, CODE_RULE);
  if (await queryOne('select 1 from clms.clients where lower(client_name) = lower($1)', [f.name])) return fail(res, 409, 'A client with that name already exists.');
  if (f.code && await queryOne('select 1 from clms.clients where lower(client_code) = $1', [f.code])) return fail(res, 409, 'Another client already uses that client code.');
  return ok(res, await createClient(req, f), 201);
}));

router.put('/clients/:id', wrap(async (req, res) => {
  if (!UUID.test(req.params.id)) return fail(res, 404, 'Client not found.');
  const f = clientFields(req.body || {});
  if (!f.name) return fail(res, 400, 'Client name is required.');
  if (clientProblem(f)) return fail(res, 400, clientProblem(f));
  const current = await queryOne('select client_code from clms.clients where client_id = $1', [req.params.id]);
  if (!current) return fail(res, 404, 'Client not found.');
  const code = f.code || current.client_code;
  if (code !== current.client_code) {
    // Web logins are made under this code, so it is fixed once one exists.
    if (!WEB_CODE.test(code)) return fail(res, 400, CODE_RULE);
    if (await queryOne('select 1 from clms.product_licenses where client_id = $1 and web_code is not null', [req.params.id])) {
      return fail(res, 409, 'The client code is used by this client\'s web login, so it cannot be changed.');
    }
    if (await queryOne('select 1 from clms.clients where lower(client_code) = $1 and client_id <> $2', [code, req.params.id])) return fail(res, 409, 'Another client already uses that client code.');
  }
  const row = await queryOne(
    `update clms.clients set client_name = $2, address = $3, phone = $4, email = $5, gst_number = $6, client_status = $7, client_code = $8, updated_at = now()
      where client_id = $1 returning client_id`,
    [req.params.id, f.name, f.address, f.phone, f.email, f.gst, f.status, code]);
  if (!row) return fail(res, 404, 'Client not found.');
  await log(req, 'CLIENT_UPDATED', null, f.name);
  return ok(res, {});
}));

// -------------------------------------------------------------------- products

const productRows = () => query(
  `select p.*, (p.product_code = 'WBMS' or 'WBMS' = any(p.previous_codes)) as is_weighbridge, count(l.license_id)::int as licenses
     from clms.products p left join clms.product_licenses l using (product_id)
    group by p.product_id order by p.created_at, p.product_code`);

router.get('/products', wrap(async (req, res) => ok(res, await productRows())));

router.post('/products', wrap(async (req, res) => {
  const b = req.body || {};
  const code = text(b.product_code, 50).toUpperCase();
  const name = text(b.product_name, 255);
  if (!name) return fail(res, 400, 'Product name is required.');
  if (!/^[A-Z][A-Z0-9]{1,19}$/.test(code)) return fail(res, 400, 'The product code needs 2 to 20 letters or numbers, such as SCMS.');
  if (await queryOne('select 1 from clms.products where lower(product_code) = lower($1) or $1 = any(previous_codes)', [code])) {
    return fail(res, 409, 'A product already uses that product code.');
  }
  const row = await queryOne(
    'insert into clms.products (product_code, product_name, product_desc) values ($1, $2, $3) returning *',
    [code, name, text(b.product_desc, 500) || null]);
  await log(req, 'PRODUCT_CREATED', null, `${name} (${code})`);
  return ok(res, row, 201);
}));

/**
 * The product code can change. Keys already issued keep working, and so do installed apps that still ask with the old
 * code (the old ones are kept in previous_codes). Only keys made from now on start with the new code.
 */
router.put('/products/:id', wrap(async (req, res) => {
  if (!UUID.test(req.params.id)) return fail(res, 404, 'Product not found.');
  const b = req.body || {};
  const name = text(b.product_name, 255);
  if (!name) return fail(res, 400, 'Product name is required.');
  const current = await queryOne('select product_code, previous_codes from clms.products where product_id = $1', [req.params.id]);
  if (!current) return fail(res, 404, 'Product not found.');
  const code = b.product_code === undefined ? current.product_code : text(b.product_code, 50).toUpperCase();
  let previous = current.previous_codes;
  if (code !== current.product_code) {
    if (!/^[A-Z][A-Z0-9]{1,19}$/.test(code)) return fail(res, 400, 'The product code needs 2 to 20 letters or numbers, such as SCMS.');
    if (await queryOne('select 1 from clms.products where product_id <> $1 and (lower(product_code) = lower($2) or $2 = any(previous_codes))', [req.params.id, code])) {
      return fail(res, 409, 'A product already uses that product code.');
    }
    previous = [...previous.filter((c) => c !== code), current.product_code];
  }
  const row = await queryOne(
    `update clms.products set product_name = $2, product_desc = $3, product_status = $4, product_code = $5, previous_codes = $6, updated_at = now()
      where product_id = $1 returning product_id`,
    [req.params.id, name, text(b.product_desc, 500) || null, b.product_status === 'inactive' ? 'inactive' : 'active', code, previous]);
  if (!row) return fail(res, 404, 'Product not found.');
  await log(req, 'PRODUCT_UPDATED', null, code === current.product_code ? name : `${name} (code ${current.product_code} to ${code})`);
  return ok(res, {});
}));

// ---------------------------------------------------------------------- save as Excel or PDF

const covers = (l) => [l.has_desktop && 'Desktop', l.web_code && 'Web', (l.features || []).includes('mobile') && 'Mobile'].filter(Boolean).join(', ');
const STATUS_TEXT = { active: 'Active', expiring: 'Expiring soon', expired: 'Expired', revoked: 'Revoked' };
const EVENT_TEXT = {
  DEACTIVATION_SUCCESS: 'Computer removed', ACTIVATION_SUCCESS: 'Computer activated', DEVICE_LIMIT_REACHED: 'Activation refused (computer limit)',
  LICENSE_EXTENDED: 'Expiry changed', LICENSE_UPDATED: 'Details edited', FEATURES_UPDATED: 'Features changed',
};
const eventText = (code) => EVENT_TEXT[code] || (String(code || '').replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase()));

/** Each list the screens show, described once for both file types. `load` gets the same filters the screen has. */
const EXPORTS = {
  licenses: {
    title: 'Licenses', file: 'licenses',
    columns: [
      { header: 'Product', width: 10, value: (r) => r.product_code },
      { header: 'Client', width: 24, value: (r) => r.client_name },
      { header: 'Client code', width: 16, value: (r) => r.client_code },
      { header: 'License key', width: 28, value: (r) => r.key },
      { header: 'Covers', width: 18, value: covers },
      { header: 'Computers', width: 11, value: (r) => `${r.active_count} of ${r.max_machines}` },
      { header: 'Created', width: 13, type: 'date', value: (r) => r.created_at },
      { header: 'Expires', width: 13, type: 'date', value: (r) => r.expires_at },
      { header: 'Status', width: 13, value: (r) => STATUS_TEXT[r.status] || r.status },
    ],
    async load(q) {
      const needle = text(q.q, 100).toLowerCase();
      const status = text(q.status, 20), product = text(q.product, 50);
      const rows = (await licenceRows()).filter((r) => (!status || r.status === status) && (!product || r.product_code === product)
        && (!needle || r.client_name.toLowerCase().includes(needle) || r.key.toLowerCase().includes(needle) || (r.web_code || '').includes(needle)));
      const bits = [status && `status: ${STATUS_TEXT[status] || status}`, product && `product: ${product}`, needle && `search: "${needle}"`].filter(Boolean);
      return { rows, note: bits.join(', ') };
    },
  },
  clients: {
    title: 'Clients', file: 'clients',
    columns: [
      { header: 'Client', width: 26, value: (r) => r.client_name },
      { header: 'Client code', width: 17, value: (r) => r.client_code },
      { header: 'Mobile', width: 13, value: (r) => r.phone },
      { header: 'Email', width: 26, value: (r) => r.email },
      { header: 'GST number', width: 17, value: (r) => r.gst_number },
      { header: 'Address', width: 32, value: (r) => r.address },
      { header: 'Status', width: 10, value: (r) => (r.client_status === 'inactive' ? 'Inactive' : 'Active') },
      { header: 'Licenses', width: 9, type: 'number', value: (r) => r.licenses },
      { header: 'In force', width: 9, type: 'number', value: (r) => r.in_force },
    ],
    load: async () => ({ rows: await clientRows() }),
  },
  products: {
    title: 'Products', file: 'products',
    columns: [
      { header: 'Product', width: 28, value: (r) => r.product_name },
      { header: 'Product code', width: 14, value: (r) => r.product_code },
      { header: 'Description', width: 46, value: (r) => r.product_desc },
      { header: 'Status', width: 10, value: (r) => (r.product_status === 'active' ? 'Active' : 'Inactive') },
      { header: 'Licenses', width: 9, type: 'number', value: (r) => r.licenses },
    ],
    load: async () => ({ rows: await productRows() }),
  },
  activity: {
    title: 'Activity', file: 'activity',
    columns: [
      { header: 'When', width: 19, type: 'datetime', value: (r) => r.at },
      { header: 'Event', width: 24, value: (r) => eventText(r.event) },
      { header: 'Client', width: 22, value: (r) => r.client_name },
      { header: 'Product', width: 9, value: (r) => r.product_code },
      { header: 'Details', width: 44, value: (r) => r.detail },
      { header: 'By', width: 14, value: (r) => r.actor },
    ],
    load: async () => ({ rows: await activity(1000), note: 'latest 1000 events' }),
  },
};

router.get('/export/:what', wrap(async (req, res) => {
  const spec = EXPORTS[req.params.what];
  const format = req.query.format === 'pdf' ? 'pdf' : req.query.format === 'xlsx' ? 'xlsx' : null;
  if (!spec || !format) return fail(res, 404, 'There is nothing to save for that.');
  const { rows, note } = await spec.load(req.query);
  const body = format === 'pdf' ? await X.toPdf(spec, rows, { note }) : await X.toXlsx(spec, rows);
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  res.set({
    'Content-Type': format === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="clms-${spec.file}-${day}.${format}"`,
    'Cache-Control': 'no-store',
  });
  return res.end(body);
}));

module.exports = router;
