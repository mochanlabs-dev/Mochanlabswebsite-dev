// Creates the CLMS schema in the new database and copies the old licence data into it.
//
//   OLD_DATABASE_URL=...mochanlabs-license  CLMS_DATABASE_URL=...mochanlabs_clms_db  node server/scripts/migrate-to-clms.js [--dry-run]
//
// The old database is only read. Keys and ids are kept, so installed apps keep working. Safe to run again: rows
// already copied are left alone (so changes made in CLMS since are never overwritten).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');

const schema = fs.readFileSync(path.join(__dirname, '..', 'db', 'clms.sql'), 'utf8');

const EVENTS = {
  'license-created': 'LICENSE_CREATED', 'license-extended': 'LICENSE_EXTENDED', 'license-revoked': 'LICENSE_REVOKED',
  'license-reinstated': 'LICENSE_REINSTATED', 'license-updated': 'LICENSE_UPDATED',
  'machine-deactivated': 'DEACTIVATION_SUCCESS', activated: 'ACTIVATION_SUCCESS', reactivated: 'ACTIVATION_SUCCESS',
  'machine-limit': 'DEVICE_LIMIT_REACHED', 'invalid-key': 'LICENSE_VALIDATION_FAILED',
};
const eventCode = (action) => EVENTS[action] || String(action).toUpperCase().replace(/[^A-Z0-9]+/g, '_');

/** One client code for desktop and web: where a client's licence has a web account, the client takes that account's code. */
const SHARE_WEB_CODE = `
  update clms.clients c set client_code = l.web_code, updated_at = now()
    from clms.product_licenses l
   where l.client_id = c.client_id and l.web_code is not null and c.client_code <> l.web_code
     and not exists (select 1 from clms.clients x where lower(x.client_code) = l.web_code)`;

const clientCode = (name) => {
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'client';
  return `${slug}-${crypto.randomBytes(2).toString('hex')}`;
};

const connect = async (url) => {
  const c = new Client({ connectionString: url, ssl: process.env.DATABASE_SSL === 'disable' ? false : { rejectUnauthorized: false } });
  await c.connect();
  return c;
};
const describe = (url) => { try { const u = new URL(url); return `${u.hostname}${u.pathname}`; } catch { return 'unknown'; } };

async function migrate(from, to) {
  await to.query('begin');
  try {
    await to.query(schema);
    const counts = { clients: 0, licenses: 0, activations: 0, mobile: 0, events: 0, attempts: 0 };
    const hasColumn = async (table, column) => (await from.query(
      `select 1 from information_schema.columns where table_schema = 'weighbridge' and table_name = $1 and column_name = $2`, [table, column])).rows.length > 0;
    const hasTable = async (name) => (await from.query('select to_regclass($1) as t', [name])).rows[0].t !== null;

    const product = (await to.query(`select product_id from clms.products where product_code = 'WBMS'`)).rows[0].product_id;

    // One client per distinct customer name.
    const clients = new Map();
    for (const r of (await to.query('select client_id, client_name from clms.clients')).rows) clients.set(r.client_name.trim().toLowerCase(), r.client_id);

    const features = await hasColumn('licenses', 'features');
    for (const l of (await from.query('select * from weighbridge.licenses order by created_at')).rows) {
      if ((await to.query('select 1 from clms.product_licenses where license_id = $1', [l.id])).rows.length) continue;
      const nameKey = l.customer_name.trim().toLowerCase();
      // Licences made by the old "new web account" button carry the client code in their note.
      const web = /^Web account "([a-z0-9-]{2,32})"/.exec(l.notes || '');
      let clientId = clients.get(nameKey);
      if (!clientId) {
        // A client that already has a web account keeps that code, so desktop and web share one.
        const taken = web && (await to.query('select 1 from clms.clients where lower(client_code) = $1', [web[1]])).rows.length;
        clientId = (await to.query(
          'insert into clms.clients (client_code, client_name, created_at) values ($1, $2, $3) returning client_id',
          [web && !taken ? web[1] : clientCode(l.customer_name), l.customer_name.trim(), l.created_at])).rows[0].client_id;
        clients.set(nameKey, clientId);
        counts.clients++;
      }
      await to.query(
        `insert into clms.product_licenses (license_id, license_key, client_id, product_id, notes, max_machines, grace_days,
                                            expires_at, revoked_at, has_desktop, web_code, features, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [l.id, l.key, clientId, product, l.notes, l.max_machines, l.grace_days, l.expires_at, l.revoked_at,
          !web, web ? web[1] : null, (features && l.features) || [], l.created_at]);
      counts.licenses++;
    }

    // A client whose web account was made under a different licence than its first one still ends up with the web code.
    await to.query(SHARE_WEB_CODE);

    for (const a of (await from.query('select * from weighbridge.activations')).rows) {
      const r = await to.query(
        `insert into clms.license_activations (activation_id, license_id, machine_id, machine_name, os, app_version, local_ip,
                                               last_ip, activated_at, last_seen_at, deactivated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) on conflict do nothing`,
        [a.id, a.license_id, a.machine_id, a.machine_name, a.os, a.app_version, a.local_ip, a.last_ip, a.activated_at, a.last_seen_at, a.deactivated_at]);
      counts.activations += r.rowCount;
    }

    if (await hasTable('weighbridge.mobile_accounts')) {
      for (const m of (await from.query('select * from weighbridge.mobile_accounts')).rows) {
        const r = await to.query(
          `insert into clms.mobile_accounts (license_id, username, password_hash, created_at, last_login_at, disabled_at)
           values ($1, $2, $3, $4, $5, $6) on conflict do nothing`,
          [m.license_id, m.username, m.password_hash, m.created_at, m.last_login_at, m.disabled_at]);
        counts.mobile += r.rowCount;
      }
    }

    // Logs have no natural id to match on, so they are copied once, into an empty log.
    if ((await to.query('select count(*)::int as n from clms.activity_logs')).rows[0].n === 0) {
      for (const e of (await from.query('select * from weighbridge.activity_log order by id')).rows) {
        await to.query(
          `insert into clms.activity_logs (occurred_at, event_code, client_id, license_id, product_code, actor, details, ip_address)
           values ($1, $2, (select client_id from clms.product_licenses where license_id = $3), $3, 'WBMS', $4, $5, $6)`,
          [e.at, eventCode(e.action), e.license_id, e.actor, e.detail, e.ip]);
        counts.events++;
      }
    }
    if ((await to.query('select count(*)::int as n from clms.login_attempts')).rows[0].n === 0 && await hasTable('portal.login_attempts')) {
      for (const a of (await from.query('select * from portal.login_attempts order by id')).rows) {
        await to.query('insert into clms.login_attempts (at, username, ip, success) values ($1, $2, $3, $4)', [a.at, a.username, a.ip, a.success]);
        counts.attempts++;
      }
    }

    await to.query('commit');
    return counts;
  } catch (err) {
    await to.query('rollback').catch(() => {});
    throw err;
  }
}

module.exports = { migrate, eventCode };

if (require.main === module) {
  const { OLD_DATABASE_URL: oldUrl, CLMS_DATABASE_URL: newUrl } = process.env;
  if (!oldUrl || !newUrl) { console.error('Set OLD_DATABASE_URL and CLMS_DATABASE_URL.'); process.exit(1); }
  if (describe(oldUrl) === describe(newUrl)) { console.error('The two addresses point at the same database.'); process.exit(1); }
  console.log(`From ${describe(oldUrl)}\nTo   ${describe(newUrl)}`);
  if (process.argv.includes('--dry-run')) { console.log('--dry-run: nothing run.'); process.exit(0); }
  (async () => {
    const from = await connect(oldUrl);
    const to = await connect(newUrl);
    try {
      console.log('Copied:', JSON.stringify(await migrate(from, to)));
    } catch (err) {
      console.error('Failed, nothing was changed:', err.message);
      process.exitCode = 1;
    } finally {
      await from.end(); await to.end();
    }
  })();
}
