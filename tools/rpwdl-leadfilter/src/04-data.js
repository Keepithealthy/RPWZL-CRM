/* ======================================================================
   Data layer: store, facet index, filtering, CSV, lists, index file
   ====================================================================== */

const GROUPS = Object.create(null);
DICTS.groups.forEach(function (g) { GROUPS[g.code] = g.name; });

/* ---------- Store ---------- */
const store = { sources: new Map() };   // id -> {id,label,kind,records,count,reportDate,file,today,bad}
const KD = { p: null, r: null };        // kind data: {recs, fx, version, order, ctxCache, passCache, nameNorm}
let verCounter = 0;

/* Filter state shape (documented for __lf.setFilters / getFilters):
   { sel: { <facetId>: [values...] },   // OR within a facet; empty/missing = no restriction
     miasto: 'text',                    // "Miejscowość zawiera"
     kontakt: {email,tel,www,nip: bool},// all ticked boxes must be present (AND)
     q: 'text',                         // name / NIP contains (case + diacritics insensitive)
     stanOd: 'YYYY-MM-DD',              // record "stan" (last change of the entry) >= date
     // v2 additions (SPEC V2.2):
     spec1Min: 0..999,                  // p only: distinct group-1 specialty clinics (dental 18xx excluded) >= N; 0 = off
     wpisOd: 'YYYY-MM-DD', wpisDo: 'YYYY-MM-DD',   // register entry date range (inclusive; record without wpis fails)
     wpisRel: 0|1|6|12 }                // months before the data's "Stan na dzień"; > 0 replaces wpisOd/wpisDo
   kontakt also has mobile (record has a mobile number)
   p facets: status, rodzaje, grp, spec, dz, forma, fn (node codes, e.g. "HC.1.3."), woj, formType (komercyjna|publiczna|inna)
   r facets: src, grupaPraktyk, gz, typ, rodzaj, rd, spec, zakres, forma, organ, status, woj */
const FACET_IDS = {
  p: ['status', 'rodzaje', 'grp', 'spec', 'dz', 'forma', 'fn', 'woj', 'formType'],
  r: ['src', 'grupaPraktyk', 'gz', 'typ', 'rodzaj', 'rd', 'spec', 'zakres', 'forma', 'organ', 'status', 'woj']
};
const OTHER_FILTERS = ['miasto', 'kontakt', 'q', 'stanOd', 'spec1Min', 'wpis'];
const BASE_RODZAJE = ['Ambulatoryjne świadczenia zdrowotne', 'Stacjonarne i całodobowe świadczenia zdrowotne inne niż szpitalne'];
const BASE_GRP = ['0', '1', '2', '5', '6', '7', '9'];

function blankState(kind) {
  var sel = {};
  FACET_IDS[kind].forEach(function (id) { sel[id] = []; });
  return { sel: sel, miasto: '', kontakt: { email: false, tel: false, www: false, nip: false, mobile: false }, q: '', stanOd: '',
    spec1Min: 0, wpisOd: '', wpisDo: '', wpisRel: 0 };
}
function defaultState(kind) {
  var st = blankState(kind);
  if (kind === 'p') {
    st.sel.status = ['aktywny'];
    st.sel.rodzaje = BASE_RODZAJE.slice();
    st.sel.grp = BASE_GRP.slice();
  } else {
    st.sel.status = ['active'];
  }
  return st;
}
/* hard caps keep a hostile or corrupt saved list from freezing the page */
const MAX_SEL = 5000, MAX_VAL = 300, MAX_TEXT = 500;
function normState(kind, st) {
  var out = blankState(kind);
  if (!st || typeof st !== 'object') return out;
  var src = (st.sel && typeof st.sel === 'object') ? st.sel : st;
  FACET_IDS[kind].forEach(function (id) {
    var v = src[id];
    if (Array.isArray(v)) out.sel[id] = v.filter(function (x) { return typeof x === 'string'; }).slice(0, MAX_SEL).map(function (x) { return x.slice(0, MAX_VAL); });
    else if (typeof v === 'string' && v !== '') out.sel[id] = [v.slice(0, MAX_VAL)];
  });
  if (typeof st.miasto === 'string') out.miasto = st.miasto.slice(0, MAX_TEXT);
  if (typeof st.q === 'string') out.q = st.q.slice(0, MAX_TEXT);
  var so = st.stanOd !== undefined ? st.stanOd : st.stan;
  if (typeof so === 'string') out.stanOd = so.slice(0, 10);
  var k = st.kontakt;
  if (k && typeof k === 'object') {
    out.kontakt.email = !!k.email; out.kontakt.tel = !!k.tel; out.kontakt.www = !!k.www; out.kontakt.nip = !!k.nip; out.kontakt.mobile = !!k.mobile;
  }
  if (kind === 'p' && st.spec1Min !== undefined && st.spec1Min !== null && st.spec1Min !== '') {
    var sm = Number(st.spec1Min);
    out.spec1Min = isFinite(sm) ? Math.min(999, Math.max(0, Math.trunc(sm))) : 0;
  }
  if (typeof st.wpisOd === 'string') out.wpisOd = st.wpisOd.slice(0, 10);
  if (typeof st.wpisDo === 'string') out.wpisDo = st.wpisDo.slice(0, 10);
  var wr = Number(st.wpisRel);
  out.wpisRel = (wr === 1 || wr === 6 || wr === 12) ? wr : 0;
  return out;
}
function cloneState(st) { return JSON.parse(JSON.stringify(st)); }
function stateKey(kind, st) {
  var s = normState(kind, st), o = {};
  FACET_IDS[kind].forEach(function (id) { o[id] = s.sel[id].slice().sort(); });
  o.miasto = norm(s.miasto).trim(); o.q = norm(s.q).replace(/\s+/g, ' ').trim(); o.stanOd = s.stanOd;
  o.kontakt = [s.kontakt.email, s.kontakt.tel, s.kontakt.www, s.kontakt.nip, s.kontakt.mobile].map(Number).join('');
  o.spec1Min = s.spec1Min; o.wpisOd = s.wpisOd; o.wpisDo = s.wpisDo; o.wpisRel = s.wpisRel;
  return JSON.stringify(o);
}

/* ---------- Function tree (HEALTHCARE_FUNCTION) ---------- */
function partsOf(code) { return code.split('.').filter(Boolean); }
/* top-level nodes have two segments ("HC.1."); there is no synthetic root */
function parentCode(code) { var p = partsOf(code); return p.length > 2 ? p.slice(0, -1).join('.') + '.' : null; }
function prefixCodes(code) {
  var p = partsOf(code), out = [];
  for (var k = Math.min(2, p.length); k <= p.length; k++) out.push(p.slice(0, k).join('.') + '.');
  return out;
}
const FN_DICT = Object.create(null);   // code -> name (from the official dictionary)
(function walk(list) {
  list.forEach(function (n) { FN_DICT[n.c] = n.n; walk(n.k || []); });
})(FUNC_TREE);
function cmpCodes(a, b) {
  var pa = partsOf(a), pb = partsOf(b), n = Math.max(pa.length, pb.length);
  for (var i = 0; i < n; i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    var na = Number(pa[i]), nb = Number(pb[i]);
    if (!isNaN(na) && !isNaN(nb)) { if (na !== nb) return na - nb; }
    else if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/* ---------- Facet index ---------- */
function buildFacet(recs, getter, seed) {
  var n = recs.length, map = new Map(), vals = [];
  if (seed) seed.forEach(function (v) { if (!map.has(v)) { map.set(v, vals.length); vals.push(v); } });
  var off = new Int32Array(n + 1), tmp = [];
  for (var i = 0; i < n; i++) {
    var v = getter(recs[i], i);
    off[i] = tmp.length;
    if (Array.isArray(v)) {
      for (var j = 0; j < v.length; j++) {
        var x = v[j];
        if (x === null || x === undefined) continue;
        var id = map.get(x);
        if (id === undefined) { id = vals.length; map.set(x, id); vals.push(x); }
        if (v.length > 1 && tmp.indexOf(id, off[i]) >= 0) continue;
        tmp.push(id);
      }
    } else if (v !== null && v !== undefined) {
      var id2 = map.get(v);
      if (id2 === undefined) { id2 = vals.length; map.set(v, id2); vals.push(v); }
      tmp.push(id2);
    }
  }
  off[n] = tmp.length;
  var ids = Int32Array.from(tmp);
  var glob = new Int32Array(vals.length);
  for (var k = 0; k < ids.length; k++) glob[ids[k]]++;
  return { vals: vals, map: map, off: off, ids: ids, glob: glob, seedLen: seed ? seed.length : 0 };
}

/* name seen in the data for a node code ("HC.1.3." or, in the raw data, sometimes "HC.1.3") */
function seenFnName(code) { return seen.fn[code] || seen.fn[code.replace(/\.$/, '')]; }
/* Besides every node code the facet holds one "exact" value per node (code + '='): it matches only records
   that carry that very code, not its descendants. The tree UI uses it when an ancestor is split
   (check "HC.1.", uncheck "HC.1.3.3.") so records tagged with the intermediate code "HC.1.3." stay selected. */
const FN_EXACT = '=';
function buildFnFacet(recs) {
  var nodes = new Map(), list = [];
  function ensure(code) {
    var nd = nodes.get(code);
    if (nd) return nd;
    nd = { code: code, name: FN_DICT[code] || seenFnName(code) || code, id: -1, children: [], parent: null, depth: partsOf(code).length };
    nodes.set(code, nd);
    var pc = parentCode(code);
    if (pc !== null) { var pn = ensure(pc); nd.parent = pn; pn.children.push(nd); }
    return nd;
  }
  Object.keys(FN_DICT).forEach(ensure);
  var rootsSeen = [];
  for (var i = 0; i < recs.length; i++) {
    var fn = recs[i].fn;
    if (fn) for (var j = 0; j < fn.length; j++) { var pr = prefixCodes(fn[j]); for (var q = 0; q < pr.length; q++) ensure(pr[q]); }
  }
  /* dictionary names win; refresh names of data-only nodes from seen names */
  nodes.forEach(function (nd) { nd.name = FN_DICT[nd.code] || seenFnName(nd.code) || nd.code; });
  nodes.forEach(function (nd) { nd.children.sort(function (a, b) { return cmpCodes(a.code, b.code); }); });
  var roots = [];
  nodes.forEach(function (nd) { if (nd.parent === null) roots.push(nd); });
  roots.sort(function (a, b) { return cmpCodes(a.code, b.code); });
  (function number(arr) { arr.forEach(function (nd) { nd.id = list.length; list.push(nd); number(nd.children); }); })(roots);
  var vals = list.map(function (nd) { return nd.code; });
  var nodeCount = vals.length;
  list.forEach(function (nd) { vals.push(nd.code + FN_EXACT); });
  var map = new Map(); vals.forEach(function (c, k) { map.set(c, k); });
  var n = recs.length, off = new Int32Array(n + 1), tmp = [];
  for (var a = 0; a < n; a++) {
    off[a] = tmp.length;
    var f2 = recs[a].fn, st = off[a];
    if (f2) for (var b = 0; b < f2.length; b++) {
      var pc2 = prefixCodes(f2[b]);
      for (var c = 0; c < pc2.length; c++) { var id = map.get(pc2[c]); if (tmp.indexOf(id, st) < 0) tmp.push(id); }
      var idx = map.get(pc2[pc2.length - 1] + FN_EXACT);
      if (idx !== undefined && tmp.indexOf(idx, st) < 0) tmp.push(idx);
    }
  }
  off[n] = tmp.length;
  var ids = Int32Array.from(tmp), glob = new Int32Array(vals.length);
  for (var k2 = 0; k2 < ids.length; k2++) glob[ids[k2]]++;
  return { vals: vals, map: map, off: off, ids: ids, glob: glob, seedLen: 0, nodeCount: nodeCount, tree: { roots: roots, list: list, nodes: nodes } };
}

function buildFX(kind, recs, der) {
  var n = recs.length, f = {};
  if (kind === 'p') {
    f.status = buildFacet(recs, function (r) { return r.status; }, ['aktywny', 'nierozpoczety', 'zakonczony']);
    f.rodzaje = buildFacet(recs, function (r) { return r.rodzaje; }, DICTS.activity);
    f.grp = buildFacet(recs, function (r) { return r.grp; }, ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '?']);
    f.spec = buildFacet(recs, function (r) { return r.spec; });
    f.dz = buildFacet(recs, function (r) { return r.dz; });
    f.forma = buildFacet(recs, function (r) { return r.forma; });
    f.woj = buildFacet(recs, function (r) { return r.woj; });
    f.formType = buildFacet(recs, function (r, i) { return der.formType[i]; }, ['komercyjna', 'publiczna', 'inna']);
    f.fn = buildFnFacet(recs);
  } else {
    f.src = buildFacet(recs, function (r) { return r.src; }, SOURCES.filter(function (s) { return s.kind === 'r'; }).map(function (s) { return s.id; }));
    f.grupaPraktyk = buildFacet(recs, function (r) { return r.grupaPraktyk; });
    f.gz = buildFacet(recs, function (r) { return r.gz; });
    f.typ = buildFacet(recs, function (r) { return r.typ; });
    f.rodzaj = buildFacet(recs, function (r) { return r.rodzaj; });
    f.rd = buildFacet(recs, function (r) { return r.rd; });
    f.spec = buildFacet(recs, function (r) { return r.spec; });
    f.zakres = buildFacet(recs, function (r) { return r.zakres; });
    f.forma = buildFacet(recs, function (r) { return r.forma; });
    f.organ = buildFacet(recs, function (r) { return r.organ; });
    f.status = buildFacet(recs, function (r) { return r.status; }, ['active', 'suspended', 'inactive']);
    f.woj = buildFacet(recs, function (r) { return r.woj; });
  }
  var flags = new Uint8Array(n), stan = new Int32Array(n), miId = new Int32Array(n);
  var miMap = new Map(), miVals = [], miNorm = [];
  for (var i = 0; i < n; i++) {
    var r = recs[i];
    flags[i] = (r.email ? 1 : 0) | (r.tel ? 2 : 0) | (r.www ? 4 : 0) | (r.nip ? 8 : 0) | (der.mobile[i] !== null ? 16 : 0);
    stan[i] = r.stan ? Number(r.stan.replace(/-/g, '')) : 0;
    if (r.miasto) {
      var id = miMap.get(r.miasto);
      if (id === undefined) { id = miVals.length; miMap.set(r.miasto, id); miVals.push(r.miasto); miNorm.push(norm(r.miasto)); }
      miId[i] = id;
    } else miId[i] = -1;
  }
  return { n: n, f: f, flags: flags, stan: stan, miId: miId, miNorm: miNorm, wpis: der.wpis, spec1: der.spec1 };
}

function invalidateCaches() { /* per-KD caches die with the KD object */ }

/* Derived per-record values (SPEC V2.1), recomputed whenever the loaded set of a kind changes. They live in parallel
   arrays (never on the records, which are what the index file stores). telShared is global to the kind (V2.1.4). */
function deriveKind(kind, recs) {
  var n = recs.length;
  var der = { mobile: new Array(n), telNorm: new Array(n), nipKey: new Array(n), shared: new Int32Array(n),
    wpis: new Int32Array(n), formType: kind === 'p' ? new Array(n) : null, spec1: kind === 'p' ? new Uint16Array(n) : null };
  var owners = new Map(), i;
  for (i = 0; i < n; i++) {
    var r = recs[i], nums = recordNums(r.tel, r.phones), mob = null;
    for (var k = 0; k < nums.length; k++) if (nums[k].cls === 'kom') { mob = nums[k].n; break; }
    der.mobile[i] = mob;
    der.telNorm[i] = nums.length ? nums[0].n : null;
    var nk = nipKey(r.nip);
    der.nipKey[i] = nk;
    der.wpis[i] = r.wpis ? Number(r.wpis.replace(/-/g, '')) : 0;
    if (kind === 'p') { der.formType[i] = formTypeOf(r.forma); der.spec1[i] = spec1CountOf(r.spec); }
    if (nums.length) {
      var key = nk !== null ? nk : i, cur = owners.get(nums[0].n);
      if (cur === undefined) owners.set(nums[0].n, key);
      else if (cur instanceof Set) cur.add(key);
      else if (cur !== key) owners.set(nums[0].n, new Set([cur, key]));
    }
  }
  for (i = 0; i < n; i++) {
    var tn = der.telNorm[i];
    if (tn !== null) { var o = owners.get(tn); der.shared[i] = o instanceof Set ? o.size : 1; }
  }
  return der;
}
/* "Stan na dzień" the data of a kind was loaded with: today of the first loaded source of that kind (table order) */
function refDateOf(kind) {
  for (var i = 0; i < SOURCES.length; i++) {
    if (SOURCES[i].kind !== kind) continue;
    var src = store.sources.get(SOURCES[i].id);
    if (src && src.today) return src.today;
  }
  return null;
}

function rebuild(kind) {
  var recs = [], range = Object.create(null);
  SOURCES.forEach(function (s) {
    if (s.kind !== kind) return;
    var src = store.sources.get(s.id);
    if (!src) return;
    var rr = src.records, from = recs.length;
    for (var i = 0; i < rr.length; i++) recs.push(rr[i]);
    range[s.id] = [from, recs.length];
  });
  if (!recs.length) { KD[kind] = null; return; }
  var der = deriveKind(kind, recs);
  KD[kind] = { kind: kind, recs: recs, der: der, range: range, refDate: refDateOf(kind) || todayISO(), fx: buildFX(kind, recs, der),
    version: ++verCounter, order: null, ctxCache: new Map(), passCache: new Map(), nameNorm: null };
}

/* ---------- Filtering ---------- */
function passFacet(f, flags, n) {
  var p = new Uint8Array(n), off = f.off, ids = f.ids;
  for (var i = 0; i < n; i++) {
    for (var j = off[i], e = off[i + 1]; j < e; j++) { if (flags[ids[j]]) { p[i] = 1; break; } }
  }
  return p;
}
function getNameNorm(kd) {
  if (!kd.nameNorm) {
    var a = new Array(kd.recs.length);
    for (var i = 0; i < a.length; i++) a[i] = norm(kd.recs[i].name).replace(/\s+/g, ' ').trim();
    kd.nameNorm = a;
  }
  return kd.nameNorm;
}
function cacheSet(map, key, val, limit) {
  map.set(key, val);
  if (map.size > limit) map.delete(map.keys().next().value);
}

/* returns Uint8Array(n) or null (= no restriction) */
function getPass(kd, id, st) {
  var kind = kd.kind, fx = kd.fx, n = fx.n, key, p;
  if (FACET_IDS[kind].indexOf(id) >= 0) {
    var sel = st.sel[id];
    if (!sel || !sel.length) return null;
    key = id + '|' + sel.slice().sort().join('\u0001');
    if (kd.passCache.has(key)) return kd.passCache.get(key);
    var f = fx.f[id], flags = new Uint8Array(f.vals.length);
    for (var i = 0; i < sel.length; i++) { var vid = f.map.get(sel[i]); if (vid !== undefined) flags[vid] = 1; }
    p = passFacet(f, flags, n);
    cacheSet(kd.passCache, key, p, 140);
    return p;
  }
  if (id === 'miasto') {
    var q = norm(st.miasto).trim();
    if (!q) return null;
    key = 'miasto|' + q;
    if (kd.passCache.has(key)) return kd.passCache.get(key);
    var fl = new Uint8Array(fx.miNorm.length);
    for (var a = 0; a < fl.length; a++) if (fx.miNorm[a].indexOf(q) >= 0) fl[a] = 1;
    p = new Uint8Array(n);
    for (var b = 0; b < n; b++) { var m = fx.miId[b]; if (m >= 0 && fl[m]) p[b] = 1; }
    cacheSet(kd.passCache, key, p, 140);
    return p;
  }
  if (id === 'kontakt') {
    var k = st.kontakt, mask = (k.email ? 1 : 0) | (k.tel ? 2 : 0) | (k.www ? 4 : 0) | (k.nip ? 8 : 0) | (k.mobile ? 16 : 0);
    if (!mask) return null;
    key = 'kontakt|' + mask;
    if (kd.passCache.has(key)) return kd.passCache.get(key);
    p = new Uint8Array(n);
    for (var c = 0; c < n; c++) if ((fx.flags[c] & mask) === mask) p[c] = 1;
    cacheSet(kd.passCache, key, p, 140);
    return p;
  }
  if (id === 'q') {
    var qn = norm(st.q).replace(/\s+/g, ' ').trim();
    if (!qn) return null;
    key = 'q|' + qn;
    if (kd.passCache.has(key)) return kd.passCache.get(key);
    var nn = getNameNorm(kd), digits = qn.replace(/[\s-]/g, ''), isNum = /^\d+$/.test(digits), recs = kd.recs;
    p = new Uint8Array(n);
    for (var d = 0; d < n; d++) {
      if (nn[d].indexOf(qn) >= 0) { p[d] = 1; continue; }
      if (isNum) { var nip = recs[d].nip; if (nip && nip.indexOf(digits) >= 0) p[d] = 1; }
    }
    cacheSet(kd.passCache, key, p, 140);
    return p;
  }
  if (id === 'stanOd') {
    if (!DATE_RE.test(st.stanOd || '')) return null;
    var v = Number(st.stanOd.replace(/-/g, ''));
    key = 'stanOd|' + v;
    if (kd.passCache.has(key)) return kd.passCache.get(key);
    p = new Uint8Array(n);
    for (var e = 0; e < n; e++) if (fx.stan[e] >= v) p[e] = 1;
    cacheSet(kd.passCache, key, p, 140);
    return p;
  }
  if (id === 'spec1Min') {
    var mn = st.spec1Min | 0;
    if (kind !== 'p' || mn <= 0) return null;
    key = 'spec1Min|' + mn;
    if (kd.passCache.has(key)) return kd.passCache.get(key);
    p = new Uint8Array(n);
    for (var g = 0; g < n; g++) if (fx.spec1[g] >= mn) p[g] = 1;
    cacheSet(kd.passCache, key, p, 140);
    return p;
  }
  if (id === 'wpis') {
    var lo = 0, hi = 0;
    if (st.wpisRel > 0) {
      var from = addMonths(kd.refDate, -st.wpisRel);
      if (from === null) return null;
      lo = Number(from.replace(/-/g, ''));
    } else {
      if (validIso(st.wpisOd)) lo = Number(st.wpisOd.replace(/-/g, ''));
      if (validIso(st.wpisDo)) hi = Number(st.wpisDo.replace(/-/g, ''));
    }
    if (!lo && !hi) return null;
    key = 'wpis|' + lo + '|' + hi;
    if (kd.passCache.has(key)) return kd.passCache.get(key);
    p = new Uint8Array(n);
    var wp = fx.wpis;
    for (var h2 = 0; h2 < n; h2++) { var w = wp[h2]; if (w > 0 && (!lo || w >= lo) && (!hi || w <= hi)) p[h2] = 1; }
    cacheSet(kd.passCache, key, p, 140);
    return p;
  }
  return null;
}
function allFilterIds(kind) { return FACET_IDS[kind].concat(OTHER_FILTERS); }

function getCtx(kind, state) {
  var kd = KD[kind];
  if (!kd) return null;
  var st = normState(kind, state);
  var key = stateKey(kind, st);
  var ctx = kd.ctxCache.get(key);
  if (ctx) return ctx;
  var n = kd.fx.n, passes = {}, list = [];
  allFilterIds(kind).forEach(function (id) {
    var p = getPass(kd, id, st);
    passes[id] = p;
    if (p) list.push(p);
  });
  var fails = new Uint8Array(n), match = new Uint8Array(n), count = 0, i, j;
  for (j = 0; j < list.length; j++) { var p2 = list[j]; for (i = 0; i < n; i++) if (p2[i] === 0) fails[i]++; }
  var fl = kd.fx.flags;
  var sum = { n: 0, email: 0, tel: 0, www: 0, nip: 0, mobile: 0 };
  for (i = 0; i < n; i++) {
    if (fails[i] === 0) {
      match[i] = 1; count++;
      var f = fl[i];
      if (f & 1) sum.email++; if (f & 2) sum.tel++; if (f & 4) sum.www++; if (f & 8) sum.nip++; if (f & 16) sum.mobile++;
    }
  }
  sum.n = count;
  ctx = { key: key, kind: kind, passes: passes, fails: fails, match: match, count: count, summary: sum, counts: {} };
  cacheSet(kd.ctxCache, key, ctx, 6);
  return ctx;
}
/* lightweight count (no match array kept) - used for the lists sidebar */
function countState(kind, state) {
  var kd = KD[kind];
  if (!kd) return null;
  var st = normState(kind, state), n = kd.fx.n, list = [];
  allFilterIds(kind).forEach(function (id) { var p = getPass(kd, id, st); if (p) list.push(p); });
  if (!list.length) return n;
  var c = 0, k = list.length;
  outer: for (var i = 0; i < n; i++) {
    for (var j = 0; j < k; j++) if (list[j][i] === 0) continue outer;
    c++;
  }
  return c;
}
function facetCounts(kind, ctx, facet) {
  if (ctx.counts[facet]) return ctx.counts[facet];
  var kd = KD[kind], f = kd.fx.f[facet], n = kd.fx.n;
  var counts = new Int32Array(f.vals.length), off = f.off, ids = f.ids, fails = ctx.fails, p = ctx.passes[facet];
  for (var i = 0; i < n; i++) {
    var fl = fails[i];
    if (fl === 0 || (p && fl === 1 && p[i] === 0)) {
      for (var j = off[i], e = off[i + 1]; j < e; j++) counts[ids[j]]++;
    }
  }
  ctx.counts[facet] = counts;
  return counts;
}
function getOrder(kd) {
  if (kd.order) return kd.order;
  var n = kd.recs.length, keys = new Array(n), idx = new Array(n);
  for (var i = 0; i < n; i++) { keys[i] = sortKey(kd.recs[i].name); idx[i] = i; }
  idx.sort(function (a, b) { var x = keys[a], y = keys[b]; return x < y ? -1 : (x > y ? 1 : a - b); });
  kd.order = Int32Array.from(idx);
  return kd.order;
}
function displayRow(r, i) {
  return { name: r.name, email: r.email, www: r.www, tel: r.tel, nip: r.nip, miasto: r.miasto, woj: r.woj, src: r.src,
    i: i, nz: r.nz === undefined ? null : r.nz, nk: r.nk === undefined ? null : r.nk, wpis: r.wpis || null };
}
function pageRows(kind, ctx, offset, limit) {
  var kd = KD[kind], out = [];
  if (!kd || !ctx) return out;
  var order = getOrder(kd), seenN = 0, match = ctx.match;
  for (var k = 0; k < order.length; k++) {
    var i = order[k];
    if (!match[i]) continue;
    if (seenN >= offset) { out.push(displayRow(kd.recs[i], i)); if (out.length >= limit) break; }
    seenN++;
  }
  return out;
}

/* ---------- Labels ---------- */
function specName(code) {
  var d = DICTS.spec[code];
  if (d && d.name) return d.name;
  return seen.spec[code] || null;
}
function specLabel(code) {
  if (code === '?') return '? — Brak lub nieprawidłowy kod';
  var nm = specName(code);
  return nm ? code + ' — ' + nm : code;
}
const STATUS_LABEL = {
  p: { aktywny: 'Aktywny', nierozpoczety: 'Nierozpoczęty', zakonczony: 'Zakończony' },
  r: { active: 'Aktywny', suspended: 'Zawieszony', inactive: 'Nieaktywny', '?': 'Nieznany status' }
};
const FORMTYPE_LABEL = { komercyjna: 'Komercyjna (prywatna)', publiczna: 'Publiczna', inna: 'Inna (fundacje, kościoły, organizacje bez celu zysku, pozostałe)' };
function optLabel(kind, facet, v) {
  if (facet === 'status') return STATUS_LABEL[kind][v] || v;
  if (facet === 'woj') return v.charAt(0).toLocaleUpperCase('pl') + v.slice(1);
  if (facet === 'formType') return FORMTYPE_LABEL[v] || v;
  if (kind === 'p') {
    if (facet === 'grp') return v === '?' ? '? — Nieprzypisane / nieprawidłowy kod' : (GROUPS[v] ? v + ' — ' + GROUPS[v] : v);
    if (facet === 'spec') return specLabel(v);
  } else if (facet === 'src') {
    return SRC_BY_ID[v] ? SRC_BY_ID[v].label : v;
  }
  return v;
}

/* ---------- Statistics (test hook) ---------- */
const AGG_FACETS = { p: ['rodzaje', 'grp', 'spec', 'dz', 'fn', 'forma', 'woj'], r: ['grupaPraktyk', 'gz', 'typ', 'rodzaj', 'rd', 'spec', 'zakres', 'forma', 'organ', 'woj', 'src'] };
function sharedBucket(c) { return c <= 2 ? String(c) : c <= 4 ? '3-4' : c <= 9 ? '5-9' : c <= 99 ? '10-99' : '100+'; }
/* kd/off: derived per-record arrays of the kind and the index of recs[0] in them (v2 keys) */
function aggregate(kind, recs, kd, off) {
  var names = AGG_FACETS[kind], der = kd ? kd.der : null;
  var a = { n: recs.length, withEmail: 0, withWww: 0, withTel: 0, withNip: 0, withMobile: 0, withTelNorm: 0, withWpis: 0, status: Object.create(null), facets: {} };
  var fm = names.map(function (nm) { var o = Object.create(null); a.facets[nm] = o; return o; });
  var ym = a.facets.wpisYM = Object.create(null), tsh = a.facets.telShared = Object.create(null);
  var fty = null, sc1 = null;
  if (kind === 'p') { fty = a.facets.formType = Object.create(null); sc1 = a.facets.spec1Count = Object.create(null); }
  for (var i = 0; i < recs.length; i++) {
    var r = recs[i];
    if (r.email) a.withEmail++; if (r.www) a.withWww++; if (r.tel) a.withTel++; if (r.nip) a.withNip++;
    if (der) {
      var gi = off + i;
      if (der.mobile[gi] !== null) a.withMobile++;
      if (der.telNorm[gi] !== null) { a.withTelNorm++; var bk = sharedBucket(der.shared[gi]); tsh[bk] = (tsh[bk] || 0) + 1; }
      if (r.wpis) { a.withWpis++; var ymk = r.wpis.slice(0, 7); ym[ymk] = (ym[ymk] || 0) + 1; }
      if (fty) {
        var ft = der.formType[gi];
        if (ft !== null) fty[ft] = (fty[ft] || 0) + 1;
        var sk = String(der.spec1[gi]); sc1[sk] = (sc1[sk] || 0) + 1;
      }
    }
    var st = r.status === null || r.status === undefined ? '?' : r.status;
    a.status[st] = (a.status[st] || 0) + 1;
    for (var k = 0; k < names.length; k++) {
      var v = r[names[k]], o2 = fm[k];
      if (Array.isArray(v)) {
        for (var j = 0; j < v.length; j++) {
          var x = v[j];
          if (x === null || x === undefined) continue;
          if (v.length > 1 && v.indexOf(x) !== j) continue;
          o2[x] = (o2[x] || 0) + 1;
        }
      } else if (v !== null && v !== undefined) o2[v] = (o2[v] || 0) + 1;
    }
  }
  return a;
}
function statsAll() {
  var out = { p: null, r: { all: aggregate('r', [], null, 0), bySource: {} } };
  if (KD.p) out.p = aggregate('p', KD.p.recs, KD.p, 0);
  if (KD.r) {
    out.r.all = aggregate('r', KD.r.recs, KD.r, 0);
    SOURCES.forEach(function (s) {
      if (s.kind !== 'r') return;
      var src = store.sources.get(s.id);
      if (src) out.r.bySource[s.id] = aggregate('r', src.records, KD.r, KD.r.range[s.id][0]);
    });
  }
  return out;
}

/* ---------- CSV export (spec 5) ---------- */
const EXTRAS = [
  { id: 'miasto', label: 'Miejscowość' }, { id: 'woj', label: 'Województwo' }, { id: 'ulica', label: 'Ulica' },
  { id: 'kod', label: 'Kod pocztowy' }, { id: 'forma', label: 'Forma prawna' }, { id: 'rodzaj', label: 'Rodzaj działalności' },
  { id: 'grp', label: 'Grupy specjalności' }, { id: 'spec', label: 'Specjalizacje' }, { id: 'emails', label: 'Inne e-maile' },
  { id: 'phones', label: 'Inne telefony' }, { id: 'src', label: 'Źródło' }, { id: 'stan', label: 'Ostatnia zmiana wpisu' },
  /* v2 (SPEC V2.4.3); `only` = offered (and honoured) for that kind only */
  { id: 'nz', label: 'Zakłady', only: 'p' }, { id: 'nk', label: 'Komórki', only: 'p' },
  { id: 'mobile', label: 'Telefon komórkowy' }, { id: 'telNorm', label: 'Telefon (znormalizowany)' },
  { id: 'telShared', label: 'Telefon wspólny (liczba wpisów)' }, { id: 'wpis', label: 'Data wpisu' }
];
const CORE_COLS = ['Nazwa', 'E-mail', 'Strona WWW', 'Telefon', 'NIP'];
/* x = per-row export data: merged phones / e-mails (duplicates by NIP), mobile, telNorm, shared-phone count */
function extraValue(r, id, x) {
  var j = function (a) { return a && a.length ? a.join('; ') : ''; };
  switch (id) {
    case 'miasto': return r.miasto; case 'woj': return r.woj; case 'ulica': return r.ulica; case 'kod': return r.kod;
    case 'forma': return r.forma;
    case 'rodzaj': return r.k === 'p' ? j(r.rodzaje) : j(r.rd);
    case 'grp': return r.k === 'p' ? j((r.grp || []).map(function (g) { return g === '?' ? 'Nieprzypisane' : (GROUPS[g] || g); })) : j(r.gz);
    case 'spec': return r.k === 'p' ? j((r.spec || []).map(function (c) { return c === '?' ? '' : (specName(c) || c); }).filter(Boolean)) : j(r.spec);
    case 'emails': return j(x.emails);
    case 'phones': return j(x.phones);
    case 'src': return SRC_BY_ID[r.src] ? SRC_BY_ID[r.src].label : r.src;
    case 'stan': return r.stan;
    case 'nz': return r.nz; case 'nk': return r.nk;
    case 'mobile': return x.mobile ? '48' + x.mobile : '';
    case 'telNorm': return x.telNorm || '';
    case 'telShared': return x.shared || '';
    case 'wpis': return r.wpis || '';
  }
  return '';
}
function resolveExtras(list, kind) {
  var out = [];
  (list || []).forEach(function (x) {
    var e = EXTRAS.find(function (y) { return y.id === x || y.label === x; });
    if (e && (!e.only || !kind || e.only === kind) && out.indexOf(e) < 0) out.push(e);
  });
  return EXTRAS.filter(function (e) { return out.indexOf(e) >= 0; });
}
function csvCell(v, sep) {
  if (v === null || v === undefined) return '';
  var s = String(v);
  if (s === '') return '';
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;    // neutralise spreadsheet formula injection
  if (s.indexOf(sep) >= 0 || /["\r\n]/.test(s) || /^\s|\s$/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}
/* NIP keys (placeholder NIPs excluded, A9) of the records an other list selects */
function listNips(list) {
  var set = new Set(), kd = KD[list.kind];
  if (!kd) return set;
  var ctx = getCtx(list.kind, list.state), nk = kd.der.nipKey;
  for (var i = 0; i < kd.recs.length; i++) if (ctx.match[i] && nk[i] !== null) set.add(nk[i]);
  return set;
}
function findLists(refs) {
  var out = [];
  (refs || []).forEach(function (x) {
    var l = L.lists.find(function (y) { return y.id === x || y.name === x; });
    if (l && out.indexOf(l) < 0) out.push(l);
  });
  return out;
}
/* export-side key of a phone value: its digits, or the raw text for a value without digits (so "-" and "." stay distinct values) */
function exportPhoneKey(t) { var d = t.replace(/\D+/g, ''); return d === '' ? t : d; }
const MERGE_CAP = 20;   // values of "Inne telefony" / "Inne e-maile" after merging duplicates by NIP (10 without)
/* One CSV row: the winner record i plus, for a group of duplicates, the other members (ascending indices) whose
   dropped phones / e-mails are merged into the optional columns (V2.4.3). */
function exportRowData(kd, i, members) {
  var recs = kd.recs, der = kd.der, w = recs[i], j;
  var seenP = new Set(), phones = [], seenE = new Set(), emails = [];
  var others = [];
  if (members) for (j = 0; j < members.length; j++) if (members[j] !== i) others.push(members[j]);
  if (w.tel) seenP.add(exportPhoneKey(w.tel));
  function addP(t) {
    var k = exportPhoneKey(t);
    if (seenP.has(k)) return;
    seenP.add(k);
    if (phones.length < MERGE_CAP) phones.push(t);
  }
  function addE(e) {
    if (!e || seenE.has(e)) return;
    seenE.add(e);
    if (emails.length < MERGE_CAP) emails.push(e);
  }
  if (w.email) seenE.add(w.email);
  (w.phones || []).forEach(addP);
  (w.emails || []).forEach(addE);
  for (j = 0; j < others.length; j++) {
    var o = recs[others[j]];
    if (o.tel) addP(o.tel);
    (o.phones || []).forEach(addP);
    addE(o.email);
    (o.emails || []).forEach(addE);
  }
  var mobile = der.mobile[i], mi = i, telNorm = der.telNorm[i], ti = i;
  for (j = 0; j < others.length && (mobile === null || telNorm === null); j++) {
    var g = others[j];
    if (mobile === null && der.mobile[g] !== null) { mobile = der.mobile[g]; mi = g; }
    if (telNorm === null && der.telNorm[g] !== null) { telNorm = der.telNorm[g]; ti = g; }
  }
  return { i: i, phones: phones, emails: emails, mobile: mobile, telNorm: telNorm, shared: telNorm !== null ? der.shared[ti] : 0 };
}
/* rows of the CSV in output order (sorted by name) after filter / exclusion / dedupe; each row = exportRowData */
function exportPlan(kind, state, opts) {
  var kd = KD[kind];
  if (!kd) return [];
  var ctx = getCtx(kind, state), recs = kd.recs, n = recs.length, nks = kd.der.nipKey;
  var excl = null;
  var exLists = findLists(opts.excludeLists);
  if (exLists.length) { excl = new Set(); exLists.forEach(function (l) { listNips(l).forEach(function (x) { excl.add(x); }); }); }
  var keep = new Uint8Array(n), i;
  for (i = 0; i < n; i++) {
    if (!ctx.match[i]) continue;
    if (excl && nks[i] !== null && excl.has(nks[i])) continue;
    keep[i] = 1;
  }
  var groups = null;
  if (opts.dedupe !== false) {
    groups = new Map();
    for (i = 0; i < n; i++) {
      if (!keep[i]) continue;
      var nk = nks[i];
      if (nk === null) continue;
      var r = recs[i], sc = (r.tel ? 4 : 0) + (r.email ? 2 : 0) + (r.www ? 1 : 0);
      var g = groups.get(nk);
      if (g === undefined) groups.set(nk, { win: i, sc: sc, members: null });
      else {
        if (g.members === null) g.members = [g.win];
        g.members.push(i);
        if (sc > g.sc) { keep[g.win] = 0; g.win = i; g.sc = sc; } else keep[i] = 0;
      }
    }
  }
  var order = getOrder(kd), out = [];
  for (var k = 0; k < order.length; k++) {
    var oi = order[k];
    if (!keep[oi]) continue;
    var gg = groups !== null && nks[oi] !== null ? groups.get(nks[oi]) : null;
    out.push({ kd: kd, i: oi, members: gg && gg.members ? gg.members : null });
  }
  return out;
}
/* returns indices into kd.recs, sorted by name, after filter / exclusion / dedupe */
function exportIndices(kind, state, opts) {
  return exportPlan(kind, state, opts).map(function (x) { return x.i; });
}
/* DATA_LOCK.ingest: set by the ingest queue while files are being read (A17) */
const DATA_LOCK = { ingest: false };
function exportCsvString(opts) {
  opts = opts || {};
  if (DATA_LOCK.ingest) throw new UserError('Trwa wczytywanie danych — poczekaj, aż się skończy (eksport byłby niepełny).');
  var kind = opts.kind === 'r' ? 'r' : 'p';
  var kd = KD[kind];
  var state = opts.state ? normState(kind, opts.state) : normState(kind, UI.S[kind]);
  var extras = resolveExtras(opts.extras, kind);
  var sep = opts.separator === ',' ? ',' : ';';
  var rows = [CORE_COLS.concat(extras.map(function (e) { return e.label; })).map(function (c) { return csvCell(c, sep); }).join(sep)];
  if (kd) {
    var plan = exportPlan(kind, state, opts);
    for (var i = 0; i < plan.length; i++) {
      var r = kd.recs[plan[i].i], x = exportRowData(kd, plan[i].i, plan[i].members);
      var cells = [cleanName(r.name), r.email, r.www, r.tel, r.nip];
      for (var e = 0; e < extras.length; e++) cells.push(extraValue(r, extras[e].id, x));
      rows.push(cells.map(function (c) { return csvCell(c, sep); }).join(sep));
    }
  }
  return (opts.bom === false ? '' : '﻿') + rows.join('\r\n') + '\r\n';
}
/* A14: facts for the export dialog hints (rows after filter / exclusion / dedupe) */
const JDG_PREFIX = 'działalność gospodarcza prowadzona przez osobę fizyczną';
function exportHintInfo(kind, state, opts) {
  var kd = KD[kind], out = { rows: 0, jdg: 0, withEmail: 0 };
  if (!kd) return out;
  var plan = exportPlan(kind, normState(kind, state), opts || {});
  out.rows = plan.length;
  for (var i = 0; i < plan.length; i++) {
    var r = kd.recs[plan[i].i];
    if (r.forma && r.forma.indexOf(JDG_PREFIX) === 0) out.jdg++;
    if (r.email) out.withEmail++;
  }
  return out;
}
function exportCount(kind, state, opts) { return KD[kind] ? exportPlan(kind, normState(kind, state), opts || {}).length : 0; }

/* ---------- Saved lead lists ---------- */
const LS_KEY = 'rpwdl-leadfilter-v1';
const L = { lists: [], seeded: false, seedVer: 0, storageOk: true, exportPrefs: null, lastOk: true };
function lsRead() { try { var t = localStorage.getItem(LS_KEY); return t ? JSON.parse(t) : null; } catch (e) { L.storageOk = false; return null; } }
function lsWrite() {
  L.lastOk = true;
  try {
    localStorage.setItem(LS_KEY, JSON.stringify({ v: 1, seeded: L.seeded, seedVer: L.seedVer, lists: L.lists, exportPrefs: L.exportPrefs }));
    return true;
  } catch (e) { L.storageOk = false; L.lastOk = false; return false; }
}
function newId() { return 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
/* One validator for everything that enters the list store (localStorage, imported file): only plain,
   bounded values survive, so a corrupt or hostile file can neither break the sidebar nor freeze the page. */
const MAX_LISTS = 500, SEED_ID = 'seed-podmioty-baza', SEED_VER = 2;
const ISO_STAMP_RE = /^\d{4}-\d{2}-\d{2}T[0-9:.]{5,16}Z$/;
function cleanList(x) {
  if (!x || typeof x !== 'object' || (x.kind !== 'p' && x.kind !== 'r') || typeof x.name !== 'string') return null;
  var name = x.name.trim().slice(0, 120);
  if (!name) return null;
  return {
    id: (typeof x.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(x.id)) ? x.id : newId(),
    name: name, kind: x.kind, state: normState(x.kind, x.state),
    note: typeof x.note === 'string' ? x.note.slice(0, 2000) : '',
    created: (typeof x.created === 'string' && ISO_STAMP_RE.test(x.created)) ? x.created : null,
    updated: (typeof x.updated === 'string' && ISO_STAMP_RE.test(x.updated)) ? x.updated : null
  };
}
function cleanLists(arr) {
  var out = [], ids = new Set();
  for (var i = 0; i < arr.length && out.length < MAX_LISTS; i++) {
    var l = cleanList(arr[i]);
    if (!l || ids.has(l.id)) continue;
    ids.add(l.id); out.push(l);
  }
  return out;
}
/* ready-made segments (SPEC V2.3). The base seed is v1 and stays unchanged; the others arrive with seedVer 2 */
function seedDefs() {
  return [
    { id: SEED_ID, name: 'Podmioty — segment bazowy', kind: 'p', state: defaultState('p'), note: 'Domyślny segment: aktywne podmioty, działalność ambulatoryjna i stacjonarna (poza szpitalną), grupy specjalności 0, 1, 2, 5, 6, 7, 9.', ver: 1 },
    { id: 'seed-podmioty-poz', name: 'POZ — podstawowa opieka zdrowotna', kind: 'p', ver: 2,
      state: Object.assign(blankState('p'), { sel: Object.assign(blankState('p').sel, { status: ['aktywny'], rodzaje: ['Ambulatoryjne świadczenia zdrowotne'], grp: ['0'] }) }),
      note: 'Aktywne podmioty z działalnością ambulatoryjną i co najmniej jedną aktywną komórką z grupy 0 „Podstawowa opieka zdrowotna” (lekarz POZ, pielęgniarka i położna POZ, nocna i świąteczna opieka, profilaktyka).' },
    { id: 'seed-podmioty-centra', name: 'Komercyjne centra wielospecjalistyczne (5+ poradni)', kind: 'p', ver: 2,
      state: Object.assign(blankState('p'), { sel: Object.assign(blankState('p').sel, { status: ['aktywny'], formType: ['komercyjna'] }), spec1Min: 5 }),
      note: 'Aktywne podmioty o formie komercyjnej z co najmniej 5 różnymi poradniami specjalistycznymi (grupa 1, bez stomatologii). Próg zmienisz w filtrze „Liczba różnych poradni specjalistycznych”.' },
    { id: 'seed-podmioty-nowe-12m', name: 'Nowe wpisy — 12 mies.', kind: 'p', ver: 2,
      state: Object.assign(blankState('p'), { sel: Object.assign(blankState('p').sel, { status: ['aktywny', 'nierozpoczety'] }), wpisRel: 12 }),
      note: 'Podmioty wpisane do rejestru w ciągu 12 miesięcy przed „Stan na dzień” wczytanych danych (także te, które jeszcze nie rozpoczęły działalności). Liczba odświeża się po każdym wczytaniu nowych danych.' }
  ];
}
function loadLists() {
  var d = lsRead();
  var had = false;
  if (d && Array.isArray(d.lists)) {
    L.lists = cleanLists(d.lists);
    L.seeded = !!d.seeded;
    L.seedVer = Number(d.seedVer) >= 2 ? Number(d.seedVer) : 1;
    L.exportPrefs = (d.exportPrefs && typeof d.exportPrefs === 'object') ? d.exportPrefs : null;
    had = true;
  }
  var changed = false, now = new Date().toISOString();
  if (!L.seeded) {
    /* first run: every seed */
    L.seeded = true; L.seedVer = SEED_VER; changed = true;
    seedDefs().forEach(function (s) { L.lists.push({ id: s.id, name: s.name, kind: s.kind, state: s.state, note: s.note, created: now, updated: now }); });
  } else if (L.seedVer < SEED_VER) {
    /* existing user: add each new seed once (never again after the user deleted it) */
    L.seedVer = SEED_VER; changed = true;
    seedDefs().forEach(function (s) {
      if (s.ver < 2 || L.lists.some(function (l) { return l.id === s.id; })) return;
      var nm = s.name;
      if (nameTaken(nm)) nm = s.name + ' (gotowy segment)';
      var k = 2; while (nameTaken(nm)) nm = s.name + ' (gotowy segment ' + (k++) + ')';
      L.lists.push({ id: s.id, name: nm, kind: s.kind, state: s.state, note: s.note, created: now, updated: now });
    });
  }
  if (changed) lsWrite();
}
/* another window of this page saved lists: merge its version in place (objects held by open dialogs stay valid) */
function reloadListsFromStorage() {
  var d = lsRead();
  if (!d || !Array.isArray(d.lists)) return false;
  var fresh = cleanLists(d.lists), byId = new Map();
  L.lists.forEach(function (l) { byId.set(l.id, l); });
  L.lists = fresh.map(function (f) {
    var cur = byId.get(f.id);
    return cur ? Object.assign(cur, f) : f;
  });
  L.seeded = L.seeded || !!d.seeded;
  return true;
}
/* a name that no other list uses (case-insensitive); ignoreId = the list being renamed */
function nameTaken(name, ignoreId) {
  var k = name.trim().toLocaleLowerCase('pl');
  return L.lists.some(function (l) { return l.id !== ignoreId && l.name.trim().toLocaleLowerCase('pl') === k; });
}
function addList(name, kind, state, note) {
  var now = new Date().toISOString();
  var l = { id: newId(), name: String(name).trim().slice(0, 120), kind: kind, state: normState(kind, state), note: String(note || '').slice(0, 2000), created: now, updated: now };
  L.lists.push(l); L.lastOk = lsWrite();
  return l;
}
function listById(id) { return L.lists.find(function (l) { return l.id === id; }) || null; }

/* ---------- Describe filters in Polish (for lists) ---------- */
const FACET_TITLE = {
  status: 'Status', rodzaje: 'Rodzaj działalności', grp: 'Grupy specjalności', spec: 'Specjalności', dz: 'Dziedziny', forma: 'Forma prawna',
  fn: 'Funkcje', woj: 'Województwa', src: 'Źródło', grupaPraktyk: 'Grupa praktyk', gz: 'Grupa zawodowa', typ: 'Typ praktyki', rodzaj: 'Rodzaj praktyki',
  rd: 'Rodzaj działalności', zakres: 'Zakres świadczeń', organ: 'Organ rejestrowy', formType: 'Typ formy'
};
const FORMTYPE_SHORT = { komercyjna: 'Komercyjna', publiczna: 'Publiczna', inna: 'Inna' };
function describeState(kind, st) {
  var s = normState(kind, st), out = [];
  FACET_IDS[kind].forEach(function (id) {
    var v = s.sel[id];
    if (v.length) out.push(FACET_TITLE[id] + ': ' + (v.length <= 2 ? v.map(function (x) { return id === 'fn' ? (x.slice(-1) === FN_EXACT ? x.slice(0, -1) + ' (tylko ten kod)' : x) : (id === 'formType' ? (FORMTYPE_SHORT[x] || x) : optLabel(kind, id, x)); }).join(', ') : v.length + ' wybrane'));
  });
  if (s.miasto.trim()) out.push('Miejscowość: ' + s.miasto.trim());
  var kk = [];
  if (s.kontakt.email) kk.push('e-mail'); if (s.kontakt.tel) kk.push('telefon'); if (s.kontakt.www) kk.push('www'); if (s.kontakt.nip) kk.push('NIP'); if (s.kontakt.mobile) kk.push('telefon komórkowy');
  if (kk.length) out.push('Ma: ' + kk.join(', '));
  if (s.q.trim()) out.push('Szukaj: ' + s.q.trim());
  if (s.stanOd) out.push('Stan od: ' + s.stanOd);
  if (kind === 'p' && s.spec1Min > 0) out.push('Poradnie specjalistyczne (bez stomatologii): min. ' + s.spec1Min);
  if (s.wpisRel > 0) out.push('Data wpisu: ostatnie ' + s.wpisRel + ' mies.');
  else if (s.wpisOd || s.wpisDo) out.push('Data wpisu ' + (s.wpisOd && s.wpisDo ? 'od ' + s.wpisOd + ' do ' + s.wpisDo : (s.wpisOd ? 'od ' + s.wpisOd : 'do ' + s.wpisDo)));
  return out.length ? out.join(' · ') : 'bez filtrów';
}

/* ---------- Ingestion ---------- */
function addSource(src) {
  store.sources.set(src.id, src);
}
/* limits: the real registers hold at most 170 000 records per file */
const MAX_RECORDS = 3000000, MAX_INFLATED = 6 * 1024 * 1024 * 1024;
/* a record without the register's top-level object carries nothing usable (and would only be a junk row) */
function hasRoot(obj, kind) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (kind === 'p') return !!obj.ksiegaPodmiotuLeczniczego && typeof obj.ksiegaPodmiotuLeczniczego === 'object';
  for (var k in obj) { if (k.indexOf('ksiega') === 0 && obj[k] && typeof obj[k] === 'object') return true; }
  return false;
}
function makeRecordScanner(srcDef, today, job) {
  var st = { recs: [], bad: 0, noName: 0, noNip: 0, contact: 0 };
  st.scanner = new ObjScanner(function (text) {
    var obj;
    try { obj = JSON.parse(text); } catch (e) { st.bad++; return; }
    if (!hasRoot(obj, srcDef.kind)) { st.bad++; return; }
    if (st.recs.length >= MAX_RECORDS) throw new UserError('Plik zawiera nieprawdopodobnie dużo rekordów (ponad ' + fmt(MAX_RECORDS) + ') — wygląda na uszkodzony.');
    try {
      var rec = srcDef.kind === 'p' ? extractP(obj, today) : extractR(obj, srcDef.id);
      st.recs.push(rec);
      if (rec.name === null) st.noName++;
      if (rec.nip === null) st.noNip++;
      if (rec.email || rec.tel) st.contact++;
    } catch (e) { st.bad++; }
    job.records = st.recs.length;
  });
  return st;
}
function finishSource(st, srcDef, file, reportDate, today, what) {
  if (!st.scanner.done) throw new UserError('Plik JSON' + what + ' jest ucięty lub uszkodzony (brak zamknięcia tablicy).');
  if (!st.recs.length && st.bad) throw new UserError('Plik' + what + ' nie zawiera rozpoznawalnych rekordów rejestru „' + srcDef.label + '” (pominięto ' + fmt(st.bad) + ' pozycji) — to chyba nie ten rejestr.');
  /* A4: a changed export format shows up as missing names / NIPs / contacts in most records - refuse it instead of
     silently replacing good data (n = 0 is a valid, really empty register such as Rpdlg) */
  var n = st.recs.length;
  if ((n >= 20 && (st.noName > n * 0.5 || st.noNip > n * 0.5)) || (n >= 50 && st.contact === 0)) {
    throw new UserError('Format pliku wygląda na zmieniony — dane nie zostały wczytane (' + srcDef.label + ': brak nazw / NIP / kontaktów w większości rekordów).');
  }
  pool.clear();
  return { id: srcDef.id, label: srcDef.label, kind: srcDef.kind, records: st.recs, count: st.recs.length, reportDate: reportDate, file: file.name, today: today, bad: st.bad };
}
/* A4: warning text when a new file replaces a loaded source with far fewer records or an older report; else null */
function replaceWarning(ns) {
  var old = store.sources.get(ns.id);
  if (!old) return null;
  var older = !!(old.reportDate && ns.reportDate && ns.reportDate < old.reportDate);
  if (!(ns.count < old.count * 0.5 || older)) return null;
  return ns.id + ': ' + fmt(old.count) + ' → ' + fmt(ns.count) + ' rekordów' + (old.reportDate ? '; poprzedni raport z ' + old.reportDate : '') + '.';
}
async function ingestRaw(file, srcDef, today, job) {
  var st = makeRecordScanner(srcDef, today, job);
  job.total = file.size; job.counter = { bytes: 0 };
  var s = file.stream().pipeThrough(countingTransform(job.counter));
  await consumeStream(s, st.scanner, job);
  return finishSource(st, srcDef, file, null, today, '');
}
async function ingestZip(file, today, job) {
  var entries = await readZipEntries(file);
  var data = null, info = null;
  entries.forEach(function (e) {
    var b = baseName(e.name);
    if (/^Wpisy_.*\.json$/i.test(b) && !data) data = e;
    else if (/^Info\.txt$/i.test(b)) info = e;
  });
  if (!data) throw new UserError('Archiwum nie zawiera pliku Wpisy_*.json — to chyba nie jest paczka z rejestru RPWDL.');
  var srcDef = srcFromName(data.name);
  if (!srcDef) throw new UserError('Nieznany plik rejestru w archiwum: ' + baseName(data.name) + '. Obsługiwane: ' + SOURCES.map(function (s) { return s.file; }).join(', ') + '.');
  job.setSource(srcDef);
  var reportDate = null;
  if (info) { try { reportDate = reportDateFrom(await readEntryText(file, info, 65536)); } catch (e) { /* optional */ } }
  var st = makeRecordScanner(srcDef, today, job);
  /* progress counts inflated bytes; the archive's own size declaration caps them */
  job.total = data.usize || data.csize; job.counter = { bytes: 0 };
  var limit = data.usize > 0 ? data.usize + Math.max(1048576, Math.round(data.usize * 0.01)) : MAX_INFLATED;
  var stream = await entryStream(file, data, job.counter, Math.min(limit, MAX_INFLATED));
  await consumeStream(stream, st.scanner, job);
  return finishSource(st, srcDef, file, reportDate, today, ' w archiwum');
}

/* ---------- Index file (spec 6) ---------- */
const INDEX_FORMAT = 'rpwdl-lead-index';
const INDEX_VERSION = 2, MAX_D_CHARS = 4000000;   // v2 adds wpis + the compact detail string d per record (V2.6)
function sourcesMeta() {
  var out = [];
  SOURCES.forEach(function (s) {
    var src = store.sources.get(s.id);
    if (src) out.push({ id: s.id, label: s.label, records: src.count, reportDate: src.reportDate, file: src.file, kind: s.kind, today: src.today, bad: src.bad || 0 });
  });
  return out;
}
async function buildIndexBlob(gzip, onProgress) {
  var metas = sourcesMeta();
  var todayVal = (metas.length && metas[0].today) || todayISO();
  var head = JSON.stringify({ format: INDEX_FORMAT, version: INDEX_VERSION, today: todayVal, createdAt: new Date().toISOString(), sources: metas,
    names: { spec: seen.spec, fn: seen.fn }, records: {} });
  head = head.slice(0, -2);          // drop the closing "}}" -> header line ends with  "records":{
  var blobs = [], parts = [head + '\n'], partChars = 0, done = 0, total = 0;
  ['p', 'r'].forEach(function (k) { if (KD[k]) total += KD[k].recs.length; });
  var kinds = ['p', 'r'];
  for (var ki = 0; ki < kinds.length; ki++) {
    var k = kinds[ki], recs = KD[k] ? KD[k].recs : [];
    parts.push('"' + k + '":[\n');
    for (var i = 0; i < recs.length; i += 1000) {
      var chunk = [], end = Math.min(recs.length, i + 1000);
      for (var j = i; j < end; j++) chunk.push(JSON.stringify(recs[j]));
      var s = chunk.join(',\n') + (end < recs.length ? ',\n' : '\n');
      parts.push(s); partChars += s.length; done += end - i;
      if (partChars > 20000000) { blobs.push(new Blob(parts)); parts = []; partChars = 0; }
      if (onProgress && (i / 1000) % 20 === 0) { onProgress(done, total); await yieldUI(); }
    }
    parts.push(k === 'p' ? '],\n' : ']\n');
  }
  parts.push('}}\n');
  blobs.push(new Blob(parts));
  var plain = new Blob(blobs, { type: 'application/json' });
  if (!gzip) return plain;
  if (typeof CompressionStream === 'undefined') throw new UserError('Ta przeglądarka nie obsługuje kompresji — zapisz indeks bez kompresji.');
  if (onProgress) onProgress(total, total, 'Kompresja…');
  var cs = plain.stream().pipeThrough(new CompressionStream('gzip'));
  var rd = cs.getReader(), chunks = [];
  for (;;) { var r = await rd.read(); if (r.done) break; chunks.push(r.value); }
  return new Blob(chunks, { type: 'application/gzip' });
}

/* line-oriented index reader; falls back to whole-text JSON.parse for foreign layouts */
class IndexReader {
  constructor() { this.buf = ''; this.header = null; this.cur = null; this.fallback = false; this.all = []; this.recs = { p: [], r: [] }; this.bad = 0; this.first = true; this.allLen = 0; }
  checkAll() { if (this.allLen > 450000000) throw new UserError('Plik indeksu jest zbyt duży do wczytania.'); }
  line(line) {
    if (this.header === null) {
      if (this.first) {
        this.first = false;
        if (/"records":\{$/.test(line)) {
          try { this.header = JSON.parse(line + '}}'); return; } catch (e) { /* fall through */ }
        }
        this.fallback = true; this.all.push(line + '\n'); return;
      }
    }
    if (this.fallback) { this.all.push(line + '\n'); return; }
    if (line === '"p":[') { this.cur = 'p'; return; }
    if (line === '"r":[') { this.cur = 'r'; return; }
    var c = line.charCodeAt(0);
    if (c === 93 /* ] */ || c === 125 /* } */) { this.cur = null; return; }
    if (!this.cur || line.trim() === '') return;
    if (line.charCodeAt(line.length - 1) === 44) line = line.slice(0, -1);
    try { this.recs[this.cur].push(JSON.parse(line)); } catch (e) { this.bad++; }
  }
  push(text) {
    if (this.fallback) { this.allLen += text.length; this.checkAll(); this.all.push(text); return; }
    this.buf += text;
    if (this.buf.length > MAX_OBJ_CHARS) throw new UserError('Plik indeksu zawiera nienormalnie długi wiersz — wygląda na uszkodzony.');
    var k;
    while ((k = this.buf.indexOf('\n')) >= 0) {
      var ln = this.buf.slice(0, k);
      this.buf = this.buf.slice(k + 1);
      this.line(ln.charCodeAt(ln.length - 1) === 13 ? ln.slice(0, -1) : ln);
      if (this.fallback) { this.all.push(this.buf); this.buf = ''; return; }
    }
  }
  finish() {
    if (!this.fallback && this.buf !== '') this.line(this.buf);
    if (this.fallback) {
      var txt = this.all.join('');
      var obj;
      try { obj = JSON.parse(txt); } catch (e) { throw new UserError('Plik indeksu jest uszkodzony lub zbyt duży do wczytania.'); }
      this.header = obj;
      this.recs = { p: A(O(obj.records).p), r: A(O(obj.records).r) };
    }
    return { header: this.header, recs: this.recs, bad: this.bad };
  }
}
/* An index file is untrusted input: rebuild every record from whitelisted keys with the expected types,
   so a malformed value can never throw later inside the facet builders or the CSV export. */
const MAX_ARR = 5000;
function idxStr(v, intern) { return (typeof v === 'string' && v !== '') ? (intern ? I(v) : v) : null; }
function idxArr(v, intern) {
  var out = [];
  if (!Array.isArray(v)) return out;
  for (var i = 0; i < v.length && out.length < MAX_ARR; i++) { var x = idxStr(v[i], intern); if (x !== null) out.push(x); }
  return out;
}
function dateOrNull(v) { return (typeof v === 'string' && DATE_RE.test(v)) ? v : null; }
function idxNum(v) { return (typeof v === 'number' && isFinite(v)) ? v : 0; }
function fixIndexRecord(r, kind) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  var wpis = dateOrNull(r.wpis);
  var dd = (typeof r.d === 'string' && r.d.length <= MAX_D_CHARS) ? r.d : null;
  var nip = typeof r.nip === 'string' ? r.nip.replace(/\D+/g, '') : '';
  nip = nip === '' ? null : nip;
  var stan = (typeof r.stan === 'string' && DATE_RE.test(r.stan)) ? r.stan : null;
  var status = idxStr(r.status, true) || (kind === 'p' ? 'aktywny' : '?');
  /* key order matches extractP / extractR, so a saved index re-exports byte for byte */
  if (kind === 'p') {
    return {
      k: 'p', src: idxStr(r.src, true), name: idxStr(r.name), nip: nip,
      email: idxStr(r.email), www: idxStr(r.www), tel: idxStr(r.tel), emails: idxArr(r.emails), phones: idxArr(r.phones),
      forma: idxStr(r.forma, true), woj: idxStr(r.woj, true), miasto: idxStr(r.miasto, true), ulica: idxStr(r.ulica), kod: idxStr(r.kod, true),
      status: status, stan: stan,
      rodzaje: idxArr(r.rodzaje, true), grp: idxArr(r.grp, true), spec: idxArr(r.spec, true), dz: idxArr(r.dz, true), fn: idxArr(r.fn, true),
      nz: idxNum(r.nz), nk: idxNum(r.nk),
      wpis: wpis, d: dd
    };
  }
  return {
    k: 'r', src: idxStr(r.src, true), name: idxStr(r.name), nip: nip,
    email: idxStr(r.email), www: idxStr(r.www), tel: idxStr(r.tel), phones: idxArr(r.phones),
    grupaPraktyk: idxStr(r.grupaPraktyk, true), typ: idxStr(r.typ, true), forma: idxStr(r.forma, true), organ: idxStr(r.organ, true),
    status: status, woj: idxStr(r.woj, true), miasto: idxStr(r.miasto, true), ulica: idxStr(r.ulica), kod: idxStr(r.kod, true), stan: stan,
    gz: idxArr(r.gz, true), rodzaj: idxArr(r.rodzaj, true), rd: idxArr(r.rd, true), spec: idxArr(r.spec, true), zakres: idxArr(r.zakres, true),
    wpis: wpis, d: dd
  };
}
async function ingestIndex(file, job, gz) {
  job.total = file.size; job.counter = { bytes: 0 };
  var s = file.stream().pipeThrough(countingTransform(job.counter));
  if (gz) {
    if (typeof DecompressionStream === 'undefined') throw new UserError('Ta przeglądarka nie obsługuje dekompresji — użyj aktualnej wersji Google Chrome.');
    s = s.pipeThrough(new DecompressionStream('gzip'));
  }
  var rd = s.getReader(), dec = new TextDecoder('utf-8', { stream: true }), ir = new IndexReader(), last = performance.now(), nrec = 0;
  for (;;) {
    var r = await rd.read();
    if (r.done) break;
    ir.push(dec.decode(r.value, { stream: true }));
    nrec = ir.recs.p.length + ir.recs.r.length; job.records = nrec;
    if (nrec > MAX_RECORDS * 2) throw new UserError('Plik indeksu zawiera nieprawdopodobnie dużo rekordów — wygląda na uszkodzony.');
    var now = performance.now();
    if (now - last > 100) { job.progress(); await yieldUI(); last = performance.now(); }
  }
  ir.push(dec.decode());
  var res = ir.finish();
  var hd = res.header;
  if (!hd || hd.format !== INDEX_FORMAT) throw new UserError('To nie jest plik indeksu zapisany przez to narzędzie.');
  if (hd.version !== 1 && hd.version !== 2) throw new UserError('Nieobsługiwana wersja indeksu (' + hd.version + ') — zaktualizuj narzędzie.');
  var v1 = hd.version === 1, createdDay = (typeof hd.createdAt === 'string' && DATE_RE.test(hd.createdAt.slice(0, 10))) ? hd.createdAt.slice(0, 10) : null;
  var metaById = Object.create(null);
  A(hd.sources).forEach(function (m) { if (m && m.id) metaById[m.id] = m; });
  var bySrc = Object.create(null);
  ['p', 'r'].forEach(function (kind) {
    res.recs[kind].forEach(function (rec) {
      var fr = fixIndexRecord(rec, kind);
      if (!fr) return;
      if (v1) { fr.wpis = null; fr.d = null; }
      var id = kind === 'p' ? 'Rpm' : fr.src;
      if (!SRC_BY_ID[id]) return;
      fr.src = id;
      (bySrc[id] = bySrc[id] || []).push(fr);
    });
  });
  var out = [];
  Object.keys(metaById).forEach(function (id) { if (SRC_BY_ID[id] && !bySrc[id] && metaById[id].records === 0) bySrc[id] = []; });
  Object.keys(bySrc).forEach(function (id) {
    var m = metaById[id] || {}, def = SRC_BY_ID[id];
    out.push({ id: id, label: def.label, kind: def.kind, records: bySrc[id], count: bySrc[id].length, reportDate: dateOrNull(m.reportDate),
      file: (typeof m.file === 'string' && m.file) ? m.file.slice(0, 200) : file.name, today: dateOrNull(m.today) || dateOrNull(hd.today), bad: 0, fromIndex: true, createdAt: createdDay });
  });
  if (!out.length) throw new UserError('Indeks nie zawiera żadnych rekordów.');
  var nm = O(hd.names);
  Object.keys(O(nm.spec)).forEach(function (k) { if (seen.spec[k] === undefined && typeof nm.spec[k] === 'string') seen.spec[k] = nm.spec[k].slice(0, 300); });
  Object.keys(O(nm.fn)).forEach(function (k) { if (seen.fn[k] === undefined && typeof nm.fn[k] === 'string') seen.fn[k] = nm.fn[k].slice(0, 300); });
  return { sources: out, today: dateOrNull(hd.today), bad: res.bad };
}

/* ---------- File type sniffing ---------- */
async function sniff(file) {
  var head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
  if (head.length >= 2 && head[0] === 0x50 && head[1] === 0x4B) return 'zip';
  if (head.length >= 2 && head[0] === 0x1F && head[1] === 0x8B) return 'gzip';
  var txt = new TextDecoder('utf-8').decode(head).replace(/^﻿/, '').trimStart();
  if (txt[0] === '[') return 'array';
  if (txt[0] === '{') return 'object';
  return 'unknown';
}

/* ---------- Record detail access (V2.5.1) ---------- */
/* state: 'ok' (d = parsed object) | 'none' (no detail stored: v1 index) | 'bad' (stored text does not parse) */
function detailOf(kind, i) {
  var kd = KD[kind], r = kd ? kd.recs[i] : null;
  if (!r) return { state: 'none', d: null };
  if (typeof r.d !== 'string') return { state: 'none', d: null };
  try {
    var d = JSON.parse(r.d);
    if (d && typeof d === 'object' && !Array.isArray(d)) return { state: 'ok', d: d };
  } catch (e) { /* fall through */ }
  return { state: 'bad', d: null };
}
function detailStats() {
  var out = { p: null, r: null };
  if (KD.p) {
    var p = { n: KD.p.recs.length, withD: 0, zakl: 0, jedn: 0, kom: 0, zx: 0, sc: 0 };
    for (var i = 0; i < KD.p.recs.length; i++) {
      var o = detailOf('p', i);
      if (o.state !== 'ok') continue;
      var d = o.d; p.withD++;
      var z = d.z || [];
      p.zakl += z.length; p.zx += d.zx || 0; p.sc += (d.sc || []).length;
      z.forEach(function (zz) {
        p.kom += (zz.k || []).length;
        (zz.j || []).forEach(function (jj) { p.jedn++; p.kom += (jj.k || []).length; });
      });
    }
    out.p = p;
  }
  if (KD.r) {
    var r = { n: KD.r.recs.length, withD: 0, acts: 0, wsp: 0, zw: 0, ad: 0 };
    var cnt = function (a) { r.acts++; r.ad += (a.ad || []).length; };
    for (var k = 0; k < KD.r.recs.length; k++) {
      var q = detailOf('r', k);
      if (q.state !== 'ok') continue;
      var e = q.d; r.withD++;
      (e.a || []).forEach(cnt);
      r.wsp += (e.w || []).length; r.zw += (e.zw || []).length;
      (e.w || []).forEach(function (w) { (w.a || []).forEach(cnt); });
    }
    out.r = r;
  }
  return out;
}
/* A7: age of the oldest loaded register data */
function dataInfo() {
  var oldest = null, n = 0;
  store.sources.forEach(function (src) {
    n++;
    var d = src.reportDate || src.today || src.createdAt || null;
    if (d && (oldest === null || d < oldest)) oldest = d;
  });
  var age = null;
  if (oldest !== null) age = Math.round((Date.parse(todayISO() + 'T00:00:00Z') - Date.parse(oldest + 'T00:00:00Z')) / 86400000);
  return { oldest: oldest, sources: n, ageDays: age, stale: age !== null && age > 30 };
}
/* members merged into window.__lf by the UI file (V2.8) */
const DATA_HOOK = {
  record: function (kind, i) {
    var kd = KD[kind], r = kd ? kd.recs[i] : null;
    if (!r) return null;
    var der = kd.der, o = Object.assign({}, r);
    o.i = i;
    o.nums = recordNums(r.tel, r.phones).map(function (x) { return x.n; });
    o.mobile = der.mobile[i]; o.telNorm = der.telNorm[i]; o.telShared = der.telNorm[i] !== null ? der.shared[i] : null;
    o.formType = der.formType ? der.formType[i] : null;
    o.spec1Count = der.spec1 ? der.spec1[i] : null;
    o.nipKey = der.nipKey[i];
    return o;
  },
  detail: function (kind, i) { return detailOf(kind, i).d; },
  /* the CSV rows as data (no text): [{i, phones: [...], emails: [...], mobile, telNorm, shared}] in output order */
  exportRows: function (o) {
    o = o || {};
    var kind = o.kind === 'r' ? 'r' : 'p', kd = KD[kind];
    if (!kd) return [];
    return exportPlan(kind, o.state ? normState(kind, o.state) : normState(kind, UI.S[kind]), o).map(function (x) { return exportRowData(kd, x.i, x.members); });
  },
  detailStats: detailStats,
  dataInfo: dataInfo,
  util: { parsePhone: parsePhone, addMonths: addMonths, cleanName: cleanName, nipKey: nipKey, formTypeOf: formTypeOf }
};
