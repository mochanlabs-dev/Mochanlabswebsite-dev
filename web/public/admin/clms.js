// CLMS: licenses, clients, products and activity for every Mochan Labs product. One page, hash routes:
//   #/  overview    #/licenses    #/licenses/<id>    #/clients    #/products    #/activity
(function () {
  'use strict';

  var view = document.getElementById('view');
  var API = '/api/clms';

  // ---------------------------------------------------------------- helpers

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtDate(d) {
    return new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
  }
  function fmtDateTime(d) {
    return new Date(d).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
  }
  function ago(d) {
    var s = Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 1000));
    if (s < 60) return 'just now';
    var m = Math.round(s / 60); if (m < 60) return m + ' min ago';
    var h = Math.round(m / 60); if (h < 24) return h + ' hour' + (h === 1 ? '' : 's') + ' ago';
    var days = Math.round(h / 24); if (days < 30) return days + ' day' + (days === 1 ? '' : 's') + ' ago';
    return fmtDate(d);
  }
  function daysLeft(d) { return Math.ceil((new Date(d).getTime() - Date.now()) / 86400000); }

  function api(path, opts) {
    opts = opts || {};
    var init = { method: opts.method || 'GET', headers: {} };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return fetch(API + path, init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (json) {
        if (!res.ok || json.success === false) {
          var err = new Error(json.message || 'Something went wrong. Please try again.');
          err.status = res.status;
          throw err;
        }
        return json.data;
      });
    });
  }

  function toast(message, type) {
    var box = document.getElementById('pjToasts');
    var el = document.createElement('div');
    el.className = 'pj-toast ' + (type || 'success');
    el.textContent = message;
    box.appendChild(el);
    setTimeout(function () { el.classList.add('out'); setTimeout(function () { el.remove(); }, 250); }, 3200);
  }

  // Save what a list shows as an Excel sheet or a PDF. The file comes from the server, which also checks the admin is signed in.
  function exportButtons() {
    return '<button type="button" class="btn btn-secondary pj-sm" data-export="xlsx" title="Save as Excel"><i class="fas fa-file-excel"></i> Excel</button>' +
      '<button type="button" class="btn btn-secondary pj-sm" data-export="pdf" title="Save as PDF"><i class="fas fa-file-pdf"></i> PDF</button>';
  }
  function wireExport(what, params) {
    document.querySelectorAll('[data-export]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var format = btn.dataset.export, label = btn.innerHTML;
        var qs = Object.assign({ format: format }, params ? params() : {});
        var url = API + '/export/' + what + '?' + Object.keys(qs).filter(function (k) { return qs[k]; })
          .map(function (k) { return k + '=' + encodeURIComponent(qs[k]); }).join('&');
        btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Making file';
        fetch(url).then(function (res) {
          if (!res.ok) return res.json().catch(function () { return {}; }).then(function (j) { throw new Error(j.message || 'Could not make the file.'); });
          var name = (/filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '') || [])[1] || ('clms-' + what + '.' + format);
          return res.blob().then(function (blob) {
            var a = document.createElement('a');
            a.href = URL.createObjectURL(blob); a.download = name;
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
          });
        }).catch(function (err) { toast(err.message, 'error'); })
          .then(function () { btn.disabled = false; btn.innerHTML = label; });
      });
    });
  }

  function copy(text, btn) {
    var done = function () {
      var old = btn.innerHTML;
      btn.innerHTML = '<i class="fas fa-check"></i> Copied';
      setTimeout(function () { btn.innerHTML = old; }, 1400);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () {});
    else {
      var t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select();
      try { document.execCommand('copy'); done(); } catch (e) { /* ignore */ } t.remove();
    }
  }

  function chip(status) {
    var label = { live: 'Live', planned: 'Planned', active: 'Active', expiring: 'Expiring soon', expired: 'Expired', revoked: 'Revoked' }[status] || status;
    return '<span class="pj-chip pj-' + esc(status) + '">' + label + '</span>';
  }

  function emptyState(icon, title, text) {
    return '<div class="pj-empty"><i class="fas ' + icon + '"></i><h3>' + esc(title) + '</h3><p>' + esc(text) + '</p></div>';
  }

  // Events are stored as codes (LICENSE_CREATED); these are the ones that need better words than the code.
  var EVENTS = {
    DEACTIVATION_SUCCESS: 'Computer removed', ACTIVATION_SUCCESS: 'Computer activated', DEVICE_LIMIT_REACHED: 'Activation refused (computer limit)',
    LICENSE_EXTENDED: 'Expiry changed', LICENSE_UPDATED: 'Details edited', FEATURES_UPDATED: 'Features changed',
  };
  function eventLabel(code) {
    if (EVENTS[code]) return EVENTS[code];
    var t = String(code || '').replace(/_/g, ' ').toLowerCase();
    return t.charAt(0).toUpperCase() + t.slice(1);
  }

  // ------------------------------------------------------------------ modals

  function modal(opts) {
    var overlay = document.createElement('div');
    overlay.className = 'pj-overlay';
    overlay.innerHTML =
      '<div class="pj-modal" role="dialog" aria-modal="true" aria-label="' + esc(opts.title) + '">' +
        '<div class="pj-modal-head"><h3>' + esc(opts.title) + '</h3><button type="button" class="close-btn" aria-label="Close">&times;</button></div>' +
        '<form novalidate>' +
          '<div class="pj-modal-body">' + opts.body + '</div>' +
          '<p class="pj-form-error" role="alert"></p>' +
          '<div class="pj-modal-foot">' +
            '<button type="button" class="btn btn-secondary" data-close>Cancel</button>' +
            '<button type="submit" class="btn ' + (opts.danger ? 'btn-danger-solid' : '') + '">' + esc(opts.submit || 'Save') + '</button>' +
          '</div>' +
        '</form></div>';
    document.body.appendChild(overlay);
    var form = overlay.querySelector('form');
    var errBox = overlay.querySelector('.pj-form-error');
    var submit = form.querySelector('[type="submit"]');

    function close() { overlay.remove(); document.removeEventListener('keydown', onKey); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) close(); });
    overlay.querySelector('.close-btn').addEventListener('click', close);
    overlay.querySelector('[data-close]').addEventListener('click', close);

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      errBox.textContent = '';
      submit.disabled = true;
      Promise.resolve(opts.onSubmit(form, overlay)).then(function (keepOpen) {
        if (!keepOpen) close();
      }).catch(function (err) {
        errBox.textContent = err.message || 'Something went wrong.';
      }).then(function () { submit.disabled = false; });
    });
    if (opts.onOpen) opts.onOpen(form, overlay);
    var first = form.querySelector('input:not([type=hidden]):not([type=radio]), textarea, select');
    if (first) first.focus();
    return overlay;
  }

  // The "valid for" picker, shared by New license and Extend.
  function planPicker(withHint) {
    return '<div class="pj-field"><label>Valid for</label>' +
      '<div class="pj-segment" role="radiogroup">' +
        '<label><input type="radio" name="plan" value="6m" checked><span>6 months</span></label>' +
        '<label><input type="radio" name="plan" value="1y"><span>1 year</span></label>' +
        '<label><input type="radio" name="plan" value="custom"><span>Custom date</span></label>' +
      '</div>' +
      '<input type="date" name="custom_date" class="pj-custom" hidden>' +
      (withHint ? '<small>' + withHint + '</small>' : '') + '</div>';
  }
  function wirePlan(form) {
    var date = form.querySelector('.pj-custom');
    form.querySelectorAll('input[name=plan]').forEach(function (r) {
      r.addEventListener('change', function () { date.hidden = form.plan.value !== 'custom'; if (!date.hidden) date.focus(); });
    });
  }
  function planData(form) {
    return { plan: form.plan.value, custom_date: form.custom_date.value };
  }

  // ------------------------------------------------------------------- shell

  var TABS = [['', 'Overview'], ['licenses', 'Licenses'], ['clients', 'Clients'], ['products', 'Products'], ['activity', 'Activity']];

  function page(tab, inner, trail) {
    view.innerHTML =
      (trail ? crumbs(trail) : '') +
      '<header class="pj-head"><div><h1>CLMS</h1><p>Licenses for every Mochan Labs product, in one place.</p></div></header>' +
      '<div class="pj-tabs" role="tablist">' + TABS.map(function (t) {
        return '<a role="tab" class="' + (tab === t[0] ? 'active' : '') + '" href="#/' + t[0] + '">' + t[1] + '</a>';
      }).join('') + '</div>' + inner;
  }

  function crumbs(items) {
    return '<nav class="pj-crumbs" aria-label="Breadcrumb">' + items.map(function (it, i) {
      var last = i === items.length - 1;
      return (it.href && !last ? '<a href="' + it.href + '">' + esc(it.label) + '</a>' : '<span' + (last ? ' aria-current="page"' : '') + '>' + esc(it.label) + '</span>') +
        (last ? '' : '<i class="fas fa-chevron-right"></i>');
    }).join('') + '</nav>';
  }

  function loading() { view.innerHTML = '<div class="pj-loading"><span></span><span></span><span></span></div>'; }
  function failed(err) {
    view.innerHTML = emptyState('fa-triangle-exclamation', 'Could not load this page', err.message || 'Please try again.') +
      '<p class="pj-center"><button class="btn btn-secondary" onclick="location.reload()">Reload</button></p>';
  }
  // A slow answer must not paint over a page the admin has since moved to.
  function load(promise, paint) {
    var at = location.hash;
    loading();
    return promise.then(function (data) { if (location.hash === at) paint(data); }).catch(function (err) { if (location.hash === at) failed(err); });
  }

  var covers = function (l) {
    var out = [];
    if (l.has_desktop) out.push('Desktop');
    if (l.web_code) out.push('Web');
    if ((l.features || []).indexOf('mobile') !== -1) out.push('Mobile');
    return out.map(function (c) { return '<span class="pj-chip">' + c + '</span>'; }).join(' ');
  };

  function events(list, withClient) {
    if (!list.length) return '<p class="pj-muted pj-pad">No activity yet.</p>';
    return '<div class="pj-feed">' + list.map(function (a) {
      return '<div class="pj-event"><span class="pj-dot"></span><div><b>' + esc(eventLabel(a.event)) + '</b>' +
        (withClient && a.client_name ? ' <span class="pj-muted">· ' + esc(a.client_name) + (a.product_code ? ' · ' + esc(a.product_code) : '') + '</span>' : '') +
        '<small>' + esc(a.detail || '') + (a.detail ? ' · ' : '') + fmtDateTime(a.at) + ' · ' + esc(a.actor) + '</small></div></div>';
    }).join('') + '</div>';
  }

  var stat = function (label, value, tone) {
    return '<div class="pj-stat"><div class="pj-stat-label">' + label + '</div><div class="pj-stat-value ' + (tone || '') + '">' + value + '</div></div>';
  };

  // ---------------------------------------------------------------- overview

  function renderOverview() {
    load(api('/overview'), function (o) {
      var c = o.counts;
      var attention = o.attention.length ? o.attention.map(function (r) {
        var d = daysLeft(r.expires_at);
        return '<a class="pj-row" href="#/licenses/' + r.id + '"><span><b>' + esc(r.client_name) + '</b><small>' + esc(r.product_name) +
          ' · expires ' + fmtDate(r.expires_at) + '</small></span><span class="pj-warn">' + d + ' day' + (d === 1 ? '' : 's') + ' left</span></a>';
      }).join('') : '<p class="pj-muted pj-pad">Nothing needs attention. No license expires in the next 30 days.</p>';
      page('',
        '<div class="pj-stats">' + stat('Licenses', c.total) + stat('In force', c.inForce, 'good') +
          stat('Expiring in 30 days', c.expiring, c.expiring ? 'warn' : '') + stat('Clients', c.clients) + '</div>' +
        '<div class="pj-two">' +
          '<section class="pj-card"><div class="pj-card-head"><h3>Needs attention</h3><a href="#/licenses">All licenses</a></div>' + attention + '</section>' +
          '<section class="pj-card"><div class="pj-card-head"><h3>Recent activity</h3><a href="#/activity">All activity</a></div>' + events(o.activity, true) + '</section>' +
        '</div>');
    });
  }

  // ---------------------------------------------------------------- licences

  var listState = { status: '', product: '', q: '' };

  function renderLicenses() {
    load(api('/licenses'), function (rows) {
      var FILTERS = [['', 'All'], ['active', 'Active'], ['expiring', 'Expiring soon'], ['expired', 'Expired'], ['revoked', 'Revoked']];
      var products = {};
      rows.forEach(function (r) { products[r.product_code] = r.product_name; });
      if (!products[listState.product]) listState.product = '';
      page('licenses',
        '<div class="pj-bar"><h2>Licenses</h2><div class="pj-actions">' + exportButtons() + '<button class="btn btn-secondary" id="newLicense"><i class="fas fa-plus"></i> New license</button></div></div>' +
        '<div class="pj-filters"><div class="pj-pills" id="pills">' + FILTERS.map(function (f) {
          return '<button type="button" data-s="' + f[0] + '" class="' + (listState.status === f[0] ? 'active' : '') + '">' + f[1] + '</button>';
        }).join('') + '</div>' +
        '<div class="pj-tools"><select id="productFilter" aria-label="Product"><option value="">All products</option>' +
          Object.keys(products).map(function (code) { return '<option value="' + esc(code) + '"' + (listState.product === code ? ' selected' : '') + '>' + esc(products[code]) + '</option>'; }).join('') +
        '</select><div class="pj-search"><i class="fas fa-magnifying-glass"></i><input id="q" type="search" placeholder="Search client or key" value="' + esc(listState.q) + '"></div></div></div>' +
        '<div class="pj-card pj-table-wrap"><table class="pj-table"><thead><tr>' +
          '<th>Product</th><th>Client</th><th>License key</th><th>Covers</th><th>Computers</th><th>Expires</th><th>Status</th>' +
        '</tr></thead><tbody id="rows"></tbody></table></div>');

      function paint() {
        var needle = listState.q.trim().toLowerCase();
        var visible = rows.filter(function (r) {
          return (!listState.status || r.status === listState.status) && (!listState.product || r.product_code === listState.product) &&
            (!needle || r.client_name.toLowerCase().indexOf(needle) > -1 || r.key.toLowerCase().indexOf(needle) > -1 || (r.web_code || '').indexOf(needle) > -1);
        });
        document.getElementById('rows').innerHTML = visible.length ? visible.map(function (r) {
          return '<tr data-id="' + r.id + '"><td><b title="' + esc(r.product_name) + '">' + esc(r.product_code) + '</b></td>' +
            '<td><a class="pj-link" href="#/licenses/' + r.id + '">' + esc(r.client_name) + '</a></td>' +
            '<td><span class="pj-key">' + esc(r.key) + '</span> <button type="button" class="pj-copy" data-key="' + esc(r.key) + '" aria-label="Copy key"><i class="fas fa-copy"></i></button></td>' +
            '<td>' + covers(r) + '</td><td>' + r.active_count + ' of ' + r.max_machines + '</td>' +
            '<td>' + fmtDate(r.expires_at) + '</td><td>' + chip(r.status) + '</td></tr>';
        }).join('') : '<tr><td colspan="7" class="pj-none">' + (rows.length ? 'No licenses match.' : 'No licenses yet. Create the first one with "New license" above.') + '</td></tr>';
      }
      paint();

      document.getElementById('newLicense').addEventListener('click', function () { newLicenseForm(); });
      wireExport('licenses', function () { return { status: listState.status, product: listState.product, q: listState.q.trim() }; });
      document.getElementById('pills').addEventListener('click', function (e) {
        var b = e.target.closest('button[data-s]'); if (!b) return;
        listState.status = b.dataset.s;
        document.querySelectorAll('#pills button').forEach(function (x) { x.classList.toggle('active', x === b); });
        paint();
      });
      document.getElementById('productFilter').addEventListener('change', function (e) { listState.product = e.target.value; paint(); });
      document.getElementById('q').addEventListener('input', function (e) { listState.q = e.target.value; paint(); });
      document.getElementById('rows').addEventListener('click', function (e) {
        var c = e.target.closest('.pj-copy');
        if (c) { copy(c.dataset.key, c); return; }
        var tr = e.target.closest('tr[data-id]');
        if (tr && !e.target.closest('a')) location.hash = '#/licenses/' + tr.dataset.id;
      });
    });
  }

  // Passwords are shown once: only a fingerprint of them is kept.
  function secretRow(label, value) {
    return '<div class="pj-field"><label>' + esc(label) + '</label><input readonly value="' + esc(value) + '" onfocus="this.select()"></div>';
  }
  function showSecrets(title, lines, note) {
    var all = lines.map(function (l) { return l[0] + ': ' + l[1]; }).join('\n');
    modal({
      title: title, submit: 'Copy all',
      body: '<p class="pj-text">' + esc(note) + '</p>' + lines.map(function (l) { return secretRow(l[0], l[1]); }).join(''),
      onSubmit: function (form) { copy(all, form.querySelector('[type="submit"]')); return true; },
    });
  }
  function showWebLogin(w, extra) {
    showSecrets('Web login', [['Website', w.siteUrl], ['Client code', w.code], ['User name', w.userName], ['Temporary password', w.password]].concat(extra || []),
      'Copy these now: the password is not shown again.' + (w.warning ? ' ' + w.warning : ''));
  }
  // A change that was saved but could not reach the web version says so.
  function saved(message) {
    return function (data) { if (data && data.warning) toast(data.warning, 'error'); else toast(message); };
  }

  /** The suggestion shown for a new client's code: the name in lowercase with dashes. */
  function codeFrom(name) { return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28).replace(/-+$/, ''); }

  function newLicenseForm() {
    Promise.all([api('/products'), api('/clients')]).then(function (res) {
      var products = res[0].filter(function (p) { return p.product_status === 'active'; });
      var clients = res[1].filter(function (c) { return c.client_status === 'active'; });
      modal({
        title: 'New license', submit: 'Create license',
        body:
          '<div class="pj-field"><label>Product</label><select name="product_id">' + products.map(function (p) { return '<option value="' + p.product_id + '">' + esc(p.product_name) + '</option>'; }).join('') + '</select></div>' +
          '<div class="pj-field"><label>Client</label><input name="client_name" maxlength="255" list="clientList" autocomplete="off" placeholder="Pick one, or type a new name"><datalist id="clientList">' +
            clients.map(function (c) { return '<option value="' + esc(c.client_name) + '"></option>'; }).join('') + '</datalist></div>' +
          '<div class="pj-field"><label>Covers</label><div class="pj-checks">' +
            '<label class="pj-check"><input type="checkbox" name="desktop" checked> Desktop app</label>' +
            '<label class="pj-check"><input type="checkbox" name="web"> Web version</label>' +
            '<label class="pj-check"><input type="checkbox" name="mobile"> Mobile app</label></div></div>' +
          '<div class="pj-field"><label>Client code</label><input name="client_code" maxlength="32" placeholder="e.g. shriguru" autocomplete="off">' +
            '<small id="codeHint">One code for this client in every product. The customer types it to sign in on the web.</small></div>' +
          '<div class="pj-cols">' +
            '<div class="pj-field"><label>Computers allowed</label><input name="max_machines" type="number" min="1" max="50" value="1"></div>' +
            '<div class="pj-field"><label>Offline grace (days)</label><input name="grace_days" type="number" min="1" max="60" value="7"></div>' +
          '</div>' + planPicker('The license is valid from today.') +
          '<div class="pj-field"><label>Notes <em>(optional)</em></label><textarea name="notes" rows="2" maxlength="2000"></textarea></div>',
        onOpen: function (form) {
          wirePlan(form);
          var web = form.elements.web, productSelect = form.elements.product_id;
          var sync = function () {
            // Only Weighbridge has a browser version and a phone app.
            var p = products.filter(function (x) { return x.product_id === productSelect.value; })[0];
            var isWbms = !!p && p.is_weighbridge;
            [web, form.elements.mobile].forEach(function (box) { box.disabled = !isWbms; if (!isWbms) box.checked = false; });
            form.querySelector('#webCodeField').hidden = !web.checked;
          };
          web.addEventListener('change', sync);
          productSelect.addEventListener('change', sync);
          sync();
          // A client already in the list keeps its code. A new name gets a suggested one that can be edited.
          var nameInput = form.elements.client_name, codeInput = form.elements.client_code, typed = false;
          codeInput.addEventListener('input', function () { typed = true; });
          nameInput.addEventListener('input', function () {
            var known = clients.filter(function (c) { return c.client_name.toLowerCase() === nameInput.value.trim().toLowerCase(); })[0];
            if (known) { codeInput.value = known.client_code; codeInput.disabled = true; form.querySelector('#codeHint').textContent = 'This client already has this code.'; return; }
            codeInput.disabled = false;
            form.querySelector('#codeHint').textContent = 'One code for this client in every product. The customer types it to sign in on the web.';
            if (!typed) codeInput.value = codeFrom(nameInput.value);
          });
        },
        onSubmit: function (form) {
          var p = planData(form);
          return api('/licenses', { method: 'POST', body: {
            product_id: form.elements.product_id.value, client_name: form.elements.client_name.value,
            desktop: form.elements.desktop.checked, web: form.elements.web.checked, mobile: form.elements.mobile.checked,
            client_code: form.elements.client_code.disabled ? '' : form.elements.client_code.value, max_machines: form.elements.max_machines.value, grace_days: form.elements.grace_days.value,
            notes: form.elements.notes.value, plan: p.plan, custom_date: p.custom_date,
          } }).then(function (created) {
            location.hash = '#/licenses/' + created.id + '?created=1';
            if (created.webLogin) showWebLogin(created.webLogin, [['License key', created.key]]);
            else if (created.warning) toast(created.warning, 'error');
          });
        },
      });
    }).catch(function (err) { toast(err.message, 'error'); });
  }

  // ------------------------------------------------------------- one licence

  function webCard(l) {
    var body;
    if (l.web_code) {
      body = '<dl class="pj-facts"><div><dt>Client code</dt><dd><span class="pj-mono">' + esc(l.web_code) + '</span></dd></div>' +
        '<div><dt>Sign-in</dt><dd>' + (l.status === 'revoked' || l.status === 'expired' ? 'Blocked' : 'Allowed until ' + fmtDate(l.expires_at)) + '</dd></div></dl>' +
        '<div class="pj-pad pj-mobile-actions"><button type="button" class="btn btn-secondary" id="webPassword"><i class="fas fa-key"></i> New password</button>' +
        '<button type="button" class="btn btn-secondary" id="webSync"><i class="fas fa-rotate"></i> Sync now</button></div>';
    } else if (!l.is_weighbridge) {
      return '';
    } else {
      body = '<p class="pj-text pj-pad">No browser login. Making one lets this client sign in on the web version with the client code <b>' + esc(l.client_code) + '</b> until the license ends.</p>' +
        '<div class="pj-pad pj-mobile-actions"><button type="button" class="btn" id="webCreate"><i class="fas fa-globe"></i> Create web login</button>' +
        '<button type="button" class="btn btn-secondary" id="webLink">Link an existing account</button></div>';
    }
    return '<section class="pj-card"><div class="pj-card-head"><h3>Web version</h3></div>' + body + '</section>';
  }

  function wireWeb(l, again) {
    var base = '/licenses/' + l.id + '/web';
    var on = function (id, fn) { var el = document.getElementById(id); if (el) el.addEventListener('click', fn); };
    on('webCreate', function () {
      modal({
        title: 'Create the web login', submit: 'Create login',
        body: '<p class="pj-text">The login is made for the client code <b>' + esc(l.client_code) + '</b>. This can take a minute or two if the web server was asleep.</p>',
        onSubmit: function () {
          return api(base, { method: 'POST', body: {} }).then(function (w) { again(); showWebLogin(w); });
        },
      });
    });
    on('webLink', function () {
      api('/web-accounts').then(function (d) {
        if (!d.configured) return toast('The web version is not connected to this admin panel yet.', 'error');
        if (!d.unlinked.length) return toast('Every web account already has a license.');
        modal({
          title: 'Link a web account', submit: 'Link',
          body: '<p class="pj-text">The account then follows this license: its end date, and revoking it.</p><div class="pj-field"><label>Account</label><select name="code">' +
            d.unlinked.map(function (c) { return '<option value="' + esc(c.code) + '">' + esc(c.name) + ' (' + esc(c.code) + ')</option>'; }).join('') + '</select></div>',
          onSubmit: function (form) {
            return api(base, { method: 'POST', body: { code: form.elements.code.value, existing: true } }).then(function (r) { saved('Linked.')(r); again(); });
          },
        });
      }).catch(function (err) { toast(err.message, 'error'); });
    });
    on('webPassword', function () {
      modal({
        title: 'Make a new web password?', submit: 'Make new password', danger: true,
        body: '<p class="pj-text">The current password of the user <b>Admin</b> stops working and a temporary one is made.</p>',
        onSubmit: function () { return api(base + '/password', { method: 'POST' }).then(function (w) { again(); showWebLogin(w); }); },
      });
    });
    on('webSync', function () {
      api(base + '/sync', { method: 'POST' }).then(saved('The web version is up to date.')).catch(function (err) { toast(err.message, 'error'); });
    });
  }

  function renderLicense(id, justCreated) {
    load(api('/licenses/' + id).catch(function (err) {
      if (err.status !== 404) throw err;
      toast('That license no longer exists.', 'error');
      location.hash = '#/licenses';
      throw err;
    }), function (d) {
      var l = d.license;
      var left = daysLeft(l.expires_at);
      var revoked = l.status === 'revoked';
      var machines = d.machines.length ? d.machines.map(function (m) {
        var gone = !!m.deactivated_at;
        return '<tr class="' + (gone ? 'pj-gone' : '') + '"><td><b>' + esc(m.machine_name || 'Unknown computer') + '</b>' +
          '<small>' + esc(m.os || '') + '</small></td><td>' + esc(m.app_version || '-') + '</td>' +
          '<td>' + esc(m.local_ip || '-') + '<small>seen as ' + esc(m.last_ip || '-') + '</small></td>' +
          '<td>' + fmtDate(m.activated_at) + '</td><td>' + (gone ? 'Removed ' + ago(m.deactivated_at) : ago(m.last_seen_at)) + '</td>' +
          '<td class="pj-right">' + (gone ? '' : '<button type="button" class="btn btn-secondary pj-sm" data-remove="' + m.id + '" data-name="' + esc(m.machine_name || 'this computer') + '">Remove</button>') + '</td></tr>';
      }).join('') : '<tr><td colspan="6" class="pj-none">No computer has activated this key yet.</td></tr>';

      var mobileOn = (l.features || []).indexOf('mobile') !== -1;
      var mob = d.mobile;
      var mobileBody;
      if (!mobileOn) mobileBody = '<p class="pj-muted pj-pad">The owner\'s phone app is a premium feature. Turn it on to give this client a mobile login.</p>';
      else if (!mob) mobileBody = '<p class="pj-text pj-pad">The feature is on, but there is no login yet. Each license gets one mobile login, shared by the owner.</p>' +
        '<div class="pj-pad"><button type="button" class="btn" id="mobileCreate"><i class="fas fa-user-plus"></i> Create mobile login</button></div>';
      else mobileBody = '<dl class="pj-facts">' +
        '<div><dt>Username</dt><dd>' + esc(mob.username) + '</dd></div>' +
        '<div><dt>Status</dt><dd>' + (mob.disabled_at ? 'Disabled ' + ago(mob.disabled_at) : 'Active') + '</dd></div>' +
        '<div><dt>Created</dt><dd>' + fmtDate(mob.created_at) + '</dd></div>' +
        '<div><dt>Last signed in</dt><dd>' + (mob.last_login_at ? ago(mob.last_login_at) : 'Never') + '</dd></div>' +
        '</dl><div class="pj-pad pj-mobile-actions">' +
        '<button type="button" class="btn btn-secondary" id="mobileReset"><i class="fas fa-key"></i> Reset password</button>' +
        '<button type="button" class="btn btn-secondary" id="mobileToggle">' + (mob.disabled_at ? 'Enable login' : 'Disable login') + '</button>' +
        '<button type="button" class="btn btn-danger" id="mobileDelete"><i class="fas fa-trash"></i> Delete login</button></div>';
      var mobileCard = !l.is_weighbridge ? '' :
        '<section class="pj-card"><div class="pj-card-head"><h3>Mobile app</h3>' +
        '<label class="pj-check"><input type="checkbox" id="mobileOn"' + (mobileOn ? ' checked' : '') + '> Turned on for this license</label></div>' + mobileBody + '</section>';

      page('licenses',
        (justCreated ? '<div class="pj-banner good"><i class="fas fa-circle-check"></i><span>License created. Give this key to the client.</span></div>' : '') +
        '<section class="pj-card pj-keycard">' +
          '<div class="pj-keyhead"><div><div class="pj-eyebrow">' + esc(l.product_name) + ' license key</div>' +
            '<div class="pj-bigkey"><span>' + esc(l.key) + '</span> <button class="btn btn-secondary pj-sm" id="copyKey"><i class="fas fa-copy"></i> Copy</button></div></div>' +
            '<div class="pj-keyactions">' + chip(l.status) +
              '<button class="btn btn-secondary" id="extend"><i class="fas fa-calendar-plus"></i> Extend</button>' +
              '<button class="btn btn-secondary" id="edit"><i class="fas fa-pen"></i> Edit</button>' +
              (revoked ? '<button class="btn" id="reinstate"><i class="fas fa-rotate-left"></i> Reinstate</button>'
                : '<button class="btn btn-danger" id="revoke"><i class="fas fa-ban"></i> Revoke</button>') +
            '</div></div>' +
          '<dl class="pj-facts">' +
            '<div><dt>Client</dt><dd>' + esc(l.client_name) + '</dd></div>' +
            '<div><dt>Client code</dt><dd><span class="pj-mono">' + esc(l.client_code) + '</span></dd></div>' +
            '<div><dt>Covers</dt><dd>' + covers(l) + '</dd></div>' +
            '<div><dt>Expires</dt><dd>' + fmtDate(l.expires_at) + '<small>' + (left > 0 ? left + ' day' + (left === 1 ? '' : 's') + ' left' : 'Already expired') + '</small></dd></div>' +
            '<div><dt>Computers</dt><dd>' + d.machines.filter(function (m) { return !m.deactivated_at; }).length + ' of ' + l.max_machines + '</dd></div>' +
            '<div><dt>Offline grace</dt><dd>' + l.grace_days + ' days</dd></div>' +
            '<div><dt>Created</dt><dd>' + fmtDate(l.created_at) + '</dd></div>' +
          '</dl>' + (l.notes ? '<p class="pj-notes"><b>Notes</b> ' + esc(l.notes) + '</p>' : '') +
        '</section>' +
        webCard(l) + mobileCard +
        '<section class="pj-card"><div class="pj-card-head"><h3>Computers</h3></div><div class="pj-table-wrap"><table class="pj-table"><thead><tr>' +
          '<th>Computer</th><th>App version</th><th>Address</th><th>Activated</th><th>Last opened</th><th></th></tr></thead><tbody id="machines">' + machines + '</tbody></table></div></section>' +
        '<section class="pj-card"><div class="pj-card-head"><h3>Activity</h3></div>' + events(d.log) + '</section>',
        [{ label: 'Licenses', href: '#/licenses' }, { label: l.client_name }]);

      var again = function () { renderLicense(id, false); };
      var base = '/licenses/' + id;
      document.getElementById('copyKey').addEventListener('click', function (e) { copy(l.key, e.currentTarget); });
      document.getElementById('extend').addEventListener('click', function () { extendForm(l, again); });
      document.getElementById('edit').addEventListener('click', function () { editForm(l, again); });
      wireWeb(l, again);

      var mobSwitch = document.getElementById('mobileOn');
      if (mobSwitch) mobSwitch.addEventListener('change', function () {
        var turnOn = mobSwitch.checked;
        api(base + '/features', { method: 'POST', body: { mobile: turnOn } })
          .then(function () { toast(turnOn ? 'Mobile app turned on.' : 'Mobile app turned off. The phone loses access within minutes.'); again(); })
          .catch(function (err) { mobSwitch.checked = !turnOn; toast(err.message, 'error'); });
      });
      function issueLogin(isReset) {
        modal({
          title: isReset ? 'Reset the password?' : 'Create the mobile login?',
          body: '<p class="pj-text">' + (isReset ? 'The old password stops working immediately and the owner must be given the new one.'
            : 'This creates the one mobile login for this license. You will see the password once.') + '</p>',
          submit: isReset ? 'Reset password' : 'Create login', danger: isReset,
          onSubmit: function () {
            return api(base + '/mobile/credentials', { method: 'POST' }).then(function (c) {
              again();
              showSecrets(c.created ? 'Mobile login created' : 'Password reset', [['User name', c.username], ['Password', c.password]],
                'Give these to the client now. The password is shown only this once.');
            });
          },
        });
      }
      var on = function (elId, fn) { var el = document.getElementById(elId); if (el) el.addEventListener('click', fn); };
      on('mobileCreate', function () { issueLogin(false); });
      on('mobileReset', function () { issueLogin(true); });
      on('mobileToggle', function () {
        var disable = !mob.disabled_at;
        api(base + '/mobile/disabled', { method: 'POST', body: { disabled: disable } })
          .then(function () { toast(disable ? 'Mobile login disabled.' : 'Mobile login enabled.'); again(); })
          .catch(function (err) { toast(err.message, 'error'); });
      });
      on('mobileDelete', function () {
        modal({
          title: 'Delete the mobile login?', submit: 'Delete login', danger: true,
          body: '<p class="pj-text">The owner is signed out of the phone app within minutes. You can create a new login later.</p>',
          onSubmit: function () { return api(base + '/mobile', { method: 'DELETE' }).then(function () { toast('Mobile login deleted.'); again(); }); },
        });
      });
      on('revoke', function () {
        modal({
          title: 'Revoke this license?', submit: 'Revoke license', danger: true,
          body: '<p class="pj-text">The app locks on its next check-in and web sign-in is blocked. You can reinstate the license later.</p>',
          onSubmit: function () { return api(base + '/revoke', { method: 'POST' }).then(function (r) { saved('License revoked.')(r); again(); }); },
        });
      });
      on('reinstate', function () {
        api(base + '/reinstate', { method: 'POST' }).then(function (r) { saved('License reinstated.')(r); again(); })
          .catch(function (err) { toast(err.message, 'error'); });
      });
      document.getElementById('machines').addEventListener('click', function (e) {
        var b = e.target.closest('[data-remove]'); if (!b) return;
        modal({
          title: 'Remove this computer?', submit: 'Remove computer', danger: true,
          body: '<p class="pj-text"><b>' + esc(b.dataset.name) + '</b> stops being licensed and frees its slot. It can activate again if a slot is free.</p>',
          onSubmit: function () { return api(base + '/machines/' + b.dataset.remove + '/deactivate', { method: 'POST' }).then(function () { toast('Computer removed.'); again(); }); },
        });
      });
    });
  }

  function editForm(l, done) {
    modal({
      title: 'Edit license', submit: 'Save changes',
      body:
        '<div class="pj-field"><label class="pj-check"><input type="checkbox" name="desktop"' + (l.has_desktop ? ' checked' : '') + '> Covers the desktop app</label></div>' +
        '<div class="pj-cols">' +
          '<div class="pj-field"><label>Computers allowed</label><input name="max_machines" type="number" min="1" max="50" value="' + l.max_machines + '"></div>' +
          '<div class="pj-field"><label>Offline grace (days)</label><input name="grace_days" type="number" min="1" max="60" value="' + l.grace_days + '"></div>' +
        '</div>' +
        '<div class="pj-field"><label>Notes <em>(optional)</em></label><textarea name="notes" rows="3" maxlength="2000">' + esc(l.notes || '') + '</textarea></div>' +
        '<p class="pj-muted">The client\'s name is changed under Clients.</p>',
      onSubmit: function (form) {
        return api('/licenses/' + l.id, { method: 'PUT', body: {
          desktop: form.elements.desktop.checked, max_machines: form.elements.max_machines.value,
          grace_days: form.elements.grace_days.value, notes: form.elements.notes.value,
        } }).then(function () { toast('Changes saved.'); done(); });
      },
    });
  }

  function extendForm(l, done) {
    modal({
      title: 'Extend license', submit: 'Extend',
      body: '<p class="pj-text">Currently valid until <b>' + fmtDate(l.expires_at) + '</b>. ' +
        'The 6 month and 1 year options add time on top of what is left (or from today if it has lapsed).</p>' + planPicker(''),
      onOpen: function (form) { wirePlan(form); },
      onSubmit: function (form) {
        return api('/licenses/' + l.id + '/extend', { method: 'POST', body: planData(form) }).then(function (r) { saved('Expiry updated.')(r); done(); });
      },
    });
  }

  // ----------------------------------------------------------------- clients

  function renderClients() {
    load(api('/clients'), function (rows) {
      page('clients',
        '<div class="pj-bar"><h2>Clients</h2><div class="pj-actions">' + exportButtons() + '<button class="btn btn-secondary" id="newClient"><i class="fas fa-plus"></i> New client</button></div></div>' +
        '<div class="pj-card pj-table-wrap"><table class="pj-table"><thead><tr><th>Client</th><th>Client code</th><th>Phone</th><th>Email</th><th>GST number</th><th>Licenses</th><th></th></tr></thead><tbody id="rows">' +
        (rows.length ? rows.map(function (c, i) {
          return '<tr><td><b>' + esc(c.client_name) + '</b>' + (c.client_status === 'inactive' ? '<small>Inactive</small>' : '') + '</td>' +
            '<td><span class="pj-mono">' + esc(c.client_code) + '</span></td>' +
            '<td>' + esc(c.phone || '-') + '</td><td>' + esc(c.email || '-') + '</td><td>' + esc(c.gst_number || '-') + '</td>' +
            '<td>' + (c.licenses ? '<a class="pj-link" href="#/licenses" data-find="' + esc(c.client_name) + '">' + c.in_force + ' in force of ' + c.licenses + '</a>' : '<span class="pj-muted">None</span>') + '</td>' +
            '<td class="pj-right"><button type="button" class="btn btn-secondary pj-sm" data-edit="' + i + '">Edit</button></td></tr>';
        }).join('') : '<tr><td colspan="7" class="pj-none">No clients yet.</td></tr>') + '</tbody></table></div>');
      document.getElementById('newClient').addEventListener('click', function () { clientForm(null); });
      wireExport('clients');
      document.getElementById('rows').addEventListener('click', function (e) {
        var find = e.target.closest('[data-find]');
        if (find) { listState.q = find.dataset.find; listState.status = ''; listState.product = ''; return; }
        var edit = e.target.closest('[data-edit]');
        if (edit) clientForm(rows[Number(edit.dataset.edit)]);
      });
    });
  }

  function clientForm(c) {
    var v = c || {};
    var field = function (label, name, max, type, hint) {
      return '<div class="pj-field"><label>' + label + '</label><input name="' + name + '" maxlength="' + max + '" value="' + esc(v[name] || '') + '"' +
        (type ? ' type="' + type + '"' : '') + (type === 'tel' ? ' inputmode="numeric" pattern="[0-9]{10}" title="Exactly 10 digits"' : '') +
        (hint ? ' placeholder="' + hint + '"' : '') + '></div>';
    };
    modal({
      title: c ? 'Edit client' : 'New client', submit: c ? 'Save changes' : 'Add client',
      body: field('Client name', 'client_name', 255) +
        '<div class="pj-field"><label>Client code</label><input name="client_code" maxlength="32" value="' + esc(v.client_code || '') + '" placeholder="e.g. shriguru"' + (c && c.web_logins ? ' disabled' : '') + ' autocomplete="off">' +
          '<small class="pj-hint">' + (c && c.web_logins ? 'Fixed, because this client already has a web login under it.' : (c ? 'One code for desktop and web. It can be changed until a web login is made.' : 'One code for desktop and web. Leave empty to make one from the name.')) + '</small></div>' +
        '<div class="pj-cols">' + field('Mobile number', 'phone', 10, 'tel', '10 digits') + field('Email', 'email', 255, 'email', 'name@example.com') + '</div>' +
        field('GST number', 'gst_number', 15) + field('Address', 'address', 500) +
        (c ? '<div class="pj-field"><label>Status</label><select name="client_status"><option value="active">Active</option><option value="inactive"' + (v.client_status === 'inactive' ? ' selected' : '') + '>Inactive</option></select></div>' : ''),
      onSubmit: function (form) {
        var body = {};
        ['client_name', 'client_code', 'phone', 'email', 'gst_number', 'address', 'client_status'].forEach(function (n) { if (form.elements[n]) body[n] = form.elements[n].value; });
        return api(c ? '/clients/' + c.client_id : '/clients', { method: c ? 'PUT' : 'POST', body: body })
          .then(function () { toast('Saved.'); renderClients(); });
      },
    });
  }

  // ---------------------------------------------------------------- products

  function renderProducts() {
    load(api('/products'), function (rows) {
      page('products',
        '<div class="pj-bar"><h2>Products</h2><div class="pj-actions">' + exportButtons() + '<button class="btn btn-secondary" id="newProduct"><i class="fas fa-plus"></i> New product</button></div></div>' +
        '<div class="pj-card pj-table-wrap"><table class="pj-table"><thead><tr><th>Product</th><th>Product code</th><th>Licenses</th><th>Status</th><th></th></tr></thead><tbody id="rows">' +
        rows.map(function (p, i) {
          return '<tr><td><b>' + esc(p.product_name) + '</b><small>' + esc(p.product_desc || '') + '</small></td><td>' + esc(p.product_code) + '</td>' +
            '<td>' + p.licenses + '</td>' +
            '<td>' + (p.product_status === 'active' ? '<span class="pj-chip pj-active">Active</span>' : '<span class="pj-chip">Inactive</span>') + '</td>' +
            '<td class="pj-right"><button type="button" class="btn btn-secondary pj-sm" data-edit="' + i + '">Edit</button></td></tr>';
        }).join('') + '</tbody></table></div>');
      document.getElementById('newProduct').addEventListener('click', function () { productForm(null); });
      wireExport('products');
      document.getElementById('rows').addEventListener('click', function (e) {
        var edit = e.target.closest('[data-edit]');
        if (edit) productForm(rows[Number(edit.dataset.edit)]);
      });
    });
  }

  function productForm(p) {
    var v = p || {};
    modal({
      title: p ? 'Edit product' : 'New product', submit: p ? 'Save changes' : 'Add product',
      body: '<div class="pj-field"><label>Product name</label><input name="product_name" maxlength="255" value="' + esc(v.product_name || '') + '" placeholder="e.g. School Management System"></div>' +
        '<div class="pj-cols">' +
          '<div class="pj-field"><label>Product code</label><input name="product_code" maxlength="20" value="' + esc(v.product_code || '') + '"' + ' placeholder="e.g. SCMS" style="text-transform:uppercase">' +
            '<small class="pj-hint">' + (p ? 'Changing it only affects new license keys. Keys already issued, and apps already installed, keep working.' : 'Letters and numbers. License keys will start with it, e.g. SCMS-XXXX-XXXX-XXXX-XXXX.') + '</small></div>' +
        '</div>' +
        '<div class="pj-field"><label>Description</label><textarea name="product_desc" rows="2" maxlength="500">' + esc(v.product_desc || '') + '</textarea></div>' +
        (p ? '<div class="pj-field"><label>Status</label><select name="product_status"><option value="active">Active</option><option value="inactive"' + (v.product_status === 'inactive' ? ' selected' : '') + '>Inactive</option></select></div>' : ''),
      onSubmit: function (form) {
        var body = {};
        ['product_name', 'product_code', 'product_desc', 'product_status'].forEach(function (n) { if (form.elements[n]) body[n] = form.elements[n].value; });
        return api(p ? '/products/' + p.product_id : '/products', { method: p ? 'PUT' : 'POST', body: body })
          .then(function () { toast('Saved.'); renderProducts(); });
      },
    });
  }

  function renderActivity() {
    load(api('/activity'), function (list) {
      page('activity', '<div class="pj-bar"><h2>Activity</h2><div class="pj-actions">' + exportButtons() + '</div></div><section class="pj-card">' + events(list, true) + '</section>');
      wireExport('activity');
    });
  }

  // ------------------------------------------------------------------ router

  function route() {
    var raw = location.hash.replace(/^#\/?/, '');
    var created = /[?&]created=1/.test(raw);
    var parts = raw.split('?')[0].split('/').filter(Boolean);
    window.scrollTo(0, 0);
    if (!parts.length) return renderOverview();
    if (parts[0] === 'licenses') return parts[1] ? renderLicense(parts[1], created) : renderLicenses();
    if (parts[0] === 'clients') return renderClients();
    if (parts[0] === 'products') return renderProducts();
    if (parts[0] === 'activity') return renderActivity();
    location.hash = '#/';
  }

  window.addEventListener('hashchange', route);
  route();
})();
