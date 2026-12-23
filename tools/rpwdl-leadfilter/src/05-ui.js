/* ======================================================================
   User interface
   ====================================================================== */
const $ = function (id) { return document.getElementById(id); };
function h(tag, attrs) {
  var e = document.createElement(tag);
  if (attrs) {
    for (var k in attrs) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
  }
  for (var i = 2; i < arguments.length; i++) {
    var c = arguments[i];
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) { c.forEach(function (x) { if (x) e.append(x.nodeType ? x : document.createTextNode(String(x))); }); continue; }
    e.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return e;
}
function debounce(fn, ms) { var t = null; return function () { var a = arguments, self = this; clearTimeout(t); t = setTimeout(function () { fn.apply(self, a); }, ms); }; }

/* per-viewer conveniences only (never record data): remembered column choice, one-time hints */
const UI_KEY = 'rpwdl-leadfilter-ui';
function uiPrefs() { try { var t = localStorage.getItem(UI_KEY); var o = t ? JSON.parse(t) : {}; return (o && typeof o === 'object') ? o : {}; } catch (e) { return {}; } }
function setUiPref(k, v) { try { var o = uiPrefs(); o[k] = v; localStorage.setItem(UI_KEY, JSON.stringify(o)); } catch (e) { /* storage blocked */ } }

const UI = {
  tab: 'p',
  colWpis: false,
  grpNote: { p: null, r: null },
  lastBad: 0,
  warned: 0,
  S: { p: defaultState('p'), r: defaultState('r') },
  page: { p: 0, r: 0 },
  open: { p: {}, r: {} },
  sections: { p: {}, r: {} },
  activeList: null,
  busy: false,
  importCollapsed: false,
  jobs: []
};

/* ---------- Toast / messages ---------- */
function toast(msg, ms) {
  document.querySelectorAll('.toast').forEach(function (x) { x.remove(); });
  var t = h('div', { class: 'toast', role: 'status', text: msg });
  /* an open modal dialog sits in the top layer: the toast has to live inside it to be seen */
  var host = document.querySelector('dialog[open]') || document.body;
  host.append(t);
  setTimeout(function () { t.remove(); }, ms || 3500);
}
function addMessage(text, isError) {
  var m = h('div', { class: 'msg' + (isError ? ' error' : ''), text: text });
  if (isError) m.setAttribute('role', 'alert');
  $('messages').append(m);
}
function downloadBlob(blob, name) {
  var url = URL.createObjectURL(blob);
  var a = h('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
}
/* ASCII-only file names: robust in every browser, OS and mail client */
function safeFileName(s) {
  var t = String(s).replace(/[\u2012-\u2015]/g, '-').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[łŁ]/g, function (c) { return c === 'ł' ? 'l' : 'L'; });
  t = t.replace(/[^A-Za-z0-9 ._()\-]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80).replace(/^[. ]+|[. ]+$/g, '');
  return t || 'lista';
}

/* ---------- Dialogs ---------- */
function openDialog(build) {
  return new Promise(function (resolve) {
    var dlg = h('dialog');
    var value = null;
    dlg.addEventListener('close', function () { dlg.remove(); resolve(value); });
    var close = function (v) { value = v === undefined ? null : v; dlg.close(); };
    document.body.append(dlg);
    build(dlg, close);
    dlg.showModal();
  });
}
function askText(opts) {
  return openDialog(function (dlg, close) {
    var inp = h('input', { type: 'text', id: 'dlg-text', value: opts.value || '', maxlength: 120, 'aria-describedby': 'dlg-err' });
    var err = h('p', { class: 'dlg-err', id: 'dlg-err', role: 'alert' });
    err.hidden = true;
    var note = opts.note !== undefined ? h('textarea', { id: 'dlg-note', rows: 3, maxlength: 2000, placeholder: 'Opcjonalna notatka (np. do czego służy ta lista)' }) : null;
    if (note) note.value = opts.note || '';
    var form = h('form', { method: 'dialog' },
      h('h2', { text: opts.title }),
      opts.info ? h('p', { class: 'muted', text: opts.info }) : null,
      h('div', { class: 'row' }, h('label', { for: 'dlg-text', text: opts.label }), inp, err),
      note ? h('div', { class: 'row' }, h('label', { for: 'dlg-note', text: 'Notatka' }), note) : null,
      h('div', { class: 'actions' },
        h('button', { type: 'button', text: 'Anuluj', onclick: function () { close(null); } }),
        h('button', { type: 'submit', class: 'primary', text: opts.ok || 'Zapisz' })));
    inp.addEventListener('input', function () { err.hidden = true; });
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var v = inp.value.trim();
      var problem = !v ? 'Podaj nazwę listy.' : (opts.check ? opts.check(v) : null);
      if (problem) { err.textContent = problem; err.hidden = false; inp.focus(); return; }
      close({ text: v, note: note ? note.value.trim() : '' });
    });
    dlg.append(form);
    setTimeout(function () { inp.focus(); inp.select(); }, 0);
  });
}
function confirmBox(title, text, okLabel, danger) {
  return openDialog(function (dlg, close) {
    var form = h('form', { method: 'dialog' }, h('h2', { text: title }), h('p', { text: text }),
      h('div', { class: 'actions' },
        h('button', { type: 'button', id: 'dlg-cancel', text: 'Anuluj', onclick: function () { close(false); } }),
        h('button', { type: 'submit', id: 'dlg-ok', class: danger ? 'danger' : 'primary', text: okLabel || 'OK' })));
    form.addEventListener('submit', function (ev) { ev.preventDefault(); close(true); });
    dlg.append(form);
    /* destructive actions start on "Anuluj", so a stray Enter cannot delete anything */
    setTimeout(function () { var b = dlg.querySelector(danger ? '#dlg-cancel' : '#dlg-ok'); if (b) b.focus(); }, 0);
  }).then(function (v) { return v === true; });
}

/* ======================================================================
   Filter panel
   ====================================================================== */
const CAP = 300;
const STATUS_HELP_P = 'Domyślnie tylko aktywne. Nierozpoczęte i zakończone nie mają aktywnych zakładów, więc pokażą się dopiero po wyczyszczeniu filtrów „Rodzaj” i „Grupa”.';
const FDEFS = {
  p: [
    { id: 'q', type: 'search', title: 'Szukaj (nazwa lub NIP)', open: true },
    { id: 'status', type: 'multi', title: 'Status podmiotu', help: STATUS_HELP_P, sort: 'seed', open: true },
    { id: 'rodzaje', type: 'multi', title: 'Rodzaj działalności leczniczej zakładu', sort: 'seed', open: true },
    { id: 'grp', type: 'multi', title: 'Grupa specjalności komórek organizacyjnych', sort: 'seed', open: true, groupNote: true },
    { id: 'spec', type: 'multi', title: 'Specjalności komórki organizacyjnej', sort: 'code', dependent: true, uncapped: true, help: 'Lista zależy od zaznaczonych wyżej grup specjalności.' },
    { id: 'dz', type: 'multi', title: 'Dziedzina w ochronie zdrowia', sort: 'alpha' },
    { id: 'forma', type: 'multi', title: 'Forma organizacyjno-prawna', sort: 'count' },
    { id: 'formType', type: 'multi', title: 'Typ formy (publiczna / komercyjna / inna)', sort: 'seed', help: 'Wyliczane z formy prawnej: publiczne = SP ZOZ, jednostki budżetowe, instytuty badawcze i spółki z co najmniej 51% udziałów publicznych.' },
    { id: 'spec1Min', type: 'number', title: 'Liczba różnych poradni specjalistycznych (min.)', help: 'Różne kody specjalności z grupy 1 „Poradnie specjalistyczne” w aktywnych komórkach, bez poradni stomatologicznych (kody 18xx).', chips: [3, 5, 10] },
    { id: 'fn', type: 'tree', title: 'Funkcja ochrony zdrowia', help: 'Zaznaczenie gałęzi zaznacza wszystkie jej podpozycje.' },
    { id: 'woj', type: 'multi', title: 'Województwo', sort: 'alpha' },
    { id: 'miasto', type: 'text', title: 'Miejscowość (zawiera)' },
    { id: 'kontakt', type: 'contact', title: 'Kontakt' },
    { id: 'wpis', type: 'wpis', title: 'Data wpisu do rejestru' },
    { id: 'stanOd', type: 'date', title: 'Ostatnia zmiana wpisu od dnia' }
  ],
  r: [
    { id: 'q', type: 'search', title: 'Szukaj (nazwa lub NIP)', open: true },
    { id: 'src', type: 'multi', title: 'Źródło (rodzaj rejestru)', sort: 'seed', open: true },
    { id: 'status', type: 'multi', title: 'Status wpisu', help: 'Domyślnie tylko wpisy aktywne.', sort: 'seed', open: true },
    { id: 'grupaPraktyk', type: 'multi', title: 'Grupa praktyk zawodowych', sort: 'count' },
    { id: 'gz', type: 'multi', title: 'Grupa zawodowa', sort: 'count' },
    { id: 'typ', type: 'multi', title: 'Typ praktyki', sort: 'count' },
    { id: 'rodzaj', type: 'multi', title: 'Rodzaj praktyki zawodowej', sort: 'count' },
    { id: 'rd', type: 'multi', title: 'Rodzaj działalności leczniczej', sort: 'count' },
    { id: 'spec', type: 'multi', title: 'Specjalizacja', sort: 'count' },
    { id: 'zakres', type: 'multi', title: 'Zakres udzielanych świadczeń', sort: 'count' },
    { id: 'forma', type: 'multi', title: 'Forma organizacyjno-prawna', sort: 'count' },
    { id: 'organ', type: 'multi', title: 'Organ rejestrowy', sort: 'alpha' },
    { id: 'woj', type: 'multi', title: 'Województwo', sort: 'alpha' },
    { id: 'miasto', type: 'text', title: 'Miejscowość (zawiera)' },
    { id: 'kontakt', type: 'contact', title: 'Kontakt' },
    { id: 'wpis', type: 'wpis', title: 'Data wpisu do rejestru' },
    { id: 'stanOd', type: 'date', title: 'Ostatnia zmiana wpisu od dnia' }
  ]
};

function groupOfSpec(code) { return /^[0-9]/.test(code) ? code[0] : '?'; }

function buildOptions(kind, def) {
  var f = KD[kind].fx.f[def.id], opts = [];
  for (var i = 0; i < f.vals.length; i++) {
    var label = optLabel(kind, def.id, f.vals[i]);
    opts.push({ id: i, value: f.vals[i], label: label, norm: norm(label + ' ' + f.vals[i]) });
  }
  if (def.sort === 'alpha') {
    var keys = opts.map(function (o) { return sortKey(o.label); });
    opts.forEach(function (o, i) { o.k = keys[i]; });
    opts.sort(function (a, b) { return a.k < b.k ? -1 : (a.k > b.k ? 1 : 0); });
  } else if (def.sort === 'count') {
    opts.sort(function (a, b) { return (f.glob[b.id] - f.glob[a.id]) || (a.id - b.id); });
  } else if (def.sort === 'code') {
    opts.sort(function (a, b) {
      if (a.value === '?') return 1; if (b.value === '?') return -1;
      return a.value < b.value ? -1 : (a.value > b.value ? 1 : 0);
    });
  } else if (def.sort === 'seed') {
    opts.sort(function (a, b) {
      var sa = a.id < f.seedLen, sb = b.id < f.seedLen;
      if (sa && sb) return a.id - b.id;
      if (sa) return -1; if (sb) return 1;
      return (f.glob[b.id] - f.glob[a.id]) || (a.id - b.id);
    });
  }
  return opts;
}

function sectionShell(kind, def, bodyEls) {
  var badge = h('span', { class: 'badge zero', text: '0' });
  var det = h('details', { class: 'sec', 'data-filter': def.id },
    h('summary', null, h('span', { class: 'ttl', text: def.title }), badge),
    h('div', { class: 'sec-body' }, bodyEls));
  var wasOpen = UI.open[kind][def.id];
  det.open = wasOpen !== undefined ? wasOpen : !!def.open;
  det.addEventListener('toggle', function () {
    UI.open[kind][def.id] = det.open;
    if (det.open) updateCountsFor(kind, def.id);
  });
  return { det: det, badge: badge };
}
function setBadge(badge, n) { badge.textContent = String(n); badge.classList.toggle('zero', n === 0); }

function makeMulti(kind, def) {
  var opts = buildOptions(kind, def), st = function () { return UI.S[kind]; };
  var optVals = new Set(opts.map(function (o) { return o.value; }));
  var query = '', counts = null, rows = new Map();
  var search = h('input', { type: 'search', placeholder: 'Szukaj na liście…', 'aria-label': 'Szukaj na liście: ' + def.title });
  var ul = h('ul', { class: 'opts', 'aria-label': def.title });
  var btnAll = h('button', { type: 'button', class: 'small', text: 'Zaznacz wszystko', title: 'Zaznacza wszystkie pozycje pasujące do wyszukiwania na tej liście (także te, które nie mieszczą się w pokazanych wierszach)' });
  var btnClr = h('button', { type: 'button', class: 'small', text: 'Wyczyść', title: 'Odznacza pozycje; przy aktywnym wyszukiwaniu tylko te pasujące do wyszukiwania' });
  var btnInv = h('button', { type: 'button', class: 'small', text: 'Odwróć' });
  var gnote = def.groupNote ? h('p', { class: 'help note', id: 'grp-nocells-note', role: 'status' }) : null;
  if (gnote) { gnote.hidden = true; UI.grpNote[kind] = gnote; }
  var shell = sectionShell(kind, def, [
    def.help ? h('p', { class: 'help', text: def.help }) : null,
    h('p', { class: 'help', text: 'Nic nie zaznaczono = bez ograniczeń.' }),
    gnote,
    h('div', { class: 'tools' }, search, btnAll, btnClr, btnInv), ul]);

  function visible() {
    var list = opts;
    if (def.dependent) {
      var g = st().sel.grp;
      if (g.length) list = list.filter(function (o) { return g.indexOf(groupOfSpec(o.value)) >= 0; });
    }
    if (query) list = list.filter(function (o) { return o.norm.indexOf(query) >= 0; });
    return list;
  }
  function applyCounts() {
    rows.forEach(function (r, id) {
      if (counts) { var n = counts[id]; r.cnt.textContent = fmt(n); r.li.classList.toggle('zero', n === 0); }
      else { r.cnt.textContent = ''; r.li.classList.remove('zero'); }
    });
  }
  function render() {
    ul.textContent = ''; rows.clear();
    var vis = visible(), sel = new Set(st().sel[def.id]), shown = vis, capped = false;
    if (!def.uncapped && vis.length > CAP) {
      var s1 = vis.filter(function (o) { return sel.has(o.value); }), s2 = vis.filter(function (o) { return !sel.has(o.value); });
      shown = s1.concat(s2.slice(0, Math.max(0, CAP - s1.length))); capped = true;
    }
    /* selected values that are not in the data any more (e.g. after replacing a source) stay visible and removable */
    var gone = query ? [] : st().sel[def.id].filter(function (v) { return !optVals.has(v); });
    gone.forEach(function (v) {
      var gcb = h('input', { type: 'checkbox' }); gcb.checked = true;
      gcb.addEventListener('change', function () { setValue(v, gcb.checked); });
      ul.append(h('li', { class: 'zero' }, h('label', { title: v }, gcb, h('span', { class: 'ol', text: v + ' (brak w danych)' }))));
    });
    shown.forEach(function (o) {
      var cb = h('input', { type: 'checkbox' }); cb.checked = sel.has(o.value);
      var cnt = h('span', { class: 'oc' });
      var li = h('li', null, h('label', { title: o.label }, cb, h('span', { class: 'ol', text: o.label }), cnt));
      cb.addEventListener('change', function () { setValue(o.value, cb.checked); });
      rows.set(o.id, { li: li, cb: cb, cnt: cnt });
      ul.append(li);
    });
    if (!vis.length && !gone.length) ul.append(h('li', { class: 'empty', text: query ? 'Brak pozycji pasujących do wyszukiwania.' : 'Brak pozycji do wyświetlenia.' }));
    if (capped) ul.append(h('li', { class: 'more', text: 'Pokazano ' + shown.length + ' z ' + fmt(vis.length) + ' pozycji — wpisz tekst w wyszukiwarce, aby zawęzić.' }));
    applyCounts();
  }
  function changed() { setBadge(shell.badge, st().sel[def.id].length); onFilterChanged(kind, def.id); }
  function setValue(v, on) {
    var arr = st().sel[def.id], k = arr.indexOf(v);
    if (on && k < 0) arr.push(v); else if (!on && k >= 0) arr.splice(k, 1);
    changed();
  }
  search.addEventListener('input', debounce(function () { query = norm(search.value).trim(); render(); }, 120));
  btnAll.addEventListener('click', function () {
    var arr = st().sel[def.id]; visible().forEach(function (o) { if (arr.indexOf(o.value) < 0) arr.push(o.value); });
    render(); changed();
  });
  btnClr.addEventListener('click', function () {
    if (query) { var vis = new Set(visible().map(function (o) { return o.value; })); st().sel[def.id] = st().sel[def.id].filter(function (v) { return !vis.has(v); }); }
    else st().sel[def.id] = [];
    render(); changed();
  });
  btnInv.addEventListener('click', function () {
    var arr = st().sel[def.id], set = new Set(arr);
    visible().forEach(function (o) { if (set.has(o.value)) set.delete(o.value); else set.add(o.value); });
    st().sel[def.id] = Array.from(set); render(); changed();
  });
  setBadge(shell.badge, st().sel[def.id].length);
  render();
  return {
    el: shell.det,
    setCounts: function (c) { counts = c; applyCounts(); },
    onGroupChange: function () {
      var g = st().sel.grp;
      if (g.length) st().sel.spec = st().sel.spec.filter(function (c) { return g.indexOf(groupOfSpec(c)) >= 0; });
      setBadge(shell.badge, st().sel.spec.length); render();
    }
  };
}

function makeTree(kind, def) {
  var f = KD[kind].fx.f.fn, tree = f.tree, st = function () { return UI.S[kind]; };
  var rows = new Map(), counts = null, query = '';
  var search = h('input', { type: 'search', placeholder: 'Szukaj funkcji…', 'aria-label': 'Szukaj funkcji ochrony zdrowia' });
  var btnClr = h('button', { type: 'button', class: 'small', text: 'Wyczyść' });
  var btnOpen = h('button', { type: 'button', class: 'small', text: 'Rozwiń wszystko' });
  var btnClose = h('button', { type: 'button', class: 'small', text: 'Zwiń wszystko' });
  var host = h('div', { class: 'tree', 'aria-label': def.title });
  var shell = sectionShell(kind, def, [
    def.help ? h('p', { class: 'help', text: def.help }) : null,
    h('p', { class: 'help', text: 'Nic nie zaznaczono = bez ograniczeń.' }),
    h('div', { class: 'tools' }, search, btnClr, btnOpen, btnClose), host]);

  function selSet() { return new Set(st().sel.fn); }
  function ancestorSelected(node, set) {
    for (var p = node.parent; p; p = p.parent) if (set.has(p.code)) return p;
    return null;
  }
  function build(node) {
    var kids = node.children.length > 0;
    var cb = h('input', { type: 'checkbox', 'aria-label': node.name });
    var tg = h('button', { type: 'button', class: 'tg' + (kids ? '' : ' leaf'), 'aria-label': 'Rozwiń lub zwiń', 'aria-expanded': 'false', text: '▸' });
    var cnt = h('span', { class: 'tc' });
    var childBox = h('div', { class: 'tchildren' });
    childBox.hidden = true;
    var row = h('div', { class: 'trow' }, tg,
      h('label', { title: node.code + ' ' + node.name }, cb, h('span', { class: 'tl' }, h('span', { class: 'code', text: node.code }), node.name), cnt));
    var wrap = h('div', { class: 'tnode' }, row, childBox);
    var rec = { node: node, cb: cb, tg: tg, cnt: cnt, childBox: childBox, wrap: wrap, kids: kids };
    rows.set(node.code, rec);
    tg.addEventListener('click', function () { setExpanded(rec, childBox.hidden); });
    cb.addEventListener('change', function () { toggle(node, cb.checked); });
    node.children.forEach(function (c) { childBox.append(build(c)); });
    return wrap;
  }
  function setExpanded(rec, on) { rec.childBox.hidden = !on; rec.tg.textContent = on ? '▾' : '▸'; rec.tg.setAttribute('aria-expanded', on ? 'true' : 'false'); }
  function toggle(node, on) {
    var set = selSet(), code = node.code;
    if (on) {
      Array.from(set).forEach(function (c) { if (c !== code && c.indexOf(code) === 0) set.delete(c); });
      set.add(code);
    } else {
      /* the highest selected ancestor (if any) is split into the branches that stay selected */
      var top = null;
      for (var p = node.parent; p; p = p.parent) if (set.has(p.code)) top = p;
      /* the node itself and everything below it (including exact markers) goes */
      Array.from(set).forEach(function (c) { if (c.indexOf(code) === 0) set.delete(c); });
      if (top) {
        for (var cur = node; cur !== top; cur = cur.parent) {
          var par = cur.parent;
          set.delete(par.code);
          set.add(par.code + FN_EXACT);        /* records tagged with the intermediate code itself stay selected */
          par.children.forEach(function (sib) { if (sib !== cur) set.add(sib.code); });
        }
      }
    }
    st().sel.fn = Array.from(set);
    syncChecks(); changed();
  }
  function syncChecks() {
    var set = selSet(), arr = Array.from(set), memo = new Map();
    function isChecked(node) {
      var v = memo.get(node.code);
      if (v === undefined) {
        v = set.has(node.code) || !!ancestorSelected(node, set) ||
          (node.children.length > 0 && set.has(node.code + FN_EXACT) && node.children.every(isChecked));
        memo.set(node.code, v);
      }
      return v;
    }
    rows.forEach(function (r) {
      var code = r.node.code, checked = isChecked(r.node);
      var partial = !checked && arr.some(function (c) { return c.indexOf(code) === 0; });
      r.cb.checked = checked; r.cb.indeterminate = partial;
    });
  }
  function applyCounts() {
    rows.forEach(function (r) {
      if (counts) { var n = counts[r.node.id]; r.cnt.textContent = fmt(n); r.wrap.classList.toggle('zero', n === 0); }
      else { r.cnt.textContent = ''; r.wrap.classList.remove('zero'); }
    });
  }
  function applySearch() {
    if (!query) { rows.forEach(function (r) { r.wrap.hidden = false; }); return; }
    var match = new Map();
    function m(node) {
      var self = norm(node.name + ' ' + node.code).indexOf(query) >= 0, any = false;
      node.children.forEach(function (c) { if (m(c)) any = true; });
      match.set(node.code, self || any);
      return self || any;
    }
    tree.roots.forEach(m);
    rows.forEach(function (r) {
      var ok = match.get(r.node.code);
      r.wrap.hidden = !ok;
      if (ok && r.kids) setExpanded(r, true);
    });
  }
  function changed() { setBadge(shell.badge, st().sel.fn.length); onFilterChanged(kind, def.id); }
  tree.roots.forEach(function (r) { host.append(build(r)); });
  syncChecks();
  setBadge(shell.badge, st().sel.fn.length);
  search.addEventListener('input', debounce(function () { query = norm(search.value).trim(); applySearch(); }, 120));
  btnClr.addEventListener('click', function () { st().sel.fn = []; syncChecks(); changed(); });
  btnOpen.addEventListener('click', function () { rows.forEach(function (r) { if (r.kids) setExpanded(r, true); }); });
  btnClose.addEventListener('click', function () { rows.forEach(function (r) { if (r.kids) setExpanded(r, false); }); });
  /* expand the branches that hold a selection */
  st().sel.fn.forEach(function (c) { for (var p = (tree.nodes.get(c) || {}).parent; p; p = p.parent) setExpanded(rows.get(p.code), true); });
  return { el: shell.det, setCounts: function (c) { counts = c; applyCounts(); } };
}

/* whole loaded set of a kind: any record with a register entry date / any e-mail (cached on the kind data) */
function hasWpis(kd) {
  if (kd.hasWpis === undefined) { var w = kd.fx.wpis, any = false; for (var i = 0; i < w.length; i++) if (w[i] > 0) { any = true; break; } kd.hasWpis = any; }
  return kd.hasWpis;
}
function noEmailLoaded(kind) {
  var kd = KD[kind];
  if (kind !== 'r' || !kd) return false;
  if (kd.noEmail === undefined) { var f = kd.fx.flags, any = false; for (var i = 0; i < f.length; i++) if (f[i] & 1) { any = true; break; } kd.noEmail = !any; }
  return kd.noEmail;
}

function makeSimple(kind, def) {
  var st = function () { return UI.S[kind]; };
  var body, shell;
  if (def.type === 'search' || def.type === 'text') {
    var key = def.type === 'search' ? 'q' : 'miasto';
    var inp = h('input', { type: 'search', value: st()[key] || '', 'aria-label': def.title, placeholder: def.type === 'search' ? 'np. fragment nazwy lub NIP' : 'np. Kraków' });
    body = [inp];
    shell = sectionShell(kind, def, body);
    var upd = function () { setBadge(shell.badge, st()[key].trim() ? 1 : 0); };
    inp.addEventListener('input', debounce(function () { st()[key] = inp.value; upd(); onFilterChanged(kind, def.id); }, 150));
    upd();
  } else if (def.type === 'date') {
    var di = h('input', { type: 'date', value: st().stanOd || '', 'aria-label': def.title });
    shell = sectionShell(kind, def, [h('p', { class: 'help', text: 'Data ostatniej zmiany wpisu w rejestrze; 2023-11-10 oznacza brak zmian od migracji rejestru.' }), di]);
    var updd = function () { setBadge(shell.badge, st().stanOd ? 1 : 0); };
    di.addEventListener('change', function () { st().stanOd = di.value; updd(); onFilterChanged(kind, def.id); });
    updd();
  } else if (def.type === 'number') {
    if (st()[def.id] > 0 && UI.open[kind][def.id] === undefined) def = Object.assign({}, def, { open: true });
    var ni = h('input', { type: 'number', id: def.id, min: '0', max: '999', step: '1', inputmode: 'numeric', 'aria-label': def.title, placeholder: '0' });
    ni.value = st()[def.id] > 0 ? String(st()[def.id]) : '';
    var chipBtns = (def.chips || []).map(function (n) {
      return h('button', { type: 'button', class: 'small', text: String(n), title: 'Ustaw ' + n, onclick: function () { ni.value = String(n); apply(); } });
    });
    shell = sectionShell(kind, def, [def.help ? h('p', { class: 'help', text: def.help }) : null,
      h('p', { class: 'help', text: 'Puste pole = bez ograniczeń.' }),
      h('div', { class: 'numrow' }, ni, chipBtns, h('button', { type: 'button', class: 'small', text: 'Wyczyść', onclick: function () { ni.value = ''; apply(); } }))]);
    var updn = function () { setBadge(shell.badge, st()[def.id] > 0 ? 1 : 0); };
    var apply = function () {
      var v = Number(ni.value);
      st()[def.id] = (ni.value !== '' && isFinite(v)) ? Math.min(999, Math.max(0, Math.trunc(v))) : 0;
      updn(); onFilterChanged(kind, def.id);
    };
    ni.addEventListener('input', debounce(apply, 250));
    ni.addEventListener('change', apply);
    updn();
  } else if (def.type === 'wpis') {
    if ((st().wpisRel > 0 || st().wpisOd || st().wpisDo) && UI.open[kind][def.id] === undefined) def = Object.assign({}, def, { open: true });
    var kd0 = KD[kind], ref = kd0 ? kd0.refDate : null, avail = !!kd0 && hasWpis(kd0);
    var od = h('input', { type: 'date', 'data-wpis': 'od', 'aria-label': 'Data wpisu od dnia' });
    var dd = h('input', { type: 'date', 'data-wpis': 'do', 'aria-label': 'Data wpisu do dnia' });
    var shown = st().wpisRel > 0;
    od.value = shown ? '' : (st().wpisOd || ''); dd.value = shown ? '' : (st().wpisDo || '');
    var PRESETS = [[1, 'ostatni miesiąc'], [6, '6 miesięcy'], [12, '12 miesięcy']];
    var pbtn = PRESETS.map(function (pr) {
      var b = h('button', { type: 'button', class: 'small', 'data-preset': String(pr[0]), text: pr[1], 'aria-pressed': 'false' });
      b.addEventListener('click', function () {
        var on = st().wpisRel !== pr[0];
        st().wpisRel = on ? pr[0] : 0; st().wpisOd = ''; st().wpisDo = ''; od.value = ''; dd.value = '';
        updw(); onFilterChanged(kind, def.id);
      });
      return b;
    });
    var body = avail ? [
      h('div', { class: 'wpisrow' }, h('label', null, 'od dnia', od), h('label', null, 'do dnia', dd)),
      h('div', { class: 'presets' }, pbtn),
      h('p', { class: 'help', style: 'margin-top:6px', text: 'Liczone od „Stan na dzień” wczytanych danych (' + (ref || '—') + ').' })
    ] : [h('p', { class: 'help note', text: 'Data wpisu jest niedostępna w indeksie w wersji 1 — wczytaj pliki ZIP albo indeks zapisany tą wersją.' }),
      h('div', { class: 'wpisrow' }, h('label', null, 'od dnia', od), h('label', null, 'do dnia', dd)), h('div', { class: 'presets' }, pbtn)];
    if (!avail) { od.disabled = true; dd.disabled = true; pbtn.forEach(function (b) { b.disabled = true; }); }
    shell = sectionShell(kind, def, body);
    var updw = function () {
      var x = st();
      pbtn.forEach(function (b) { b.setAttribute('aria-pressed', x.wpisRel === Number(b.getAttribute('data-preset')) ? 'true' : 'false'); });
      setBadge(shell.badge, (x.wpisRel > 0 || x.wpisOd || x.wpisDo) ? 1 : 0);
    };
    var onDate = function () { st().wpisRel = 0; st().wpisOd = od.value; st().wpisDo = dd.value; updw(); onFilterChanged(kind, def.id); };
    od.addEventListener('change', onDate); dd.addEventListener('change', onDate);
    updw();
  } else { // contact
    var defs = [['email', 'ma e-mail'], ['tel', 'ma telefon'], ['mobile', 'ma telefon komórkowy'], ['www', 'ma stronę www'], ['nip', 'ma NIP']];
    var noMail = noEmailLoaded(kind);
    var boxes = defs.map(function (d) {
      var cb = h('input', { type: 'checkbox' }); cb.checked = !!st().kontakt[d[0]];
      if (d[0] === 'email' && noMail && !cb.checked) cb.disabled = true;
      cb.addEventListener('change', function () { st().kontakt[d[0]] = cb.checked; updc(); onFilterChanged(kind, def.id); });
      var lb = h('label', null, cb, d[1]);
      if (d[0] === 'mobile') lb.setAttribute('title', 'Numer z zakresu sieci komórkowych wg planu numeracji krajowej (wygląda na komórkowy)');
      if (d[0] === 'email' && noMail) lb.setAttribute('title', 'Rejestr praktyk nie zawiera adresów e-mail.');
      if (d[0] === 'email' && noMail) cb.setAttribute('title', 'Rejestr praktyk nie zawiera adresów e-mail.');
      return lb;
    });
    shell = sectionShell(kind, def, [h('p', { class: 'help', text: 'Zaznaczone warunki muszą być spełnione jednocześnie.' }), h('div', { class: 'contact' }, boxes)]);
    var updc = function () { var k = st().kontakt; setBadge(shell.badge, (k.email ? 1 : 0) + (k.tel ? 1 : 0) + (k.mobile ? 1 : 0) + (k.www ? 1 : 0) + (k.nip ? 1 : 0)); };
    updc();
  }
  return { el: shell.det, setCounts: null };
}

function buildPanel(kind) {
  var host = $('fp-' + kind);
  host.textContent = '';
  UI.sections[kind] = {};
  var kd = KD[kind];
  if (!kd) {
    host.append(h('div', { class: 'fp-empty' }, h('strong', { text: 'Filtry pojawią się po wczytaniu danych.' }), h('p', { text: kind === 'p' ? 'Wczytaj plik HEALTHCARE_PROVIDER.zip.' : 'Wczytaj pliki z praktykami zawodowymi (np. PHYSICIAN_PRACTICE.zip, NURSING_PRACTICE.zip).' })));
    return;
  }
  host.append(h('div', { class: 'fp-head' }, h('h2', { text: 'Filtry' }),
    h('div', { class: 'btns' },
      h('button', { type: 'button', class: 'small', id: 'btn-default-' + kind, text: 'Domyślne', title: 'Przywróć domyślne filtry tej zakładki', onclick: function () { UI.S[kind] = defaultState(kind); afterStateReplaced(kind); } }),
      h('button', { type: 'button', class: 'small', id: 'btn-clearall-' + kind, text: 'Wyczyść wszystko', title: 'Usuń wszystkie ograniczenia', onclick: function () { UI.S[kind] = blankState(kind); afterStateReplaced(kind); } }))));
  FDEFS[kind].forEach(function (def) {
    var sec = def.type === 'multi' ? makeMulti(kind, def) : (def.type === 'tree' ? makeTree(kind, def) : makeSimple(kind, def));
    UI.sections[kind][def.id] = sec;
    host.append(sec.el);
  });
}
function afterStateReplaced(kind) {
  buildPanel(kind);
  refresh(kind);
}

function updateCountsFor(kind, id) {
  var sec = UI.sections[kind][id];
  if (!sec || !sec.setCounts || !KD[kind]) return;
  var ctx = getCtx(kind, UI.S[kind]);
  sec.setCounts(facetCounts(kind, ctx, id));
}
function updateAllCounts(kind) {
  if (!KD[kind]) return;
  var ctx = getCtx(kind, UI.S[kind]);
  FDEFS[kind].forEach(function (def) {
    var sec = UI.sections[kind][def.id];
    if (sec && sec.setCounts && sec.el.open) sec.setCounts(facetCounts(kind, ctx, def.id));
  });
}

let refreshTimer = null;
function onFilterChanged(kind, id) {
  if (id === 'grp' && kind === 'p' && UI.sections.p.spec && UI.sections.p.spec.onGroupChange) UI.sections.p.spec.onGroupChange();
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(function () { refresh(kind); }, 0);
}
function refresh(kind) {
  UI.page[kind] = 0;
  if (kind === UI.tab) renderResults(kind);
  updateAllCounts(kind);
  updateGrpNote(kind);
  renderLists();
}
/* A1: podmioty without active komórki have no group, so any selected group hides them - say how many */
function updateGrpNote(kind) {
  var el = UI.grpNote[kind], kd = KD[kind], st = UI.S[kind];
  if (!el || !kd) return;
  var n = 0;
  if (st.sel.grp && st.sel.grp.length) {
    var ctx = getCtx(kind, st), f = kd.fx.f.grp, pg = ctx.passes.grp, fails = ctx.fails;
    if (pg) for (var i = 0; i < kd.fx.n; i++) if (f.off[i] === f.off[i + 1] && fails[i] === 1 && pg[i] === 0) n++;
  }
  el.hidden = n <= 0;
  el.textContent = n > 0 ? 'Podmioty bez aktywnych komórek organizacyjnych (' + fmt(n) + ') są ukryte, gdy zaznaczona jest jakakolwiek grupa. Wyczyść grupy, aby je zobaczyć.' : '';
}

/* ======================================================================
   Results
   ====================================================================== */
/* column set per kind: [title, row key, kind of cell, width: px (fixed) or weight (share of the rest)] */
function tightLayout() { var m = document.getElementById('main-area'); return window.innerWidth < 1420 && window.innerWidth > 1100 && !!m && !m.classList.contains('lists-collapsed'); }
function colsFor(kind) {
  var c = [['Nazwa', 'name', 'wrap2', 4.6], ['E-mail', 'email', 'wrap2', 2.1], ['WWW', 'www', '', 1.2], ['Telefon', 'tel', '', 118], ['NIP', 'nip', 'nip', 92], ['Miejscowość', 'miasto', 'wrap2', 1.9]];
  if (tightLayout()) c.splice(2, 1);   /* UI-1: laptop width with the lists panel open: drop the low-value WWW column so the rest fits */
  if (kind === 'p') { c.push(['Zakłady', 'nz', 'num', 60], ['Komórki', 'nk', 'num', 64]); }
  if (UI.colWpis) c.push(['Data wpisu', 'wpis', '', 88]);
  return c;
}
/* fixed columns keep their pixel width; the rest of the table width is shared by weight */
function sizeCols(table, cols) {
  var wrap = table.parentNode, avail = wrap ? wrap.clientWidth : 0;
  if (!avail) return;
  var total = Math.max(avail, tightLayout() ? 600 : 760), fixed = 0, weight = 0;
  cols.forEach(function (c) { if (c[3] >= 20) fixed += c[3]; else weight += c[3]; });
  var rest = Math.max(0, total - fixed), cg = table.querySelectorAll('col');
  cols.forEach(function (c, i) { cg[i].style.width = (c[3] >= 20 ? c[3] : Math.floor(rest * c[3] / weight)) + 'px'; });
  table.style.width = total + 'px';
}
function rowCell(r, key) {
  if (key === 'miasto') return r.miasto ? (r.woj ? r.miasto + ', ' + r.woj : r.miasto) : (r.woj || null);
  var v = r[key];
  return (v === null || v === undefined || v === '') ? null : v;
}

function setCountEls(sum) {
  var rc = $('results-count');
  rc.textContent = fmt(sum.n); rc.setAttribute('data-count', String(sum.n));
  $('results-unit').textContent = plural(sum.n, 'rekord', 'rekordy', 'rekordów');
  $('cnt-email').textContent = fmt(sum.email); $('cnt-tel').textContent = fmt(sum.tel);
  $('cnt-www').textContent = fmt(sum.www); $('cnt-nip').textContent = fmt(sum.nip);
  $('cnt-mobile').textContent = fmt(sum.mobile || 0);
}
function activeListLabel(kind) {
  var el = $('activelist');
  var l = UI.activeList ? listById(UI.activeList) : null;
  if (!l || l.kind !== kind) { el.textContent = ''; return; }
  var same = stateKey(kind, l.state) === stateKey(kind, UI.S[kind]);
  el.textContent = 'Aktywna lista: ' + l.name + (same ? '' : ' (filtry zmienione — użyj „Nadpisz bieżącymi filtrami”, aby zapisać zmiany)');
}
function renderNotes(kind, ctx) {
  var hn = $('hidden-note'), kd = KD[kind];
  if (!kd || !ctx) { hn.hidden = true; $('r-noemail-note').hidden = true; return; }
  var desc = describeState(kind, UI.S[kind]);
  hn.textContent = 'Ukryto przez filtry: ' + fmt(kd.fx.n - ctx.count) + ' z ' + fmt(kd.fx.n) + (desc && desc !== 'bez filtrów' ? ' · ' + desc : '');
  hn.hidden = false;
  $('r-noemail-note').hidden = !(kind === 'r' && noEmailLoaded('r'));
}
function renderResults(kind) {
  var body = $('res-body'), kd = KD[kind];
  body.textContent = '';
  var btn = $('btn-export-csv'); btn.disabled = !kd || UI.busy;
  activeListLabel(kind);
  if (!kd) {
    renderNotes(kind, null);
    setCountEls({ n: 0, email: 0, tel: 0, www: 0, nip: 0, mobile: 0 });
    body.append(h('div', { class: 'res-empty' }, h('strong', { text: 'Brak danych w tej zakładce' }),
      h('p', { text: kind === 'p' ? 'Przeciągnij plik HEALTHCARE_PROVIDER.zip na stronę albo kliknij „Wczytaj pliki…”.' : 'Przeciągnij pliki ZIP z praktykami zawodowymi (np. PHYSICIAN_PRACTICE.zip, NURSING_PRACTICE.zip, PHYSIOTHERAPY_PRACTICE.zip) albo kliknij „Wczytaj pliki…”.' })));
    return;
  }
  var ctx = getCtx(kind, UI.S[kind]);
  setCountEls(ctx.summary);
  renderNotes(kind, ctx);
  if (ctx.count === 0) {
    body.append(h('div', { class: 'res-empty' }, h('strong', { text: 'Żaden rekord nie spełnia wybranych filtrów' }),
      h('p', { text: 'Poluzuj filtry po lewej stronie albo wyczyść je wszystkie.' }),
      h('button', { type: 'button', text: 'Wyczyść wszystkie filtry', onclick: function () { UI.S[kind] = blankState(kind); afterStateReplaced(kind); } })));
    return;
  }
  var per = 100, pages = Math.max(1, Math.ceil(ctx.count / per));
  var page = Math.max(0, Math.min(UI.page[kind], pages - 1)); UI.page[kind] = page;
  var rows = pageRows(kind, ctx, page * per, per);
  var cols = colsFor(kind), tbody = h('tbody');
  rows.forEach(function (r) {
    var tr = h('tr', { tabindex: '0', role: 'button', 'data-i': String(r.i), 'aria-label': 'Otwórz kartę rekordu: ' + (r.name || 'rekord bez nazwy') });
    cols.forEach(function (c) {
      var v = rowCell(r, c[1]);
      var td = h('td', { class: (c[2] ? c[2] + ' ' : '') + (v === null ? 'none' : '') });
      var txt = v === null ? '—' : String(v);
      if (c[2] === 'wrap2') td.append(h('div', { text: txt })); else td.textContent = txt;
      if (v !== null && c[2] !== 'num') td.setAttribute('title', txt);
      tr.append(td);
    });
    tbody.append(tr);
  });
  var table = h('table', { class: 'res', 'aria-label': 'Wyniki (posortowane po nazwie); wiersz otwiera kartę rekordu' },
    h('colgroup', null, cols.map(function () { return h('col'); })),
    h('thead', null, h('tr', null, cols.map(function (c) { return h('th', { scope: 'col', class: c[2] === 'num' ? 'num' : null, text: c[0] }); }))), tbody);
  var tw = h('div', { class: 'tablewrap' }, table);
  body.append(tw);
  sizeCols(table, cols);
  var go = function (p) { UI.page[kind] = Math.max(0, Math.min(pages - 1, p)); renderResults(kind); };
  var pin = h('input', { type: 'text', inputmode: 'numeric', value: String(page + 1), 'aria-label': 'Numer strony' });
  pin.addEventListener('keydown', function (e) { if (e.key === 'Enter') { var v = parseInt(pin.value, 10); if (!isNaN(v)) go(v - 1); } });
  body.append(h('div', { class: 'pager' },
    h('button', { type: 'button', class: 'small', text: '« Pierwsza', disabled: page === 0, onclick: function () { go(0); } }),
    h('button', { type: 'button', class: 'small', text: '‹ Poprzednia', disabled: page === 0, onclick: function () { go(page - 1); } }),
    h('span', null, 'Strona '), pin, h('span', { text: ' z ' + fmt(pages) + ' · wiersze ' + fmt(page * per + 1) + '–' + fmt(Math.min(ctx.count, (page + 1) * per)) + ' z ' + fmt(ctx.count) }),
    h('button', { type: 'button', class: 'small', text: 'Następna ›', disabled: page >= pages - 1, onclick: function () { go(page + 1); } }),
    h('button', { type: 'button', class: 'small', text: 'Ostatnia »', disabled: page >= pages - 1, onclick: function () { go(pages - 1); } })));
}

/* ======================================================================
   Tabs
   ====================================================================== */
function setTab(kind) {
  UI.tab = kind;
  ['p', 'r'].forEach(function (k) {
    var t = $('tab-' + k);
    t.setAttribute('aria-selected', k === kind ? 'true' : 'false');
    t.tabIndex = k === kind ? 0 : -1;
    $('fp-' + k).hidden = k !== kind;
  });
  renderResults(kind);
  updateAllCounts(kind);
  updateGrpNote(kind);
}
function renderTabCounts() {
  ['p', 'r'].forEach(function (k) { $('tc-' + k).textContent = KD[k] ? fmt(KD[k].fx.n) : ''; });
}

/* ======================================================================
   Lists sidebar
   ====================================================================== */
const NEEDS_WPIS = 'wymaga danych z ZIP lub indeksu v2';
function isSeed(l) { return typeof l.id === 'string' && l.id.indexOf('seed-') === 0; }
/* a list restricted by entry date cannot be counted when the loaded data (v1 index) has no entry dates */
function listNeedsWpis(l) {
  var kd = KD[l.kind], s = l.state || {};
  return !!kd && !hasWpis(kd) && (Number(s.wpisRel) > 0 || DATE_RE.test(String(s.wpisOd || '')) || DATE_RE.test(String(s.wpisDo || '')));
}
function listItem(l) {
  var c = countState(l.kind, l.state), needs = listNeedsWpis(l);
  return h('li', { class: 'lst' + (UI.activeList === l.id ? ' active' : ''), 'data-list-id': l.id },
    h('div', { class: 'ln', text: l.name }),
    h('div', { class: 'lk' }, h('span', { class: 'kb', text: KIND_LABEL[l.kind] }), h('span', null, 'wyniki: ', h('span', { class: 'lc', text: c === null ? '— (brak danych)' : fmt(c) }))),
    needs ? h('div', { class: 'lw', text: NEEDS_WPIS }) : null,
    h('div', { class: 'ld', text: (l.note ? l.note + ' — ' : '') + describeState(l.kind, l.state) }),
    h('div', { class: 'lb' },
      h('button', { type: 'button', class: 'small primary', 'data-act': 'load', disabled: UI.busy, text: 'Wczytaj', onclick: function () { loadList(l); } }),
      h('button', { type: 'button', class: 'small', 'data-act': 'csv', disabled: UI.busy, text: 'Eksport CSV', onclick: function () { openExportDialog({ kind: l.kind, state: l.state, name: l.name, listId: l.id }); } })),
    h('div', { class: 'lm' },
      h('button', { type: 'button', class: 'link', 'data-act': 'overwrite', disabled: UI.busy, text: 'Nadpisz bieżącymi filtrami', onclick: function () { overwriteList(l); } }),
      h('button', { type: 'button', class: 'link', 'data-act': 'rename', disabled: UI.busy, text: 'Zmień nazwę', onclick: function () { renameList(l); } }),
      h('button', { type: 'button', class: 'link', 'data-act': 'dup', disabled: UI.busy, text: 'Duplikuj', onclick: function () { dupList(l); } }),
      h('button', { type: 'button', class: 'link', 'data-act': 'del', disabled: UI.busy, text: 'Usuń', onclick: function () { deleteList(l); } })));
}
function renderLists() {
  var ul = $('lists-ul');
  ul.textContent = '';
  var lt = $('btn-lists-toggle');
  if ($('main-area').classList.contains('lists-collapsed')) lt.textContent = '‹ Listy leadów (' + L.lists.length + ')';
  $('storage-note').hidden = L.storageOk;
  $('lists-storage-badge').hidden = L.storageOk;
  var seeds = L.lists.filter(isSeed), mine = L.lists.filter(function (l) { return !isSeed(l); });
  if (!L.lists.length) ul.append(h('li', { class: 'lists-empty', text: 'Brak zapisanych list. Ustaw filtry i kliknij „Zapisz jako listę…”.' }));
  var add = function (l) { try { ul.append(listItem(l)); } catch (e) { /* one damaged list must never take the whole sidebar (and the start-up) down */ } };
  if (seeds.length) {
    ul.append(h('li', { class: 'lgroup', role: 'presentation', text: 'Gotowe segmenty' }));
    seeds.forEach(add);
    ul.append(h('li', { class: 'lgroup', role: 'presentation', text: 'Moje listy' }));
    if (!mine.length) ul.append(h('li', { class: 'lists-empty', text: 'Brak własnych list. Ustaw filtry i kliknij „Zapisz jako listę…”.' }));
  }
  mine.forEach(add);
}
function loadList(l) {
  UI.activeList = l.id;
  UI.S[l.kind] = cloneState(normState(l.kind, l.state));
  UI.page[l.kind] = 0;
  buildPanel(l.kind);
  setTab(l.kind);
  refresh(l.kind);
}
const NOT_PERSISTED = 'Zapisano tylko w tej karcie — listy znikną po zamknięciu strony. Użyj „Eksportuj listy do pliku”.';
/* A18: never say "saved" when the browser refused to store the lists */
function savedToast(msg) { toast(L.lastOk ? msg : NOT_PERSISTED, L.lastOk ? undefined : 8000); }
async function saveCurrentAsList() {
  var kind = UI.tab;
  var r = await askText({ title: 'Zapisz jako listę', label: 'Nazwa listy', value: '', note: '', info: KIND_LABEL[kind] + ' · ' + describeState(kind, UI.S[kind]),
    check: function (v) { return nameTaken(v) ? 'Lista o nazwie „' + v + '” już istnieje — wybierz inną nazwę.' : null; } });
  if (!r) return null;
  var l = addList(r.text, kind, cloneState(UI.S[kind]), r.note);
  UI.activeList = l.id;
  renderLists(); activeListLabel(kind);
  savedToast('Zapisano listę „' + l.name + '”.');
  return l;
}
async function overwriteList(l) {
  var kind = UI.tab;
  var msg = 'Zastąpić filtry listy „' + l.name + '” bieżącymi filtrami z zakładki „' + KIND_LABEL[kind] + '”?' + (kind !== l.kind ? ' Rodzaj listy zmieni się na „' + KIND_LABEL[kind] + '”.' : '');
  if (!(await confirmBox('Nadpisz listę', msg, 'Nadpisz'))) return;
  l.kind = kind; l.state = cloneState(UI.S[kind]); l.updated = new Date().toISOString();
  lsWrite(); UI.activeList = l.id; renderLists(); activeListLabel(kind);
  savedToast('Zaktualizowano listę „' + l.name + '”.');
}
async function renameList(l) {
  var r = await askText({ title: 'Zmień nazwę listy', label: 'Nowa nazwa', value: l.name, ok: 'Zmień',
    check: function (v) { return nameTaken(v, l.id) ? 'Lista o nazwie „' + v + '” już istnieje — wybierz inną nazwę.' : null; } });
  if (!r) return;
  l.name = r.text; l.updated = new Date().toISOString(); lsWrite(); renderLists(); activeListLabel(UI.tab);
  if (!L.lastOk) savedToast('');
}
function dupList(l) {
  var nm = l.name + ' (kopia)', k = 2;
  while (nameTaken(nm)) nm = l.name + ' (kopia ' + (k++) + ')';
  var c = addList(nm, l.kind, cloneState(l.state), l.note);
  renderLists();
  savedToast('Utworzono kopię: „' + c.name + '”.');
}
async function deleteList(l) {
  if (!(await confirmBox('Usuń listę', 'Na pewno usunąć listę „' + l.name + '”? Tej operacji nie można cofnąć.', 'Usuń', true))) return;
  L.lists = L.lists.filter(function (x) { return x.id !== l.id; });
  if (UI.activeList === l.id) UI.activeList = null;
  lsWrite(); renderLists(); activeListLabel(UI.tab);
}
function exportListsFile() {
  var blob = new Blob([JSON.stringify({ format: 'rpwdl-lead-lists', version: 1, exportedAt: new Date().toISOString(), lists: L.lists }, null, 1)], { type: 'application/json' });
  downloadBlob(blob, 'rpwdl-listy-' + todayISO() + '.json');
}
/* a name no other list uses: "Name", "Name (2)", "Name (3)" ... (case-insensitive) */
function uniqueName(name, ignoreId) {
  var nm = name, k = 2;
  while (nameTaken(nm, ignoreId)) nm = name.slice(0, 110) + ' (' + (k++) + ')';
  return nm;
}
function escRe(t) { return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
async function importListsFile(file) {
  try {
    if (file.size > 20 * 1024 * 1024) throw new Error('size');
    var d = JSON.parse(await file.text());
    if (!d || d.format !== 'rpwdl-lead-lists' || !Array.isArray(d.lists)) throw new Error('format');
    var rep = 0, added = 0, dup = 0, over = 0;
    cleanLists(d.lists).forEach(function (item) {
      var now = new Date().toISOString(), key = stateKey(item.kind, item.state);
      item.updated = item.updated || now;
      var k = L.lists.findIndex(function (y) { return y.id === item.id; });
      if (k >= 0) {
        var cur = L.lists[k];
        /* re-importing the same file: same list (possibly renamed "Name (2)" by an earlier import) -> nothing to do */
        var sameName = cur.name === item.name || new RegExp('^' + escRe(item.name) + ' \\(\\d+\\)$').test(cur.name);
        if (cur.kind === item.kind && stateKey(cur.kind, cur.state) === key && sameName) { dup++; return; }
        item.name = uniqueName(item.name, item.id);
        L.lists[k] = item; rep++; return;
      }
      /* the same list exported from another browser has another id: skip it when name, kind and filters are identical */
      var twin = L.lists.some(function (y) { return y.kind === item.kind && y.name === item.name && stateKey(y.kind, y.state) === key; });
      if (twin) { dup++; return; }
      if (L.lists.length >= MAX_LISTS) { over++; return; }
      item.name = uniqueName(item.name, null);
      L.lists.push(item); added++;
    });
    lsWrite(); renderLists();
    var parts = [];
    if (rep) parts.push('zastąpiono ' + rep);
    if (added) parts.push('dodano ' + added);
    if (dup) parts.push('pominięto duplikaty ' + dup);
    if (over) parts.push('pominięto ponad limit ' + MAX_LISTS + ': ' + over);
    var msg = 'Zaimportowano: ' + (parts.length ? parts.join(', ') : 'brak zmian') + '.';
    toast(L.lastOk ? msg : msg + ' ' + NOT_PERSISTED, L.lastOk ? 6000 : 9000);
  } catch (e) {
    addMessage('Nie udało się zaimportować list: plik nie wygląda na eksport list z tego narzędzia.', true);
    $('import-details').open = true;
  }
}

/* ======================================================================
   CSV export dialog
   ====================================================================== */
function openExportDialog(ctxIn) {
  var kind = ctxIn.kind, state = cloneState(normState(kind, ctxIn.state || UI.S[kind]));
  var name = ctxIn.name || ('Eksport — ' + KIND_LABEL[kind]);
  if (!KD[kind]) { toast('Brak danych do wyeksportowania.'); return Promise.resolve(); }
  var prefs = L.exportPrefs || {};
  var fromList = !!ctxIn.listId;
  return openDialog(function (dlg, close) {
    UI.closeExport = function () { UI.closeExport = null; if (dlg.open) close(null); };
    dlg.addEventListener('close', function () { UI.closeExport = null; });
    var extraBoxes = EXTRAS.filter(function (e) { return !e.only || e.only === kind; }).map(function (e) {
      var cb = h('input', { type: 'checkbox', 'data-extra': e.id }); cb.checked = (prefs.extras || []).indexOf(e.id) >= 0;
      return h('label', { class: 'chk' }, cb, e.label);
    });
    var others = L.lists.filter(function (l) { return ctxIn.listId ? l.id !== ctxIn.listId : true; });
    var exBoxes = others.map(function (l) {
      /* a list whose register is not loaded has no NIPs to skip - say so instead of silently doing nothing */
      var noData = !KD[l.kind];
      var cb = h('input', { type: 'checkbox', 'data-exclude': l.id, disabled: noData });
      return h('label', { class: 'chk' + (noData ? ' dim' : '') }, cb, l.name + ' (' + KIND_LABEL[l.kind] + ')' + (noData ? ' — brak wczytanych danych, wykluczenie nie zadziała' : ''));
    });
    var dedupe = h('input', { type: 'checkbox', id: 'ex-dedupe' }); dedupe.checked = prefs.dedupe !== false;
    var bom = h('input', { type: 'checkbox', id: 'ex-bom' }); bom.checked = prefs.bom !== false;
    var sep = h('select', { id: 'ex-sep' }, h('option', { value: ';', text: 'średnik ;  (polski Excel)' }), h('option', { value: ',', text: 'przecinek ,' }));
    sep.value = prefs.separator === ',' ? ',' : ';';
    var preview = h('div', { class: 'preview', role: 'status' });
    /* A14 / A3 / A7: short hints, each in its own element (hidden when it does not apply) */
    var HINT_IDS = ['exp-hint-date', 'exp-hint-jdg', 'exp-hint-addr', 'exp-hint-cap', 'exp-hint-noemail', 'exp-hint-savelist'];
    var hintEl = {};
    HINT_IDS.forEach(function (id) { hintEl[id] = h('p', { class: 'muted', id: id }); hintEl[id].hidden = true; });
    var hints = h('div', { class: 'exp-hints' }, HINT_IDS.map(function (id) { return hintEl[id]; }));
    function setHint(id, text) { hintEl[id].textContent = text || ''; hintEl[id].hidden = !text; }
    var form = h('form', { method: 'dialog' },
      h('h2', { text: 'Eksport CSV' }),
      h('p', { class: 'muted', text: name + ' — ' + KIND_LABEL[kind] }),
      h('fieldset', null, h('legend', { text: 'Kolumny' }),
        h('p', { class: 'muted', text: 'Zawsze: Nazwa, E-mail, Strona WWW, Telefon, NIP.' }),
        h('div', { class: 'grid2' }, extraBoxes)),
      h('fieldset', null, h('legend', { text: 'Opcje' }),
        h('label', { class: 'chk' }, dedupe, 'Usuń duplikaty po NIP (zostaje rekord z największą liczbą danych kontaktowych)'),
        others.length ? h('div', { class: 'row' }, h('span', { class: 'muted', text: 'Pomiń NIP-y, które są na listach:' }), h('div', { class: 'exlists' }, exBoxes)) : null,
        h('div', { class: 'row' }, h('label', { for: 'ex-sep', text: 'Separator' }), sep),
        h('label', { class: 'chk' }, bom, 'Zapisz z BOM UTF-8 (polskie znaki poprawnie w Excelu)'),
        h('p', { class: 'muted', text: 'Komórki zaczynające się od = + - @ dostają na początku apostrof (ochrona przed formułami w Excelu). Dotyczy to też numerów telefonu zaczynających się od „+”.' })),
      hints,
      h('div', { class: 'actions' }, preview,
        h('button', { type: 'button', text: 'Anuluj', onclick: function () { close(null); } }),
        h('button', { type: 'submit', id: 'ex-download', class: 'primary', text: 'Pobierz CSV' })));
    function options() {
      return {
        kind: kind, state: state, dedupe: dedupe.checked, bom: bom.checked, separator: sep.value,
        extras: Array.from(dlg.querySelectorAll('[data-extra]')).filter(function (c) { return c.checked; }).map(function (c) { return c.getAttribute('data-extra'); }),
        excludeLists: Array.from(dlg.querySelectorAll('[data-exclude]')).filter(function (c) { return c.checked; }).map(function (c) { return c.getAttribute('data-exclude'); })
      };
    }
    var upd = function () {
      var o = options();
      var total = getCtx(kind, state).count, n = exportCount(kind, state, o);
      var info = exportHintInfo(kind, state, o), di = dataInfo(), has = function (id) { return o.extras.indexOf(id) >= 0; };
      setHint('exp-hint-date', di.oldest ? 'Dane z rejestru: stan na ' + di.oldest + ' (' + di.sources + ' ' + plural(di.sources, 'źródło', 'źródła', 'źródeł') + ')' + (di.stale ? ' — dane starsze niż 30 dni, pobierz świeże pliki ZIP z rejestru.' : '') : '');
      setHint('exp-hint-jdg', info.jdg > 0 ? 'W tym ' + fmt(info.jdg) + ' osób fizycznych (działalność gospodarcza osoby fizycznej, także „bez celu osiągania zysku”).' : '');
      setHint('exp-hint-addr', info.jdg > 0 && (has('ulica') || has('kod')) ? 'Dla osób fizycznych ulica i kod pocztowy mogą być adresem domowym.' : '');
      setHint('exp-hint-cap', has('emails') || has('phones') ? 'Inne e-maile / Inne telefony: maksymalnie 10 wartości na wpis (do 20 po scaleniu duplikatów NIP).' : '');
      setHint('exp-hint-noemail', info.rows > 0 && info.withEmail === 0 ? 'W eksportowanej selekcji nie ma adresów e-mail.' : '');
      setHint('exp-hint-savelist', !fromList ? 'Chcesz powtórzyć ten eksport albo wykluczać obsłużone NIP-y? Najpierw zapisz filtry jako listę.' : '');
      preview.textContent = 'Do pliku trafi: ' + fmtRecords(n) + (n !== total ? ' (z ' + fmt(total) + ' po filtrach — po wykluczeniach i usunięciu duplikatów).' : '.');
    };
    form.addEventListener('change', upd);
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var o = options();
      var csv;
      try { csv = exportCsvString(o); } catch (e) { toast(errText(e)); return; }
      L.exportPrefs = { extras: o.extras, dedupe: o.dedupe, bom: o.bom, separator: o.separator }; lsWrite();
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), safeFileName(name) + '_' + todayISO() + '.csv');
      close(true);
      toast('Pobrano plik CSV.');
    });
    dlg.append(form);
    upd();
  });
}

/* ======================================================================
   Import UI
   ====================================================================== */
function createJob(file) {
  var bar = h('progress', { max: '100', value: '0', 'aria-label': 'Postęp: ' + file.name });
  var name = h('div', { class: 'jn', text: file.name });
  var meta = h('div', { class: 'jm', text: 'Czeka w kolejce…' });
  var st = h('div', { class: 'st' });
  var li = h('li', null, name, bar, meta, st);
  var job = {
    file: file, li: li, records: 0, total: 0, counter: { bytes: 0 }, label: '',
    setSource: function (def) { job.label = def.label; name.textContent = file.name + ' → ' + def.label; },
    progress: function () {
      var pct = job.total ? Math.min(100, (job.counter.bytes / job.total) * 100) : 0;
      bar.value = pct;
      meta.textContent = fmtBytes(job.counter.bytes) + ' / ' + fmtBytes(job.total) + ' · ' + fmtRecords(job.records);
      st.textContent = 'wczytywanie… ' + pct.toFixed(0) + '%';
    },
    start: function () { st.textContent = 'wczytywanie…'; meta.textContent = 'Rozpoznawanie pliku…'; },
    ok: function (msg) { bar.value = 100; li.classList.add('done'); st.textContent = msg; },
    fail: function (msg) { li.classList.add('err'); meta.textContent = ''; bar.hidden = true; st.textContent = msg; st.setAttribute('role', 'alert'); }
  };
  return job;
}

/* browser-level failures (out of memory, broken deflate stream ...) arrive with English messages: say it in Polish */
function errText(e) {
  if (e instanceof UserError) return e.message;
  var m = (e && e.message) ? String(e.message) : String(e);
  if (e instanceof RangeError || /string length|allocation|out of memory/i.test(m)) return 'Nie udało się odczytać pliku — jest zbyt duży albo uszkodzony (zabrakło pamięci).';
  if (e instanceof TypeError) return 'Nie udało się odczytać pliku — dane są uszkodzone albo nie da się ich rozpakować (' + m.slice(0, 160) + ').';
  return 'Nie udało się odczytać pliku (nieoczekiwany błąd: ' + m.slice(0, 160) + ').';
}

let ingestChain = Promise.resolve();
function ingest(files) {
  var list = Array.from(files || []);
  var p = ingestChain.then(function () { return doIngest(list); });
  ingestChain = p.catch(function () {});
  return p;
}
function setBusy(on) {
  UI.busy = on;
  document.body.setAttribute('data-busy', on ? '1' : '0');
  ['btn-pick', 'btn-clear', 'btn-save-index', 'btn-export-csv', 'btn-save-list'].forEach(function (id) { $(id).disabled = on || (id === 'btn-export-csv' && !KD[UI.tab]); });
  document.querySelectorAll('button[data-act]').forEach(function (b) { b.disabled = on; });
  $('filters').inert = on;                       // A17: no filter changes while data is being replaced
  if (on && UI.closeExport) UI.closeExport();    // A17: an open export dialog would show stale counts
  if (on) closeCard();                           // the card would describe a record that may be replaced
  document.querySelectorAll('#sources-table button').forEach(function (b) { b.disabled = on; });
}
async function doIngest(files) {
  var results = [];
  if (!files.length) return results;
  var todayVal = DATE_RE.test($('today-input').value) ? $('today-input').value : todayISO();
  var hadData = store.sources.size > 0;
  setBusy(true);
  DATA_LOCK.ingest = true;
  $('import-details').open = true;
  $('messages').textContent = '';
  var pl = $('progress-list'); pl.textContent = '';
  var jobs = files.map(function (f) { var j = createJob(f); pl.append(j.li); return j; });
  var touched = new Set(), batchTotal = 0, batchBad = 0, warned = 0, fromIndex = false;
  for (var i = 0; i < files.length; i++) {
    var file = files[i], job = jobs[i];
    try {
      job.start();
      var type = await sniff(file);
      var added = [];
      if (type === 'zip') {
        added.push(await ingestZip(file, todayVal, job));
      } else if (type === 'array') {
        var def = srcFromName(file.name);
        if (!def) throw new UserError('Nie wiem, z jakiego rejestru jest ten plik JSON (oczekuję nazwy Wpisy_Rpm.json, Wpisy_Rpz.json itd.).');
        job.setSource(def);
        added.push(await ingestRaw(file, def, todayVal, job));
      } else if (type === 'object' && /^Wpisy_/i.test(baseName(file.name))) {
        throw new UserError('Oczekiwano tablicy rekordów (JSON zaczynający się od „[”), a plik zawiera pojedynczy obiekt.');
      } else if (type === 'gzip' || type === 'object') {
        var ix = await ingestIndex(file, job, type === 'gzip');
        added = ix.sources;
        if (!hadData && ix.today && DATE_RE.test(ix.today)) $('today-input').value = ix.today;
        fromIndex = true;
        if (ix.bad) { batchBad += ix.bad; addMessage('Indeks: pominięto nieczytelne rekordy (liczba: ' + fmt(ix.bad) + ').', true); }
      } else if (file.size === 0) {
        throw new UserError('Plik jest pusty.');
      } else if (/\.zip$/i.test(file.name)) {
        throw new UserError('To nie jest poprawne archiwum ZIP.');
      } else {
        throw new UserError('Nie rozpoznano typu pliku „' + file.name + '”. Wczytaj paczkę ZIP z RPWDL, plik Wpisy_*.json albo zapisany indeks.');
      }
      var total = 0;
      added.forEach(function (s) {
        var rw = replaceWarning(s); if (rw) { addMessage(rw, true); warned++; }
        addSource(s); touched.add(s.kind); total += s.count;
        if (s.bad) { batchBad += s.bad; addMessage('Plik ' + file.name + ': pominięto nieczytelne lub nierozpoznane rekordy (liczba: ' + fmt(s.bad) + ').', true); }
      });
      batchTotal += total;
      job.records = total; job.progress();
      job.ok('gotowe — ' + fmtRecords(total) + (added.length === 1 ? ' (' + added[0].label + ')' : ''));
      results.push({ file: file.name, ok: true, sources: added.map(function (s) { return { id: s.id, records: s.count }; }) });
    } catch (e) {
      var msg = errText(e);
      job.fail(msg);          /* A15d: the error is shown once, in the progress card */
      results.push({ file: file.name, ok: false, error: msg });
    }
  }
  try { touched.forEach(rebuild); }
  catch (e) { addMessage('Nie udało się zbudować filtrów z wczytanych danych: ' + errText(e), true); }
  finally { DATA_LOCK.ingest = false; setBusy(false); }
  UI.lastBad = batchBad; UI.warned = warned;
  afterDataChange(touched);
  var allOk = results.length && results.every(function (r) { return r.ok; });
  if (allOk && canCollapseImport()) { UI.importCollapsed = true; $('import-details').open = false; }
  if (allOk) {
    toast('Wczytano ' + fmtRecords(batchTotal), 3000);
    if (!fromIndex && store.sources.size === SOURCES.length) maybeIndexHint();
  }
  return results;
}
/* A8: the panel stays open while something needs the owner's eye (skipped records, replace warning, missing sources) */
function canCollapseImport() { return !UI.lastBad && !UI.warned && store.sources.size >= SOURCES.length; }
/* A10: one-time hint after the first full load */
function maybeIndexHint() {
  if (uiPrefs().indexHintShown) return;
  setUiPref('indexHintShown', true);
  $('index-hint').hidden = false;
}
/* A7: where the data comes from and how old it is */
function renderDataInfo() {
  var di = dataInfo(), el = $('data-date'), b = $('stale-banner');
  if (!di.oldest) { el.textContent = 'Dane z rejestru: brak wczytanych danych'; b.hidden = true; return; }
  el.textContent = 'Dane z rejestru: stan na ' + di.oldest + ' (' + di.sources + ' ' + plural(di.sources, 'źródło', 'źródła', 'źródeł') + ')';
  b.hidden = !di.stale;
  b.textContent = di.stale ? 'Dane starsze niż ' + di.ageDays + ' dni — pobierz świeże pliki ZIP z rejestru.' : '';
}
function afterDataChange(kinds) {
  renderSources(); renderTabCounts();
  var ks = kinds ? Array.from(kinds) : ['p', 'r'];
  ks.forEach(function (k) { buildPanel(k); });
  /* nothing in the selected tab but data in the other one: show the data */
  if (!KD[UI.tab]) { var alt = UI.tab === 'p' ? 'r' : 'p'; if (KD[alt]) UI.tab = alt; }
  setTab(UI.tab);
  ['p', 'r'].forEach(function (k) { if (k !== UI.tab && ks.indexOf(k) >= 0) updateAllCounts(k); });
  renderLists();
  checkTodayNote();
  renderDataInfo();
  if (store.sources.size && !UI.importCollapsed && !UI.busy && canCollapseImport()) { UI.importCollapsed = true; $('import-details').open = false; }
}
function renderSources() {
  var tb = $('sources-table').querySelector('tbody');
  tb.textContent = '';
  var n = 0;
  SOURCES.forEach(function (s) {
    var src = store.sources.get(s.id);
    if (!src) return;
    n++;
    tb.append(h('tr', null, h('td', { text: s.label }), h('td', { text: src.file || '' }),
      h('td', { class: 'num', text: fmt(src.count) }), h('td', { text: src.reportDate || '—' }),
      h('td', null, h('button', { type: 'button', class: 'small', text: 'Usuń', 'aria-label': 'Usuń źródło ' + s.label, disabled: UI.busy, onclick: function () { removeSource(s.id); } }))));
  });
  $('sources-table').hidden = n === 0;
  var b = $('import-badge'), bad = 0, total = SOURCES.length;
  store.sources.forEach(function (src) { bad += src.bad || 0; });
  var txt = n > 0 && n < total ? n + ' z ' + total + ' źródeł — brakuje ' + (total - n) : n + ' ' + plural(n, 'źródło', 'źródła', 'źródeł');
  if (bad > 0) txt += ' · pominięto ' + fmt(bad) + ' ' + plural(bad, 'rekord', 'rekordy', 'rekordów');
  b.textContent = txt; b.classList.toggle('zero', n === 0); b.classList.toggle('warn', n > 0 && (n < total || bad > 0));
  var missing = SOURCES.filter(function (s) { return !store.sources.has(s.id); }).map(function (s) { return s.label; });
  $('missing-hint').textContent = n && missing.length ? 'Jeszcze niewczytane: ' + missing.join(', ') + '.' : '';
}
async function removeSource(id) {
  var s = SRC_BY_ID[id], src = store.sources.get(id);
  if (UI.busy || !src) return;
  if (!(await confirmBox('Usuń źródło', 'Usunąć wczytane dane: ' + s.label + ' (' + fmtRecords(src.count) + ')? Aby ich znów użyć, trzeba będzie wczytać plik jeszcze raz.', 'Usuń', true))) return;
  if (UI.busy || !store.sources.has(id)) return;
  store.sources.delete(id);
  rebuild(s.kind);
  afterDataChange(new Set([s.kind]));
}
function clearAllData() {
  store.sources.clear();
  rebuild('p'); rebuild('r');
  afterDataChange(new Set(['p', 'r']));
}
function checkTodayNote() {
  var v = $('today-input').value, differs = false;
  store.sources.forEach(function (s) { if (s.today && s.today !== v) differs = true; });
  $('today-note').hidden = !differs;
}

/* runs behind any ingest in progress, so the two never overlap */
function saveIndexUI() {
  var p = ingestChain.then(doSaveIndex);
  ingestChain = p.catch(function () {});
  return p;
}
async function doSaveIndex() {
  if (!store.sources.size) { addMessage('Nie ma czego zapisać — najpierw wczytaj dane.', true); $('import-details').open = true; return; }
  setBusy(true);
  var btn = $('btn-save-index'), label = btn.textContent;
  btn.textContent = 'Zapisywanie…';
  try {
    /* A10: progress goes on the button; the import panel is never opened for a successful save */
    var blob = await buildIndexBlob(true, function (d, t, msg) { btn.textContent = msg ? msg : 'Zapisywanie… ' + (t ? Math.min(100, Math.round(d / t * 100)) + '%' : ''); });
    var metas = sourcesMeta(), fname = 'rpwdl-index-' + ((metas.length && metas[0].today) || todayISO()) + '.json.gz';
    downloadBlob(blob, fname);
    toast('Zapisano ' + fname + ' (' + fmtBytes(blob.size) + ') w folderze pobrań przeglądarki. Następnym razem przeciągnij ten jeden plik zamiast plików ZIP. Plik zawiera dane kontaktowe, także osób fizycznych — przechowuj go ostrożnie.', 14000);
    $('index-hint').hidden = true;
  } catch (e) {
    var em = 'Nie udało się zapisać indeksu: ' + (e instanceof UserError ? e.message : errText(e));
    addMessage(em, true); $('import-details').open = true; toast(em, 8000);
  }
  btn.textContent = label;
  setBusy(false);
}

/* ======================================================================
   Record card (SPEC V2.5): everything the register holds for one record.
   All data goes in through textContent; no links, no network; nothing about the record is stored.
   ====================================================================== */
const MARK_LABEL = { kom: 'komórkowy', stac: 'stacjonarny', inny: 'inny' };
const ADDR_LABEL = ['Miejsce udzielania świadczeń', 'Miejsce wezwania', 'W zakładzie leczniczym', 'Przechowywanie dokumentacji'];
const CARD = { kind: null, i: null, opener: null };
const CHUNK = 250;

function cmark(text, cls) { return h('span', { class: 'rc-mark' + (cls ? ' ' + cls : ''), text: text }); }
function copyBtn(v, what) {
  return h('button', { type: 'button', class: 'card-copy small', 'data-copy': v, 'aria-label': 'Kopiuj ' + (what || '') + ': ' + v, text: 'Kopiuj' });
}
function crow(label, value, copy) {
  var vv = h('div', { class: 'rv' });
  if (value && value.nodeType) vv.append(value); else vv.textContent = value === null || value === undefined ? '' : String(value);
  if (copy) vv.append(copyBtn(copy, label));
  return h('div', { class: 'rc-row' }, h('div', { class: 'rl', text: label }), vv);
}
function csec(title, nodes) {
  var sec = h('section', { class: 'rc-sec' }, h('h3', { text: title }));
  (nodes || []).forEach(function (n) { if (n) sec.append(n); });
  return sec;
}
/* a raw phone string, its parsed dialable numbers with class markers, or "nie do wybrania" */
function phoneNode(raw, withCopy) {
  var nums = parsePhone(raw), sp = h('span', null, raw);
  if (!nums.length) { sp.append(cmark('nie do wybrania', 'warn')); }
  else if (nums.length === 1 && nums[0].n === raw) { sp.append(cmark(MARK_LABEL[nums[0].cls] || nums[0].cls, nums[0].cls === 'kom' ? 'kom' : '')); }
  else {
    sp.append(' → ');
    nums.forEach(function (x, k) {
      if (k) sp.append(', ');
      sp.append(x.n, cmark(MARK_LABEL[x.cls] || x.cls, x.cls === 'kom' ? 'kom' : ''));
    });
  }
  if (withCopy) sp.append(copyBtn(raw, 'telefon'));
  return sp;
}
function listText(arr, cap) {
  var a = (arr || []).filter(function (x) { return x !== null && x !== undefined && x !== ''; });
  if (cap && a.length > cap) return a.slice(0, cap).join('; ') + ' … i ' + fmt(a.length - cap) + ' więcej';
  return a.join('; ');
}
function fnLabel(code) { var nm = FN_DICT[code] || seenFnName(code); return nm ? code + ' — ' + nm : code; }
function specWithGroup(code) {
  if (!code) return 'brak kodu specjalności';
  var g = groupOfSpec(code), t = specLabel(code);
  return GROUPS[g] ? t + ' (grupa ' + g + ' — ' + GROUPS[g] + ')' : t;
}
/* contact triple [e-mail, www, phone] of a unit */
function contactLines(c, copy) {
  var out = [];
  if (!c) return out;
  if (c[0]) out.push(h('div', { class: 'rc-line' }, 'E-mail: ', c[0], copy ? copyBtn(c[0], 'e-mail') : null));
  if (c[1]) out.push(h('div', { class: 'rc-line' }, 'WWW: ', c[1]));
  if (c[2]) out.push(h('div', { class: 'rc-line' }, 'Telefon: ', phoneNode(c[2], copy)));
  return out;
}
function dzList(rec, idx) { return (idx || []).map(function (x) { return rec.dz ? rec.dz[x] : null; }).filter(Boolean); }
function fnList(rec, idx) { return (idx || []).map(function (x) { return rec.fn && rec.fn[x] ? fnLabel(rec.fn[x]) : null; }).filter(Boolean); }

function komorkaNode(k, rec) {
  var el = h('div', { class: 'rc-kom' }, h('div', null, h('span', { class: 'kn', text: k.n || 'Komórka bez nazwy' })), h('div', { class: 'ks', text: specWithGroup(k.s) }));
  var dz = dzList(rec, k.dz), fn = fnList(rec, k.fn);
  if (dz.length) el.append(h('div', { class: 'km', text: 'Dziedziny: ' + listText(dz) }));
  if (fn.length) el.append(h('div', { class: 'km', text: 'Funkcje: ' + listText(fn) }));
  contactLines(k.c, false).forEach(function (n) { n.className = 'km'; el.append(n); });
  if (k.a) el.append(h('div', { class: 'km', text: 'Adres: ' + k.a }));
  if (k.lo) el.append(h('div', { class: 'km', text: 'Łóżka: ' + k.lo }));
  return el;
}
/* renders items in chunks so a podmiot with thousands of komórki opens at once */
function chunked(host, items, make) {
  var shown = 0;
  var more = h('div', { class: 'rc-more' });
  host.append(more);
  function step(n) {
    var end = Math.min(items.length, shown + n);
    for (; shown < end; shown++) host.insertBefore(make(items[shown]), more);
    more.textContent = '';
    if (shown < items.length) {
      more.append('Pokazano ' + fmt(shown) + ' z ' + fmt(items.length) + '. ',
        h('button', { type: 'button', class: 'small', text: 'Pokaż kolejne ' + Math.min(CHUNK, items.length - shown), onclick: function () { step(CHUNK); } }),
        h('button', { type: 'button', class: 'small', text: 'Pokaż wszystkie', onclick: function () { step(items.length); } }));
    }
  }
  step(CHUNK);
}
function countK(z) { var n = (z.k || []).length; (z.j || []).forEach(function (j) { n += (j.k || []).length; }); return n; }
function zakladNode(z, idx, rec, open) {
  var nk = countK(z);
  var title = (z.n || 'Zakład bez nazwy') + (z.r !== undefined && rec.rodzaje[z.r] ? ' · ' + rec.rodzaje[z.r] : '') + ' · ' + fmt(nk) + ' ' + plural(nk, 'komórka', 'komórki', 'komórek');
  var body = h('div', { class: 'rc-zb' });
  var det = h('details', { class: 'rc-z', 'data-z': String(idx) }, h('summary', { text: title }), body);
  var filled = false;
  function fill() {
    if (filled) return; filled = true;
    if (z.r !== undefined && rec.rodzaje[z.r]) body.append(crow('Rodzaj działalności', rec.rodzaje[z.r]));
    if (z.rg) body.append(crow('REGON', z.rg));
    if (z.a) body.append(crow('Adres', z.a));
    contactLines(z.c, true).forEach(function (n) { body.append(n); });
    (z.j || []).forEach(function (j) {
      var u = h('div', { class: 'rc-unit' }, h('div', { class: 'rc-sub', text: 'Jednostka: ' + (j.n || 'bez nazwy') }));
      if (j.a) u.append(h('div', { class: 'rc-line', text: 'Adres: ' + j.a }));
      contactLines(j.c, false).forEach(function (n) { u.append(n); });
      var dz = dzList(rec, j.dz), fn = fnList(rec, j.fn);
      if (dz.length) u.append(h('div', { class: 'rc-line', text: 'Dziedziny: ' + listText(dz) }));
      if (fn.length) u.append(h('div', { class: 'rc-line', text: 'Funkcje: ' + listText(fn) }));
      if ((j.k || []).length) { u.append(h('div', { class: 'rc-sub', text: 'Komórki jednostki (' + fmt(j.k.length) + ')' })); chunked(u, j.k, function (k) { return komorkaNode(k, rec); }); }
      body.append(u);
    });
    if ((z.k || []).length) {
      var u2 = h('div', { class: 'rc-unit' }, h('div', { class: 'rc-sub', text: 'Komórki organizacyjne zakładu (' + fmt(z.k.length) + ')' }));
      chunked(u2, z.k, function (k) { return komorkaNode(k, rec); });
      body.append(u2);
    }
    if (!(z.j || []).length && !(z.k || []).length) body.append(h('div', { class: 'rc-line', text: 'Zakład nie ma aktywnych jednostek ani komórek.' }));
  }
  det.addEventListener('toggle', function () { if (det.open) fill(); });
  if (open) { det.open = true; fill(); }
  return det;
}
function addrRowsNodes(ad, withCopy) {
  return (ad || []).map(function (row) {
    var el = h('div', { class: 'rc-line' }, h('strong', { text: (ADDR_LABEL[row[0]] || 'Adres') + ': ' }), row[1] || 'brak adresu');
    if (row[0] === 2 && (row[3] || row[4])) el.append(' · zakład: ' + [row[3], row[4] ? 'REGON ' + row[4] : null].filter(Boolean).join(', '));
    if (row[2]) { el.append(h('br'), 'Telefon: ', phoneNode(row[2], withCopy)); }
    return el;
  });
}
function specsText(sp) { return (sp || []).map(function (x) { return x[0] + (x[1] ? ' (' + x[1] + ')' : ''); }); }
function actNode(a, rec, n, cls) {
  var el = h('div', { class: cls }, h('div', { class: 'rc-sub', text: 'Aktywność ' + n }));
  if (a.t !== undefined && rec.rodzaj[a.t]) el.append(crow('Rodzaj praktyki:', rec.rodzaj[a.t]));
  if (a.ta !== undefined && rec.rd[a.ta]) el.append(crow('Rodzaj działalności:', rec.rd[a.ta]));
  if ((a.dz || []).length) el.append(crow('Dziedziny', listText(a.dz)));
  if (a.zk) { var zs = []; ZAKRES.forEach(function (z, i) { if (a.zk & (1 << i)) zs.push(z[1]); }); if (zs.length) el.append(crow('Zakres świadczeń', listText(zs))); }
  addrRowsNodes(a.ad, true).forEach(function (x) { el.append(x); });
  return el;
}

/* saved lists of the same kind whose filters match the record (evaluated when the card opens) */
function listsContaining(kind, i) {
  var kd = KD[kind], out = [], ids = allFilterIds(kind), lists = L.lists.filter(function (l) { return l.kind === kind; }).slice(0, 100);
  lists.forEach(function (l) {
    try {
      var st = normState(kind, l.state), ok = true;
      for (var k = 0; k < ids.length && ok; k++) { var p = getPass(kd, ids[k], st); if (p && p[i] === 0) ok = false; }
      if (ok) out.push(l.name);
    } catch (e) { /* damaged list: skip */ }
  });
  return out;
}

/* zaklady stored as inactive whose start date lies after the data date */
function futureZ(d, ref) { var n = 0; (d.zi || []).forEach(function (x) { if (x && x.st && ref && x.st > ref) n++; }); return n; }
function inactiveZakladyNode(d, rec, ref) {
  var items = d.zi.filter(function (x) { return x && typeof x === 'object'; });
  var det = h('details', { class: 'rc-z rc-inact' }, h('summary', { text: 'Zakłady nieaktywne lub jeszcze nie rozpoczęte (' + fmt(items.length) + (d.zx > items.length ? ' z ' + fmt(d.zx) : '') + ')' }));
  var box = h('div', { class: 'rc-zb' });
  det.append(box);
  items.forEach(function (x) {
    var fut = x.st && ref && x.st > ref;
    var u = h('div', { class: 'rc-unit' }, h('div', { class: 'rc-sub', text: (x.n || 'Zakład bez nazwy') + ' · ' + (fut ? 'jeszcze nie rozpoczęty' : 'nieaktywny') }));
    if (typeof x.r === 'number' && rec.rodzaje && rec.rodzaje[x.r]) u.append(crow('Rodzaj działalności', rec.rodzaje[x.r]));
    if (x.rg) u.append(crow('REGON', String(x.rg)));
    if (x.a) u.append(crow('Adres', String(x.a)));
    if (x.st) u.append(crow('Rozpoczęcie działalności', String(x.st)));
    if (x.en) u.append(crow('Zakończenie działalności', String(x.en)));
    if (Array.isArray(x.c)) contactLines(x.c, true).forEach(function (n) { u.append(n); });
    if (Array.isArray(x.jn) && x.jn.length) u.append(h('div', { class: 'rc-line', text: 'Jednostki: ' + listText(x.jn) }));
    if (Array.isArray(x.k) && x.k.length) {
      u.append(h('div', { class: 'rc-sub', text: 'Komórki (' + fmt(x.k.length) + (x.kx ? ' z ' + fmt(x.k.length + x.kx) : '') + ')' }));
      chunked(u, x.k, function (k) { return komorkaNode(k, rec); });
    }
    box.append(u);
  });
  if (d.zx > items.length) box.append(h('div', { class: 'rc-note', text: 'Pokazano ' + fmt(items.length) + ' z ' + fmt(d.zx) + ' nieaktywnych zakładów.' }));
  return det;
}
function buildCard(kind, i, forceBad) {
  var kd = KD[kind], rec = kd.recs[i], der = kd.der, od = forceBad ? { state: 'bad', d: null } : detailOf(kind, i), d = od.d;
  var src = store.sources.get(rec.src), srcDef = SRC_BY_ID[rec.src];
  var body = $('card-body');
  body.textContent = '';
  $('card-title').textContent = rec.name || 'Rekord bez nazwy';
  var nk = der.nipKey[i], mobile = der.mobile[i], shared = der.telNorm[i] !== null ? der.shared[i] : 0;

  /* 1. header */
  var hd = [];
  hd.push(crow('Status', STATUS_LABEL[kind][rec.status] || rec.status || '—'));
  if (kind === 'p') {
    hd.push(crow('Forma prawna', rec.forma || '—'));
    var ft = der.formType[i];
    hd.push(crow('Typ formy', ft ? (FORMTYPE_SHORT[ft] || ft) : '—'));
  } else {
    hd.push(crow('Forma organizacyjno-prawna', rec.forma || '—'));
  }
  hd.push(crow('Źródło', (srcDef ? srcDef.label : rec.src) + (src && src.reportDate ? ' · raport z dnia ' + src.reportDate : '')));
  if (rec.nip) {
    var nipv = h('span', null, rec.nip);
    if (nk === null) nipv.append(cmark('NIP nie służy do łączenia duplikatów', 'warn'));
    hd.push(crow('NIP', nipv, rec.nip));
  } else hd.push(crow('NIP', 'brak'));
  body.append(csec('Dane podstawowe', hd));

  /* 2. contact */
  var ct = [];
  var emails = kind === 'p' ? (rec.emails && rec.emails.length ? rec.emails : (rec.email ? [rec.email] : [])) : (rec.email ? [rec.email] : []);
  emails.forEach(function (m) {
    var v = h('span', null, m);
    if (m === rec.email && emails.length > 1) v.append(cmark('główny'));
    ct.push(crow('E-mail', v, m));
  });
  if (!emails.length) ct.push(crow('E-mail', 'brak'));
  var raws = [];
  [rec.tel].concat(rec.phones || []).forEach(function (t) { if (t && raws.indexOf(t) < 0) raws.push(t); });
  raws.forEach(function (t) { ct.push(crow('Telefon', phoneNode(t, true))); });
  if (!raws.length) ct.push(crow('Telefon', 'brak'));
  if (mobile) ct.push(crow('Telefon komórkowy (do SMS)', '48' + mobile, '48' + mobile));
  if (shared >= 2) ct.push(crow('Telefon wspólny', 'Telefon wspólny z ' + fmt(shared) + ' wpisami'));
  ct.push(crow('WWW', rec.www || 'brak', rec.www || null));
  body.append(csec('Kontakt', ct));

  /* 3. addresses */
  var ad = [];
  if (d) {
    if (kind === 'p') { if (d.sie) ad.push(crow('Siedziba', d.sie)); if (d.kor) ad.push(crow('Adres do korespondencji', d.kor)); }
    else if (d.kor) ad.push(crow('Adres do korespondencji', d.kor));
  }
  if (!ad.length) {
    var city = [rec.kod, rec.miasto].filter(Boolean).join(' ');
    var a1 = [rec.ulica, city || null, rec.woj ? 'woj. ' + rec.woj : null].filter(Boolean).join(', ');
    if (a1) ad.push(crow('Adres', a1));
  }
  if (ad.length) body.append(csec('Adresy', ad));

  /* 4. register entry */
  var rg = [];
  if (d && d.ks) rg.push(crow('Numer księgi rejestrowej', d.ks, d.ks));
  if (kind === 'p') { var org = d && d.org; if (org) rg.push(crow('Organ rejestrowy', org)); }
  else if (rec.organ) rg.push(crow('Organ rejestrowy', rec.organ));
  if (rec.wpis) rg.push(crow('Data wpisu', rec.wpis));
  if (d && d.zm) rg.push(crow('Ostatnia zmiana wpisu', d.zm));
  if (rec.stan) rg.push(crow('Stan rekordu (data stanu)', rec.stan));
  if (d && d.st) rg.push(crow('Rozpoczęcie działalności', d.st));
  if (d && d.en) rg.push(crow('Zakończenie działalności', d.en));
  if (d && d.wykr) rg.push(crow('Wykreślenie z rejestru', d.wykr));
  if (kind === 'p' && d && d.tw) rg.push(crow('Podmiot tworzący', d.tw));
  if (kind === 'p' && d && (d.sc || []).length) {
    rg.push(h('div', { class: 'rc-sub', text: 'Wspólnicy spółki cywilnej (' + d.sc.length + ')' }));
    d.sc.forEach(function (x) { rg.push(h('div', { class: 'rc-line', text: (x[0] || 'bez nazwy') + (x[1] ? ' · NIP ' + x[1] : '') })); });
  }
  if (kind === 'r') {
    if (rec.typ) rg.push(crow('Typ praktyki', rec.typ));
    if (rec.grupaPraktyk) rg.push(crow('Grupa praktyk', rec.grupaPraktyk));
    if (d && (d.zw || []).length) {
      rg.push(h('div', { class: 'rc-sub', text: 'Zawieszenia działalności (' + d.zw.length + ')' }));
      d.zw.forEach(function (x) { rg.push(h('div', { class: 'rc-line', text: (x[0] || '…') + ' – ' + (x[1] || '…') })); });
    }
  }
  if (od.state === 'bad') rg.push(h('div', { class: 'rc-note', text: 'Szczegóły tego rekordu są uszkodzone.' }));
  if (od.state === 'none') rg.push(h('div', { class: 'rc-note', text: 'Szczegóły dostępne po wczytaniu ZIP lub indeksu v2.' }));
  body.append(csec('Wpis w rejestrze', rg));

  /* 5. structure (p) */
  if (kind === 'p') {
    var st = [];
    var nz = rec.nz || 0, zx = d && d.zx ? d.zx : 0, nfut = d ? futureZ(d, kd.refDate) : 0;
    var zxTxt = '';
    if (zx) {
      zxTxt = ' oraz ' + fmt(zx) + ' ' + plural(zx, 'nieaktywny', 'nieaktywne', 'nieaktywnych') + ' lub jeszcze nierozpoczęty' + (zx === 1 ? '' : 'ch');
      if (nfut && nfut === zx) zxTxt = ' oraz ' + fmt(zx) + ' ' + plural(zx, 'jeszcze nierozpoczęty', 'jeszcze nierozpoczęte', 'jeszcze nierozpoczętych');
    }
    st.push(h('div', { class: 'rc-line strong', text: 'Zakłady: ' + fmt(nz) + zxTxt }));
    st.push(h('div', { class: 'rc-line strong', text: 'Komórki: ' + fmt(rec.nk || 0) }));
    st.push(h('div', { class: 'rc-line strong', text: 'Poradnie specjalistyczne (bez stomatologii): ' + fmt(der.spec1[i]) }));
    if (d) {
      (d.z || []).forEach(function (z, zi) { st.push(zakladNode(z, zi, rec, zi === 0)); });
      if ((d.zi || []).length) st.push(inactiveZakladyNode(d, rec, kd.refDate));
    } else if (od.state !== 'bad') {
      var sm = function (l, arr, mapf) { if (arr && arr.length) st.push(crow(l, listText(arr.map(mapf || String), 40))); };
      sm('Rodzaje działalności', rec.rodzaje);
      sm('Grupy specjalności', rec.grp, function (g) { return g === '?' ? 'Nieprzypisane' : (GROUPS[g] ? g + ' — ' + GROUPS[g] : g); });
      sm('Specjalności', rec.spec, specLabel);
      sm('Dziedziny', rec.dz);
      sm('Funkcje', rec.fn, fnLabel);
    }
    body.append(csec('Struktura (aktywna na ' + (kd.refDate || '—') + ')', st));
  }

  /* 6. person and activity (r) */
  if (kind === 'r') {
    var ps = [];
    if (d) {
      if (d.tyt) ps.push(crow('Tytuł zawodowy', d.tyt));
      if (d.npwz) ps.push(crow('Numer prawa wykonywania zawodu', d.npwz));
      if ((rec.gz || []).length) ps.push(crow('Grupa zawodowa', listText(rec.gz)));
      if ((d.sp || []).length) ps.push(crow('Specjalizacje', listText(specsText(d.sp))));
      (d.a || []).forEach(function (a, n) { ps.push(actNode(a, rec, n + 1, 'rc-act')); });
      if (!(d.a || []).length) ps.push(h('div', { class: 'rc-line', text: 'Brak zapisanych aktywności.' }));
      if ((d.w || []).length) {
        ps.push(h('div', { class: 'rc-sub', text: 'Wspólnicy (' + d.w.length + ')' }));
        d.w.forEach(function (w) {
          var wb = h('div', { class: 'rc-unit' }, h('div', { class: 'rc-line strong', text: w.n || 'Wspólnik bez nazwy' }));
          var parts = [w.nip ? 'NIP ' + w.nip : null, w.gz, w.tyt, w.npwz ? 'prawo wykonywania zawodu ' + w.npwz : null].filter(Boolean);
          if (parts.length) wb.append(h('div', { class: 'rc-line', text: parts.join(' · ') }));
          if ((w.sp || []).length) wb.append(h('div', { class: 'rc-line', text: 'Specjalizacje: ' + listText(specsText(w.sp)) }));
          (w.a || []).forEach(function (a, n) { wb.append(actNode(a, rec, n + 1, 'rc-wact rc-act')); });
          ps.push(wb);
        });
      }
    } else if (od.state !== 'bad') {
      var sr = function (l, arr) { if (arr && arr.length) ps.push(crow(l, listText(arr, 40))); };
      sr('Grupa zawodowa', rec.gz); sr('Rodzaj praktyki', rec.rodzaj); sr('Rodzaj działalności', rec.rd); sr('Specjalizacje', rec.spec); sr('Zakres świadczeń', rec.zakres);
    }
    body.append(csec('Osoba i działalność', ps));
  }

  /* 7. lists */
  var names = listsContaining(kind, i);
  body.append(csec('Na listach leadów', names.length ? names.map(function (n) { return h('div', { class: 'rc-line', text: n }); }) : [h('div', { class: 'rc-line', text: 'Rekord nie należy do żadnej zapisanej listy.' })]));

  /* 8. CRM placeholder: nothing about a record is stored by this tool */
  body.append(csec('Historia działań — dostępna po podłączeniu CRM', [h('div', { class: 'rc-crm', id: 'card-crm', text: 'Statusy, notatki i historia kontaktów z tym leadem pojawią się tutaj po podłączeniu bazy CRM. Ta wersja narzędzia niczego nie zapisuje o rekordzie.' })]));

  /* 9. how to find it in the register (plain text, no link) */
  var ks = d && d.ks, how = ks && rec.nip ? 'Wyszukaj w rejestrze RPWDL po numerze księgi ' + ks + ' albo po NIP ' + rec.nip + '.'
    : (ks ? 'Wyszukaj w rejestrze RPWDL po numerze księgi ' + ks + '.' : (rec.nip ? 'Wyszukaj w rejestrze RPWDL po NIP ' + rec.nip + '.' : 'Brak numeru księgi i NIP — wyszukaj w rejestrze RPWDL po nazwie.'));
  body.append(csec('Jak znaleźć w rejestrze', [h('div', { class: 'rc-line', text: how })]));
}

function openCard(kind, i, opener) {
  var kd = KD[kind];
  if (!kd || !kd.recs[i]) return false;
  try { buildCard(kind, i); } catch (e) { buildCard(kind, i, true); }   /* damaged / hand-made detail: fall back to the compact fields */
  CARD.kind = kind; CARD.i = i; CARD.opener = opener || document.activeElement;
  var dlg = $('card');
  if (!dlg.open) dlg.showModal();
  $('card-body').scrollTop = 0;
  return true;
}
function closeCard() { var dlg = $('card'); if (dlg.open) { dlg.close(); $('card-body').textContent = ''; } }
function cardText() { var dlg = $('card'); return dlg.open ? dlg.textContent : ''; }
function copyText(v) {
  function fallback() {
    var ta = h('textarea', { 'aria-hidden': 'true', tabindex: '-1', style: 'position:fixed;left:-9999px;top:0' });
    ta.value = v; ($('card').open ? $('card') : document.body).append(ta); ta.select();
    var ok = false; try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove(); return ok;
  }
  var done = function (ok) { toast(ok ? 'Skopiowano' : 'Nie udało się skopiować — zaznacz tekst i skopiuj ręcznie.', ok ? 2500 : 6000); };
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(v).then(function () { done(true); }, function () { done(fallback()); }); return; }
  } catch (e) { /* fall through */ }
  done(fallback());
}
function wireCard() {
  var dlg = $('card');
  $('card-close').addEventListener('click', closeCard);
  dlg.addEventListener('click', function (e) {
    var t = e.target;
    if (t === dlg) { closeCard(); return; }                  /* click on the backdrop */
    var btn = t.closest ? t.closest('button.card-copy') : null;
    if (btn) copyText(btn.getAttribute('data-copy'));
  });
  dlg.addEventListener('close', function () {
    var op = CARD.opener, kind = CARD.kind, i = CARD.i;
    CARD.opener = null;
    if (!dlg.open) $('card-body').textContent = '';
    var target = (op && document.contains(op)) ? op : document.querySelector('#res-body tr[data-i="' + i + '"]');
    if (target && kind === UI.tab) target.focus();
  });
  var rb = $('res-body');
  function rowOf(e) { var t = e.target; return t && t.closest ? t.closest('tr[data-i]') : null; }
  rb.addEventListener('click', function (e) {
    var tr = rowOf(e); if (!tr) return;
    var sel = window.getSelection && window.getSelection();
    if (sel && String(sel).length > 0 && sel.anchorNode && tr.contains(sel.anchorNode)) return;   /* the user is selecting text to copy it */
    openCard(UI.tab, Number(tr.getAttribute('data-i')), tr);
  });
  rb.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var tr = rowOf(e); if (!tr || e.target !== tr) return;
    e.preventDefault();
    openCard(UI.tab, Number(tr.getAttribute('data-i')), tr);
  });
}

/* ======================================================================
   Wiring
   ====================================================================== */
function wireEvents() {
  var fi = $('file-input');
  fi.addEventListener('change', function () { var fs = Array.from(fi.files || []); fi.value = ''; if (fs.length) ingest(fs); });
  $('btn-pick').addEventListener('click', function () { fi.click(); });
  var dz = $('dropzone');
  dz.addEventListener('click', function () { fi.click(); });
  dz.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fi.click(); } });
  var depth = 0, veil = $('dropveil');
  function hasFiles(e) { return e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') >= 0; }
  window.addEventListener('dragenter', function (e) { if (!hasFiles(e)) return; e.preventDefault(); depth++; veil.classList.add('on'); dz.classList.add('over'); });
  window.addEventListener('dragover', function (e) { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', function (e) { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) { veil.classList.remove('on'); dz.classList.remove('over'); } });
  window.addEventListener('drop', function (e) {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; veil.classList.remove('on'); dz.classList.remove('over');
    var fs = Array.from(e.dataTransfer.files || []);
    if (fs.length) ingest(fs);
  });
  $('today-input').value = todayISO();
  $('today-input').addEventListener('change', function () {
    if (!DATE_RE.test($('today-input').value)) $('today-input').value = todayISO();
    checkTodayNote();
    /* the note lives in the (usually collapsed) sources panel: open it and say so */
    if (!$('today-note').hidden) { $('import-details').open = true; toast('Zmieniono „Stan na dzień” — wczytaj dane ponownie, aby zastosować.'); }
  });
  $('btn-clear').addEventListener('click', async function () {
    if (!store.sources.size) return;
    if (await confirmBox('Wyczyść dane', 'Usunąć wszystkie wczytane dane z pamięci? Zapisane listy pozostaną nietknięte.', 'Wyczyść', true)) clearAllData();
  });
  $('btn-save-index').addEventListener('click', saveIndexUI);
  $('index-hint-close').addEventListener('click', function () { $('index-hint').hidden = true; });
  UI.colWpis = !!uiPrefs().colWpis;
  var cw = $('col-wpis-toggle'); cw.checked = UI.colWpis;
  cw.addEventListener('change', function () { UI.colWpis = cw.checked; setUiPref('colWpis', UI.colWpis); renderResults(UI.tab); });
  wireCard();
  $('btn-save-list').addEventListener('click', saveCurrentAsList);
  $('btn-export-csv').addEventListener('click', function () { openExportDialog({ kind: UI.tab, state: UI.S[UI.tab], name: 'Bieżące filtry' }); });
  var lt = $('btn-lists-toggle');
  function applyListsCollapsed(c) {
    $('main-area').classList.toggle('lists-collapsed', c);
    lt.setAttribute('aria-expanded', c ? 'false' : 'true');
    lt.textContent = c ? '‹ Listy leadów (' + L.lists.length + ')' : 'Listy leadów ›';
    refreshCols();
  }
  var colsTight = tightLayout();
  function refreshCols() {
    var t = document.querySelector('#res-body table.res');
    if (tightLayout() !== colsTight) { colsTight = tightLayout(); if (KD[UI.tab] && t) { renderResults(UI.tab); return; } }
    if (t && KD[UI.tab]) sizeCols(t, colsFor(UI.tab));
  }
  window.addEventListener('resize', debounce(function () {
    /* UI-1: shrinking below laptop width with the panel open closes it, like on load (the saved preference is not touched) */
    if (window.innerWidth < 1420 && !$('main-area').classList.contains('lists-collapsed')) applyListsCollapsed(true); else refreshCols();
  }, 150));
  /* no saved preference: keep the lists panel closed on screens too narrow for it */
  var narrow = window.innerWidth < 1420;
  try { var pref = localStorage.getItem('rpwdl-leadfilter-lists-collapsed'); applyListsCollapsed(narrow || pref === null ? narrow : pref === '1');   /* UI-1: a saved "open" never applies on laptop widths; the button still opens it */ } catch (e) { applyListsCollapsed(narrow); }
  window.addEventListener('storage', function (e) {
    if (e.key !== LS_KEY || !e.newValue || !reloadListsFromStorage()) return;
    if (UI.activeList && !listById(UI.activeList)) UI.activeList = null;
    renderLists(); activeListLabel(UI.tab);
  });
  lt.addEventListener('click', function () {
    var c = !$('main-area').classList.contains('lists-collapsed');
    applyListsCollapsed(c);
    try { localStorage.setItem('rpwdl-leadfilter-lists-collapsed', c ? '1' : '0'); } catch (e) { /* storage blocked */ }
  });
  $('btn-lists-export').addEventListener('click', exportListsFile);
  var lfi = $('lists-file-input');
  $('btn-lists-import').addEventListener('click', function () { lfi.click(); });
  lfi.addEventListener('change', function () { var f = lfi.files && lfi.files[0]; lfi.value = ''; if (f) importListsFile(f); });
  ['p', 'r'].forEach(function (k) {
    var t = $('tab-' + k);
    t.addEventListener('click', function () { setTab(k); });
    t.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        var to = e.key === 'ArrowRight' ? 'r' : (e.key === 'ArrowLeft' ? 'p' : (e.key === 'Home' ? 'p' : 'r'));
        setTab(to); $('tab-' + to).focus();
      }
    });
  });
}

/* ======================================================================
   Test hook (spec section 7)
   ====================================================================== */
window.__lf = {
  stats: statsAll,
  /* state shape: see comment above blankState(); partial states are merged onto an EMPTY state */
  setFilters: function (kind, st) {
    UI.S[kind] = normState(kind, st); UI.page[kind] = 0;
    buildPanel(kind); refresh(kind);
    return true;
  },
  getFilters: function (kind) { return cloneState(normState(kind, UI.S[kind])); },
  defaultState: function (kind) { return defaultState(kind); },
  blankState: function (kind) { return blankState(kind); },
  count: function (kind, st) { var c = getCtx(kind, st === undefined ? UI.S[kind] : st); return c ? c.count : 0; },
  summary: function (kind) { var c = getCtx(kind, UI.S[kind]); return c ? Object.assign({}, c.summary) : null; },
  rows: function (kind, offset, limit) { var c = getCtx(kind, UI.S[kind]); return pageRows(kind, c, offset || 0, limit === undefined ? 100 : limit); },
  facetCounts: function (kind, facet) {
    var c = getCtx(kind, UI.S[kind]); if (!c) return null;
    var f = KD[kind].fx.f[facet]; var counts = facetCounts(kind, c, facet), out = {};
    f.vals.forEach(function (v, i) { if (counts[i] && !(facet === 'fn' && i >= f.nodeCount)) out[v] = counts[i]; });
    return out;
  },
  exportCsv: function (o) { return exportCsvString(o || { kind: UI.tab }); },
  exportCount: function (o) { o = o || {}; var k = o.kind === 'r' ? 'r' : 'p'; return exportCount(k, o.state || UI.S[k], o); },
  lists: function () { return L.lists.map(function (l) { return { id: l.id, name: l.name, kind: l.kind, note: l.note, state: cloneState(l.state), count: countState(l.kind, l.state) }; }); },
  saveList: function (name, kind, note) { var k = kind || UI.tab; var l = addList(name, k, cloneState(UI.S[k]), note || ''); renderLists(); return l.id; },
  loadList: function (id) { var l = listById(id); if (!l) return false; loadList(l); return true; },
  ingest: ingest,
  whenIdle: function () { return ingestChain.then(function () { return true; }); },
  busy: function () { return UI.busy; },
  clear: function () { clearAllData(); return true; },
  indexBlob: function (o) { return buildIndexBlob(!o || o.gzip !== false); },
  today: function (v) {
    if (v === undefined) return $('today-input').value;
    $('today-input').value = v; checkTodayNote(); return v;
  },
  tab: function (k) { if (k) setTab(k); return UI.tab; },
  openCard: function (kind, i) { return openCard(kind, i, null); },
  closeCard: function () { closeCard(); return true; },
  cardText: cardText,
  version: 2
};
Object.assign(window.__lf, DATA_HOOK);   // record, detail, detailStats, dataInfo, util (04-data.js)

/* ---------- init ---------- */
loadLists();
wireEvents();
buildPanel('p'); buildPanel('r');
renderSources(); renderTabCounts(); setTab('p'); renderLists(); renderDataInfo();
document.body.setAttribute('data-busy', '0');
document.body.setAttribute('data-ready', '1');

