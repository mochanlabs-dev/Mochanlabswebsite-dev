// Licensing for Mochan Labs applications (ported from the standalone license
// portal, same database, same signed-answer protocol, so installed apps keep
// working unchanged).
const crypto = require('crypto');
const { query, queryOne, withTransaction } = require('./licenseDb');

// ---------------------------------------------------------------- keys + dates

// No 0/O/1/I/L: keys get read aloud and typed by hand.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/** CODE-XXXX-XXXX-XXXX-XXXX: the product code (WBMS, ODTS ...), then 16 characters from a 31-symbol alphabet. */
function generateKey(prefix = 'WBMS') {
  const groups = Array.from({ length: 4 }, () =>
    Array.from({ length: 4 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join(''));
  return `${prefix}-${groups.join('-')}`;
}

/**
 * Accepts a key typed with stray spaces, lowercase or missing dashes. The last 16 characters are the random part and
 * whatever comes before is the product code (or the old two letters). With nothing before, it is an early Weighbridge key.
 */
function normalizeKey(raw) {
  const compact = String(raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const cut = compact.length > 16 ? compact.length - 16 : 0;
  const [prefix, body] = cut ? [compact.slice(0, cut), compact.slice(cut)] : ['WB', compact];
  if (body.length !== 16 || cut > 20) return String(raw).trim().toUpperCase();
  return `${prefix}-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}-${body.slice(12, 16)}`;
}

/** The one "computer" a hosted web client appears as (the web server derives the same id from its client code). */
const webMachineId = (code) => crypto.createHash('sha256').update(`weighbridge-web-v1:${String(code).toLowerCase()}`).digest('hex');

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRING_SOON_DAYS = 30;

function licenseStatus(l, now = new Date()) {
  if (l.revoked_at) return 'revoked';
  if (new Date(l.expires_at).getTime() <= now.getTime()) return 'expired';
  if (new Date(l.expires_at).getTime() - now.getTime() <= EXPIRING_SOON_DAYS * DAY_MS) return 'expiring';
  return 'active';
}

function addMonths(from, months) {
  const d = new Date(from.getTime());
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + months);
  // Jan 31 + 1 month must land on Feb 28/29, not spill into March.
  if (d.getUTCDate() !== day) d.setUTCDate(0);
  return d;
}

/** A date typed as yyyy-mm-dd means "valid through the end of that day" in India time. */
function endOfDayIst(isoDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(isoDate))) return null;
  const d = new Date(`${isoDate}T23:59:59+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Turns plan fields into an expiry date, counting months from `from`. */
function expiryFrom(body, from) {
  const plan = String(body.plan || '');
  if (plan === '6m') return { date: addMonths(from, 6) };
  if (plan === '1y') return { date: addMonths(from, 12) };
  if (plan === 'custom') {
    const date = endOfDayIst(body.custom_date);
    if (!date) return { error: 'Pick a valid custom date.' };
    if (date.getTime() <= Date.now()) return { error: 'The expiry date must be in the future.' };
    return { date };
  }
  return { error: 'Choose how long the license is valid for.' };
}

// -------------------------------------------------------------------- activity

/**
 * Appends to the activity log; what an admin did also goes to the audit log. The client and product are read from
 * the licence. Never throws into the caller.
 */
async function logActivity(actor, event, licenseId, detail, ip) {
  try {
    await query(
      `with l as (
         select l.client_id, p.product_code from clms.product_licenses l join clms.products p using (product_id)
          where l.license_id = $3::uuid
       ), activity as (
         insert into clms.activity_logs (actor, event_code, license_id, details, ip_address, client_id, product_code)
         values ($1, $2, $3::uuid, $4, $5, (select client_id from l), coalesce((select product_code from l), 'CLMS'))
       )
       insert into clms.audit_logs (product_code, actor_type, action_code, entity_type, entity_id, details, ip_address)
       select coalesce((select product_code from l), 'CLMS'), 'user', $2, 'product_license', $3::uuid, $1 || coalesce(': ' || $4, ''), $5
        where $1 not in ('app', 'mobile', 'system')`,
      [actor, event, licenseId, detail || null, ip || null],
    );
  } catch (err) {
    console.error('[activity] failed to write log entry:', err.message);
  }
}

// ----------------------------------------------------- app <-> portal protocol

/**
 * RSA-SHA256 (PKCS#1 v1.5) over the exact JSON text, base64. The app verifies it
 * against the public key it ships with, over the SAME string.
 */
function signPayload(payloadJson) {
  const pem = (process.env.LICENSE_SIGNING_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  if (!pem.includes('PRIVATE KEY')) throw new Error('LICENSE_SIGNING_PRIVATE_KEY is not configured.');
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(payloadJson, 'utf8');
  return signer.sign(pem, 'base64');
}

function sign(payload) {
  const json = JSON.stringify(payload);
  return { payload: json, signature: signPayload(json) };
}

const str = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max;
const optStr = (v, max) => v == null || (typeof v === 'string' && v.length <= max);

/** Returns the cleaned request body, or null when it is not a valid app request. */
function parseAppRequest(b) {
  if (!b || typeof b !== 'object') return null;
  if (!str(b.licenseKey, 1, 64) || !str(b.machineId, 8, 200) || !str(b.nonce, 8, 100)) return null;
  if (!optStr(b.machineName, 200) || !optStr(b.os, 200) || !optStr(b.appVersion, 50) || !optStr(b.localIp, 100)) return null;
  if (!optStr(b.productCode, 50)) return null;
  return {
    licenseKey: b.licenseKey, machineId: b.machineId, nonce: b.nonce,
    machineName: b.machineName ?? null, os: b.os ?? null, appVersion: b.appVersion ?? null, localIp: b.localIp ?? null,
    productCode: b.productCode || 'WBMS', // Weighbridge installs in the field do not send one
  };
}

const INVALID_KEY_LIMIT = 20; // per address per 10 minutes: stops key guessing

async function tooManyInvalidKeys(ip) {
  const row = await queryOne(
    `select count(*)::int as n from clms.activity_logs
     where event_code = 'LICENSE_VALIDATION_FAILED' and ip_address = $1 and occurred_at > now() - interval '10 minutes'`,
    [ip],
  );
  return (row ? row.n : 0) >= INVALID_KEY_LIMIT;
}

async function processRequest(kind, body, ip) {
  const key = normalizeKey(body.licenseKey);
  const base = { machineId: body.machineId, nonce: body.nonce, issuedAt: new Date().toISOString() };

  const license = await queryOne(
    `select l.license_id as id, c.client_name as customer_name, c.client_code, l.expires_at, l.revoked_at, l.grace_days, l.max_machines,
            l.features, l.has_desktop, l.web_code
       from clms.product_licenses l join clms.clients c using (client_id) join clms.products p using (product_id)
      where l.license_key = $1 and (p.product_code = $2 or $2 = any(p.previous_codes))`,
    [key, String(body.productCode).toUpperCase()],
  );
  // A licence covers installed computers, the web client it is linked to, or both.
  const covered = license && (license.has_desktop || (license.web_code && body.machineId === webMachineId(license.web_code)));
  if (!license || !covered) {
    await logActivity('app', 'LICENSE_VALIDATION_FAILED', null, `${license ? 'Licence is not for this kind of computer' : 'Unknown key'}, starting ${key.slice(0, 7)}`, ip);
    return { ...base, valid: false, reason: 'invalid-key', licenseId: null, customerName: null, clientCode: null, expiresAt: null, graceDays: 0, features: [] };
  }

  const answer = (valid, reason) => ({
    ...base, valid, reason,
    licenseId: license.id,
    customerName: license.customer_name,
    clientCode: license.client_code,
    expiresAt: license.expires_at.toISOString(),
    graceDays: license.grace_days,
    // Premium switches (e.g. "mobile"): the app only uses them to show or hide menus.
    features: license.features || [],
  });

  const blocked = license.revoked_at ? 'revoked' : license.expires_at.getTime() <= Date.now() ? 'expired' : null;

  if (kind === 'activate') {
    if (blocked) return answer(false, blocked);
    return activate(license, body, ip, answer);
  }

  // check: refresh what we know about this machine; never creates an activation by itself.
  const updated = await query(
    `update clms.license_activations set
        machine_name = coalesce($3, machine_name), os = coalesce($4, os),
        app_version  = coalesce($5, app_version),  local_ip = coalesce($6, local_ip),
        last_ip = $7, last_seen_at = now()
      where license_id = $1 and machine_id = $2 and deactivated_at is null
      returning activation_id`,
    [license.id, body.machineId, body.machineName, body.os, body.appVersion, body.localIp, ip],
  );
  if (updated.length === 0) return answer(false, 'not-activated');
  if (blocked) return answer(false, blocked);
  return answer(true, null);
}

async function activate(license, body, ip, answer) {
  const { result, event } = await withTransaction(async (client) => {
    // Serialise concurrent activations of the same license so two machines can't
    // both slip in under the limit at once.
    await client.query('select license_id from clms.product_licenses where license_id = $1 for update', [license.id]);

    const existing = await client.query(
      'select deactivated_at from clms.license_activations where license_id = $1 and machine_id = $2',
      [license.id, body.machineId],
    );
    const others = await client.query(
      `select count(*)::int as n from clms.license_activations
       where license_id = $1 and deactivated_at is null and machine_id <> $2`,
      [license.id, body.machineId],
    );
    if ((others.rows[0] ? others.rows[0].n : 0) >= license.max_machines) {
      return { result: answer(false, 'machine-limit'), event: 'DEVICE_LIMIT_REACHED' };
    }

    await client.query(
      `insert into clms.license_activations (license_id, machine_id, machine_name, os, app_version, local_ip, last_ip)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (license_id, machine_id) do update set
         machine_name = excluded.machine_name, os = excluded.os, app_version = excluded.app_version,
         local_ip = excluded.local_ip, last_ip = excluded.last_ip, last_seen_at = now(),
         activated_at = case when license_activations.deactivated_at is not null then now() else license_activations.activated_at end,
         deactivated_at = null`,
      [license.id, body.machineId, body.machineName, body.os, body.appVersion, body.localIp, ip],
    );

    const wasDeactivated = existing.rows.length > 0 && existing.rows[0].deactivated_at !== null;
    const isNew = existing.rows.length === 0;
    return { result: answer(true, null), event: isNew || wasDeactivated ? 'ACTIVATION_SUCCESS' : null };
  });

  if (event) {
    const who = body.machineName || 'unknown computer';
    await logActivity('app', event, license.id,
      event === 'DEVICE_LIMIT_REACHED' ? `${who} was refused: already active on ${license.max_machines} machine(s)` : who, ip);
  }
  return result;
}

module.exports = {
  generateKey, normalizeKey, webMachineId, licenseStatus, addMonths, endOfDayIst, expiryFrom, EXPIRING_SOON_DAYS,
  logActivity, sign, parseAppRequest, tooManyInvalidKeys, processRequest,
};
