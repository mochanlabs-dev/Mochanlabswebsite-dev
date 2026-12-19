// Accounts on the hosted (browser) version of Weighbridge. The web server owns them; this only asks it to make,
// switch off or reset one. Needs WEIGHBRIDGE_WEB_URL and WEIGHBRIDGE_WEB_OPS_KEY (the same value as the web server's
// Web__OpsKey). The key stays on this server and is never sent to the browser.

const url = () => String(process.env.WEIGHBRIDGE_WEB_URL || '').trim().replace(/\/+$/, '');
const opsKey = () => String(process.env.WEIGHBRIDGE_WEB_OPS_KEY || '').trim();

const isConfigured = () => /^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)/.test(url()) && opsKey().length >= 32;

class WebServerError extends Error {
  constructor(message, status) { super(message); this.status = status || 502; }
}

async function call(path, method = 'GET', body) {
  let res;
  try {
    res = await fetch(`${url()}/api/ops${path}`, {
      method,
      headers: { 'X-Ops-Key': opsKey(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      // A free web server and database that have gone to sleep take a minute or two to wake.
      signal: AbortSignal.timeout(150000),
    });
  } catch {
    throw new WebServerError('The web server did not answer. If it was asleep, wait a minute and try again.');
  }
  const json = await res.json().catch(() => null);
  if (res.status === 404) throw new WebServerError('The web server refused: check that both operations keys match.');
  if (!res.ok || !json) throw new WebServerError((json && json.error) || `The web server answered ${res.status}.`, res.status === 400 ? 400 : 502);
  return json;
}

module.exports = {
  isConfigured,
  siteUrl: url,
  WebServerError,
  list: () => call('/clients'),
  create: (code, name, months) => call('/clients', 'POST', { code, name, months }),
  // expiresAtUtc is the exact end date; a web server from before it was added uses the whole months instead.
  setAccess: (code, active, months, expiresAtUtc) => call(`/clients/${encodeURIComponent(code)}/access`, 'POST', { active, months, expiresAtUtc }),
  resetPassword: (code) => call(`/clients/${encodeURIComponent(code)}/reset-password`, 'POST'),
};
