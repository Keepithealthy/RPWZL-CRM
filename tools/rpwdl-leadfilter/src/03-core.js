
/* ======================================================================
   RPWDL Lead Filter - core: constants, helpers, extraction, streaming
   ====================================================================== */

/* ---------- Source table (spec section 1) ---------- */
const SOURCES = [
  ['Rpm', 'p', 'Podmioty lecznicze'],
  ['Rpz', 'r', 'Praktyki lekarskie indywidualne'],
  ['Rpzg', 'r', 'Praktyki lekarskie grupowe'],
  ['Rpzp', 'r', 'Praktyki pielęgniarskie indywidualne'],
  ['Rpzpg', 'r', 'Praktyki pielęgniarskie grupowe'],
  ['Rpf', 'r', 'Praktyki fizjoterapeutyczne indywidualne'],
  ['Rpfg', 'r', 'Praktyki fizjoterapeutyczne grupowe'],
  ['Rpdl', 'r', 'Praktyki diagnostów laboratoryjnych indywidualne'],
  ['Rpdlg', 'r', 'Praktyki diagnostów laboratoryjnych grupowe']
].map(function (a, i) { return { id: a[0], kind: a[1], label: a[2], file: 'Wpisy_' + a[0] + '.json', order: i }; });
const SRC_BY_ID = Object.create(null);
const SRC_BY_LOWER = Object.create(null);
SOURCES.forEach(function (s) { SRC_BY_ID[s.id] = s; SRC_BY_LOWER[s.id.toLowerCase()] = s; });
const KIND_LABEL = { p: 'Podmioty lecznicze', r: 'Praktyki zawodowe' };

class UserError extends Error {}

/* ---------- Small helpers ---------- */
const EMPTY = {};
function O(v) { return (v && typeof v === 'object') ? v : EMPTY; }
function A(v) { return Array.isArray(v) ? v : []; }
/* trim; empty -> null; numbers/booleans stringified */
function S(v) {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') {
    if (typeof v === 'number' || typeof v === 'boolean') v = String(v); else return null;
  }
  v = v.trim();
  return v === '' ? null : v;
}
function nipOf(v) {
  var s = S(v);
  if (s === null) return null;
  s = s.replace(/\D+/g, '');
  return s === '' ? null : s;
}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function D(v) { var s = S(v); return (s !== null && DATE_RE.test(s)) ? s : null; }
function activeAt(st, en, today) { return (st === null || st <= today) && (en === null || en >= today); }
function validEmail(v) {
  var s = S(v);
  if (s === null) return null;
  s = s.toLowerCase();
  return s.indexOf('@') >= 0 ? s : null;
}
/* digits-only key (SPEC 3.1.4 "distinct by digits-only"): phones without any digit all share the key '' (oracle and spec agree) */
function phoneKey(t) { return t.replace(/\D+/g, ''); }

/* string interning for categorical values (keeps memory low) */
const pool = new Map();
function I(v) {
  if (v === null || v === undefined) return null;
  var x = pool.get(v);
  if (x === undefined) {
    if (pool.size > 500000) pool.clear();
    pool.set(v, v); x = v;
  }
  return x;
}
function IA(a) { for (var i = 0; i < a.length; i++) a[i] = I(a[i]); return a; }

/* normalisation for searching: lowercase, no diacritics */
function norm(s) {
  if (s === null || s === undefined) return '';
  return String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l');
}

/* Polish collation key: compare with plain < / > */
const PL_ALPHA = 'aąbcćdeęfghijklłmnńoópqrsśtuvwxyzźż';
const PL_MAP = new Map();
for (let i = 0; i < PL_ALPHA.length; i++) PL_MAP.set(PL_ALPHA[i], String.fromCharCode(0xE000 + i));
function sortKey(s) {
  if (s === null || s === undefined) return '￿';
  var low = String(s).toLowerCase(), out = '';
  for (var i = 0; i < low.length; i++) {
    var c = low[i], m = PL_MAP.get(c);
    if (m === undefined) {
      var c2 = c.normalize('NFD')[0];
      m = PL_MAP.get(c2);
      if (m === undefined) m = c;
    }
    out += m;
  }
  return out;
}

function todayISO() {
  var d = new Date();
  function p(n) { return (n < 10 ? '0' : '') + n; }
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
/* thousands separator always (pl-PL alone leaves 4-digit numbers ungrouped: "2676"), no-break space like pl-PL */
function fmt(n) {
  var x = Number(n);
  if (!isFinite(x)) return String(n);
  var t = String(Math.round(Math.abs(x))).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
  return (x < 0 ? '-' : '') + t;
}
/* Polish noun forms: 1 -> one, 2-4 (but not 12-14) -> few, anything else -> many */
function plural(n, one, few, many) {
  n = Math.abs(Math.trunc(Number(n)) || 0);
  if (n === 1) return one;
  var m10 = n % 10, m100 = n % 100;
  return (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) ? few : many;
}
function fmtRecords(n) { return fmt(n) + ' ' + plural(n, 'rekord', 'rekordy', 'rekordów'); }
function fmtBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(0) + ' KB';
  if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB';
  return (b / 1073741824).toFixed(2) + ' GB';
}

/* names seen in the data (fallback labels) - persisted in the index file */
const seen = { spec: Object.create(null), fn: Object.create(null) };

/* ---------- Address ---------- */
/* plain (non-interned) address fields; addrFields interns the categorical ones for the compact record */
function addrRaw(a) {
  if (!a || typeof a !== 'object') return { woj: null, miasto: null, ulica: null, kod: null };
  var woj = S(a.wojewodztwo);
  woj = woj === null ? null : woj.toLowerCase();
  var street = [S(a.prefixUlicy), S(a.ulica)].filter(Boolean).join(' ');
  var bud = S(a.nrBudynku) || '';
  var lok = S(a.nrLokalu);
  var num = bud + (lok ? '/' + lok : '');
  var ul = (street + ' ' + num).trim();
  return { woj: woj, miasto: S(a.miejscowosc), ulica: ul === '' ? null : ul, kod: S(a.kodPocztowy) };
}
function addrFields(a) {
  var f = addrRaw(a);
  return { woj: I(f.woj), miasto: I(f.miasto), ulica: f.ulica, kod: I(f.kod) };
}
function firstObj() {
  for (var i = 0; i < arguments.length; i++) { var o = arguments[i]; if (o && typeof o === 'object') return o; }
  return null;
}

/* ---------- v2 pure helpers (SPEC V2.1) ---------- */
/* Polish numbering plan (Rozporzadzenie MC z 4.12.2024, Dz.U. 2024 poz. 1862): class of a 9-digit national number by its first two digits */
const PHONE_CLS = (function () {
  var t = new Array(100).fill('zly');
  function set(list, cls) { list.forEach(function (x) { if (typeof x === 'number') t[x] = cls; else for (var k = x[0]; k <= x[1]; k++) t[k] = cls; }); }
  set([45, 50, 51, 53, 57, 60, 66, 69, 72, 73, 78, 79, 88], 'kom');
  set([[12, 18], [22, 25], 29, [32, 34], [41, 44], 46, 48, 52, [54, 56], 58, 59, [61, 63], 65, 67, 68, 71, [74, 77], [81, 87], 89, 91, 94, 95], 'stac');
  set([20, 21, 26, 27, 28, 39, 47, 64, 70, 80], 'inny');
  return t;
})();
function phoneClass(n) {
  if (typeof n !== 'string' || n.length !== 9 || n.charCodeAt(0) === 48 || !/^\d{9}$/.test(n)) return 'zly';
  return PHONE_CLS[Number(n.slice(0, 2))];
}
const PH_SPACE_RE = /[   ]/g;
const PH_INVIS_RE = /[​-‏‪-‮⁠-⁤﻿]/g;
const PH_SEG_RE = /[,;|\n\r]|[ \t]+(?:lub|albo|oraz|i)[ \t]+/;
const PH_EXT_RE = /wew|ext|w\./;
/* every dialable national number found in a raw phone string, in order, distinct: [{n: '601234567', cls: 'kom'|'stac'|'inny'}] */
function parsePhone(raw) {
  var out = [];
  if (typeof raw !== 'string' || raw === '') return out;
  var t = raw.replace(PH_SPACE_RE, ' ').replace(PH_INVIS_RE, '').toLowerCase();
  var segs = t.split(PH_SEG_RE);
  for (var si = 0; si < segs.length; si++) {
    var g = segs[si];
    var m = PH_EXT_RE.exec(g);
    if (m) g = g.slice(0, m.index);
    var d = g.replace(/[^0-9]/g, ''), L = d.length, c;
    if (L === 9) c = [d];
    else if (L === 10 && d[0] === '0') c = [d.slice(1)];
    else if (L === 11 && d.slice(0, 2) === '48') c = [d.slice(2)];
    else if (L === 13 && d.slice(0, 4) === '0048') c = [d.slice(4)];
    else if (L === 18) c = [d.slice(0, 9), d.slice(9)];
    else continue;
    for (var ci = 0; ci < c.length; ci++) {
      var cls = phoneClass(c[ci]);
      if (cls === 'zly') continue;
      var dup = false;
      for (var oi = 0; oi < out.length; oi++) if (out[oi].n === c[ci]) { dup = true; break; }
      if (!dup) out.push({ n: c[ci], cls: cls });
    }
  }
  return out;
}
/* distinct dialable numbers of a record's tel + phones[] (tel first); fast path for the common 1-phone case */
function recordNums(tel, phones) {
  var out = [], seenN = null;
  function add(raw) {
    var p = parsePhone(raw);
    for (var i = 0; i < p.length; i++) {
      if (seenN === null) seenN = new Set();
      if (!seenN.has(p[i].n)) { seenN.add(p[i].n); out.push(p[i]); }
    }
  }
  if (tel) add(tel);
  if (phones) for (var j = 0; j < phones.length; j++) add(phones[j]);
  return out;
}
/* NIP usable as a dedupe / exclusion / shared-phone key: 10 digits, not one digit repeated (A9) */
function nipKey(nip) {
  if (typeof nip !== 'string' || !/^\d{10}$/.test(nip) || /^(\d)\1{9}$/.test(nip)) return null;
  return nip;
}
/* public / commercial / other from the legal form name (V2.1.5) */
const FT_PUBLIC_START = ['samodzielny publiczny zakład opieki zdrowotnej', 'jednostka budżetowa', 'instytut badawczy'];
const FT_COMM_START = ['działalność gospodarcza prowadzona przez osobę fizyczną', 'spółka', 'spółdzielnia'];
const ftMemo = new Map();
function formTypeOf(forma) {
  if (typeof forma !== 'string') return null;
  var hit = ftMemo.get(forma);
  if (hit !== undefined) return hit;
  var n = forma.toLowerCase(), res;
  if (FT_PUBLIC_START.some(function (s) { return n.indexOf(s) === 0; }) || n.indexOf('co najmniej 51%') >= 0) res = 'publiczna';
  else if (n.indexOf('bez celu osiągania zysku') >= 0 || n.indexOf('be celu osiągania zysku') >= 0) res = 'inna';
  else if (FT_COMM_START.some(function (s) { return n.indexOf(s) === 0; })) res = 'komercyjna';
  else res = 'inna';
  if (ftMemo.size < 5000) ftMemo.set(forma, res);
  return res;
}
/* distinct group-1 specialty clinic codes (dental 18xx excluded) among a record's active-komórka codes (V2.1.6) */
function spec1CountOf(spec) {
  var c = 0, seenC = null;
  if (!spec) return 0;
  for (var i = 0; i < spec.length; i++) {
    var s = spec[i];
    if (s.charCodeAt(0) !== 49 || s.slice(0, 2) === '18') continue;
    if (seenC === null) seenC = new Set();
    if (!seenC.has(s)) { seenC.add(s); c++; }
  }
  return c;
}
const CLEAN_NAME_DEL = /[­​-‏‪-‮⁠-⁤﻿]/g;
function cleanName(s) {
  if (s === null || s === undefined) return '';
  return String(s).replace(CLEAN_NAME_DEL, '').replace(/\s+/g, ' ').trim();
}
/* strict calendar validation of YYYY-MM-DD (the register filters treat anything else as "no restriction") */
function validIso(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  var y = +s.slice(0, 4), m = +s.slice(5, 7), d = +s.slice(8, 10);
  return m >= 1 && m <= 12 && d >= 1 && d <= daysIn(y, m);
}
function daysIn(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
/* subtract (m < 0) / add months, keeping the day and clamping it to the target month */
function addMonths(iso, m) {
  if (!validIso(iso)) return null;
  var y = +iso.slice(0, 4), mo = +iso.slice(5, 7), d = +iso.slice(8, 10);
  var t = y * 12 + (mo - 1) + Math.trunc(m);
  var ny = Math.floor(t / 12), nm = t - ny * 12 + 1;
  d = Math.min(d, daysIn(ny, nm));
  function p2(n) { return (n < 10 ? '0' : '') + n; }
  return String(ny).padStart(4, '0') + '-' + p2(nm) + '-' + p2(d);
}

/* ---------- Extraction: podmioty (spec 3.1) ---------- */
function isJunkDz(v) {
  return v === null || /^\d+$/.test(v) || v === '-' || /brak/i.test(v) || /nieprawid/i.test(v);
}

function extractP(r, today) {
  var kp = O(O(r).ksiegaPodmiotuLeczniczego);
  var pl = O(kp.podmiotLeczniczy);
  var plStart = D(pl.dataRozpoczeciaDzialalnosci), plEnd = D(pl.dataZakonczeniaDzialalnosci);
  var zs = A(pl.zakladyLecznicze);
  var cands = [pl.daneKontaktowe];
  var rodzaje = new Set(), grp = new Set(), spec = new Set(), dz = new Set(), fn = new Set();
  var nz = 0, nk = 0, firstZ = null;

  function scopes(list) {
    var l = A(list);
    for (var i = 0; i < l.length; i++) {
      var s = O(l[i]);
      var d = S(O(s.dziedzinaMedycyny).nazwa);
      if (!isJunkDz(d)) dz.add(I(d));
      var fo = O(s.funkcjaOchronyZdrowia);
      var kod = S(fo.kod);
      if (kod !== null) {
        fn.add(I(kod));
        var fnm = S(fo.nazwa);
        if (fnm !== null && seen.fn[kod] === undefined) seen.fn[kod] = fnm;
      }
    }
  }
  function processK(k0) {
    var k = O(k0);
    if (!activeAt(D(k.dataRozpoczeciaDzialalnosci), D(k.dataZakonczeniaDzialalnosci), today)) return;
    nk++;
    cands.push(k.daneKontaktowe);
    var sp = O(k.specjalnoscKomorkiOrganizacyjnej);
    var code = S(sp.kod);
    if (code === null) { spec.add('?'); grp.add('?'); }
    else {
      spec.add(I(code));
      grp.add(/^[0-9]/.test(code) ? code[0] : '?');
      var nm = S(sp.nazwa);
      if (nm !== null && seen.spec[code] === undefined) seen.spec[code] = nm;
    }
    scopes(k.zakresySwiadczenZdrowotnych);
  }

  for (var zi = 0; zi < zs.length; zi++) {
    var z = O(zs[zi]);
    if (!activeAt(D(z.dataRozpoczeciaDzialalnosci), D(z.dataZakonczeniaDzialalnosci), today)) continue;
    nz++;
    if (firstZ === null) firstZ = z;
    var rn = S(O(z.rodzajWykonywanejDzialalnosci).nazwa);
    if (rn !== null) rodzaje.add(I(rn));
    cands.push(z.daneKontaktowe);
    var js = A(z.jednostkiOrganizacyjne);
    for (var ji = 0; ji < js.length; ji++) {
      var j = O(js[ji]);
      if (!activeAt(D(j.dataRozpoczeciaDzialalnosci), D(j.dataZakonczeniaDzialalnosci), today)) continue;
      cands.push(j.daneKontaktowe);
      scopes(j.zakresySwiadczenZdrowotnych);
      var jk = A(j.komorkiOrganizacyjne);
      for (var ki = 0; ki < jk.length; ki++) processK(jk[ki]);
    }
    var zk = A(z.komorkiOrganizacyjne);
    for (var kj = 0; kj < zk.length; kj++) processK(zk[kj]);
  }

  var status;
  if (plEnd !== null && plEnd < today) status = 'zakonczony';
  else if (plStart !== null && plStart > today) status = 'nierozpoczety';
  else if (zs.length >= 1 && nz === 0) status = 'zakonczony';
  else status = 'aktywny';

  /* contact */
  var email = null, www = null, tel = null, emails = [], phones = [], pk = new Set();
  for (var ci = 0; ci < cands.length; ci++) {
    var c = O(cands[ci]);
    var em = validEmail(c.adresEmail), w = S(c.adresStronyInternetowej), t = S(c.nrTelefonu);
    if (em !== null) {
      if (email === null) email = em;
      if (emails.length < 10 && emails.indexOf(em) < 0) emails.push(em);
    }
    if (w !== null && www === null) www = w;
    if (t !== null) {
      if (tel === null) tel = t;
      var key = phoneKey(t);
      if (phones.length < 10 && !pk.has(key)) { pk.add(key); phones.push(t); }
    }
  }

  /* address */
  var adr = firstObj(pl.adresSiedzibyPodmiotuLeczniczego, pl.adresDoKorespondencjiPodmiotuLeczniczego, firstZ ? firstZ.adres : null);
  var af = addrFields(adr);

  var rec = {
    k: 'p', src: 'Rpm',
    name: S(pl.nazwaPodmiotuLeczniczego), nip: nipOf(pl.numerNip),
    email: email, www: www, tel: tel, emails: emails, phones: phones,
    forma: I(S(O(pl.formaOrganizacyjnoPrawna).nazwa)),
    woj: af.woj, miasto: af.miasto, ulica: af.ulica, kod: af.kod,
    status: status, stan: D(O(r).stanNaDzien),
    rodzaje: Array.from(rodzaje), grp: Array.from(grp), spec: Array.from(spec),
    dz: Array.from(dz), fn: Array.from(fn), nz: nz, nk: nk,
    wpis: D(O(O(r).ksiegaPodmiotuLeczniczego).dataWpisu), d: null
  };
  try { rec.d = encDetail(detailP(r, rec, today)); } catch (e) { rec.d = null; }
  return rec;
}

/* ---------- Extraction: praktyki (spec 3.2) ---------- */
const ZAKRES = [
  ['opisZakresuDiagnostycznego', 'Diagnostyczne', 0],
  ['opisZakresuLeczniczego', 'Lecznicze', 0],
  ['opisZakresuRehabilitacyjnego', 'Rehabilitacyjne', 0],
  ['opisZakresuPielegniarskiego', 'Pielęgnacyjne', 0],
  ['opisZakresuEdukacjiZdrowotnejIPromocjiZdrowia', 'Edukacja zdrowotna i promocja zdrowia', 0],
  ['opisZakresuMedycznychCzynnosciRatunkowych', 'Medyczne czynności ratunkowe', 0],
  ['opisZakresuCertyfikacjiMedycznej', 'Uprawnienia do wydawania orzeczeń lekarskich', 0],
  ['opisPozostalegoZakresuUdzielaniaSwiadczen', 'Pozostałe', 0],
  ['czyCzynnosciMedycynyLaboratoryjnejWykonywaneSaZgodnieZeStandardamiOrganizacyjnymiPoct', 'Wykonywanie czynności medycyny laboratoryjnej zgodnie ze standardami organizacyjnymi POCT', 1],
  ['czyPobieranyJestMaterialBiologicznyDoBadanLaboratoryjnych', 'Pobieranie materiału biologicznego do badań laboratoryjnych', 1],
  ['czyWydawaneSaOpinieIOrzeczeniaZZakresuMedycynyLaboratoryjnej', 'Wydawanie opinii i orzeczeń z zakresu medycyny laboratoryjnej', 1]
];
/* In the register these flags are the strings "Tak"/"Nie" (and may be real booleans). */
function flagTrue(v) {
  if (v === true) return true;
  if (typeof v === 'string') return /^(tak|true|1|yes)$/i.test(v.trim());
  return false;
}
const PHONE_FIELDS = ['adresUdzielaniaSwiadczen', 'adresUdzielaniaSwiadczenWMiejscuWezwania', 'adresUdzielaniaSwiadczenWZakladzieLeczniczym', 'adresPrzechowywaniaDokumentacjiMedycznej'];

function pushDistinct(arr, v) { if (v !== null && arr.indexOf(v) < 0) arr.push(v); }

function extractR(r, srcId) {
  r = O(r);
  var root = EMPTY;
  for (var key in r) { if (key.indexOf('ksiega') === 0) { root = O(r[key]); break; } }
  var pz = O(root.praktykaZawodowa);
  var ws = A(root.wspolnicyPraktykiGrupowej);
  var acts = A(pz.aktywnosciMedyczne).slice();
  for (var wi = 0; wi < ws.length; wi++) {
    var wa = A(O(ws[wi]).aktywnosciMedyczne);
    for (var wj = 0; wj < wa.length; wj++) acts.push(wa[wj]);
  }
  var name = [S(pz.imie), S(pz.drugieImie), S(pz.nazwaLubNazwisko)].filter(Boolean).join(' ');
  var nip = nipOf(pz.numerNip);
  if (nip === null) { for (var ni = 0; ni < ws.length; ni++) { var wn = nipOf(O(ws[ni]).numerNip); if (wn !== null) { nip = wn; break; } } }

  var dk = O(root.daneKontaktowe);
  var rootTel = S(dk.nrTelefonu);
  var tel = null, phones = [], pk = new Set();
  function addPhone(t) {
    if (t === null) return;
    var key = phoneKey(t);
    if (phones.length < 10 && !pk.has(key)) { pk.add(key); phones.push(t); }
  }
  addPhone(rootTel);
  var gz = [], rodzaj = [], rd = [], spec = [], zakres = [];
  for (var ai = 0; ai < acts.length; ai++) {
    var a = O(acts[ai]);
    for (var pf = 0; pf < PHONE_FIELDS.length; pf++) {
      var t = S(O(a[PHONE_FIELDS[pf]]).nrTelefonu);
      if (t !== null) { if (tel === null) tel = t; addPhone(t); }
    }
    var tp = S(O(a.typPraktykiZawodowej).nazwa); if (tp !== null) pushDistinct(rodzaj, I(tp));
    var ta = S(O(a.typAktywnosci).nazwa); if (ta !== null) pushDistinct(rd, I(ta));
    var zk = O(a.zakresUdzielanychSwiadczen);
    for (var zi = 0; zi < ZAKRES.length; zi++) {
      var zd = ZAKRES[zi], v = zk[zd[0]];
      var on = zd[2] === 1 ? flagTrue(v) : (typeof v === 'string' ? v.trim() !== '' : v === true);
      if (on) pushDistinct(zakres, zd[1]);
    }
  }
  if (tel === null) tel = rootTel;

  var g0 = S(O(pz.grupaZawodowa).nazwa); if (g0 !== null) pushDistinct(gz, I(g0));
  var sp0 = A(pz.specjalizacja);
  for (var si = 0; si < sp0.length; si++) { var sn = S(O(O(sp0[si]).typSpecjalizacji).nazwa); if (sn !== null) pushDistinct(spec, I(sn)); }
  for (var wk = 0; wk < ws.length; wk++) {
    var w = O(ws[wk]);
    var gw = S(O(w.grupaZawodowa).nazwa); if (gw !== null) pushDistinct(gz, I(gw));
    var spw = A(w.specjalizacja);
    for (var sj = 0; sj < spw.length; sj++) { var sn2 = S(O(O(spw[sj]).typSpecjalizacji).nazwa); if (sn2 !== null) pushDistinct(spec, I(sn2)); }
  }

  var adr = firstObj(O(pz.adresDoKorespondencji).adres, acts.length ? O(O(acts[0]).adresUdzielaniaSwiadczen).adres : null);
  var af = addrFields(adr);

  var rec = {
    k: 'r', src: srcId,
    name: name === '' ? null : name, nip: nip,
    email: validEmail(dk.adresEmail), www: S(dk.adresStronyInternetowej), tel: tel, phones: phones,
    grupaPraktyk: I(S(O(root.grupaPraktykiZawodowej).nazwa)),
    typ: I(S(O(root.typPraktykiZawodowej).nazwa)),
    forma: I(S(O(root.formaOrganizacyjnoPrawna).nazwa)),
    organ: I(S(O(root.organRejestrowy).nazwa)),
    status: I(S(r.statusWpisuWRejestrze) || '?'),
    woj: af.woj, miasto: af.miasto, ulica: af.ulica, kod: af.kod,
    stan: D(r.stanNaDzien),
    gz: gz, rodzaj: rodzaj, rd: rd, spec: spec, zakres: zakres,
    wpis: D(O(root.informacjeOWpisieDoRejestru).dataWpisu), d: null
  };
  try { rec.d = encDetail(detailR(r, rec)); } catch (e) { rec.d = null; }
  return rec;
}

/* ---------- Compact per-record detail for the record card (SPEC V2.5.1) ---------- */
/* One-byte storage: every UTF-16 code unit above U+00FF becomes \uXXXX, so V8 keeps the string in one byte per character */
function encDetail(o) {
  var s = JSON.stringify(o);
  return /[Ā-￿]/.test(s) ? s.replace(/[Ā-￿]/g, function (c) { return '\\u' + (c.charCodeAt(0) + 0x10000).toString(16).slice(1); }) : s;
}
function addrText(a) {
  if (!a || typeof a !== 'object') return null;
  var f = addrRaw(a);
  var city = [f.kod, f.miasto].filter(Boolean).join(' ');
  var parts = [f.ulica, city || null, f.woj ? 'woj. ' + f.woj : null].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}
function contactOf(dk) {
  if (!dk || typeof dk !== 'object') return null;
  var c = [S(dk.adresEmail), S(dk.adresStronyInternetowej), S(dk.nrTelefonu)];
  return (c[0] === null && c[1] === null && c[2] === null) ? null : c;
}
/* omission rule: null, empty array and 0 are left out */
function put(o, k, v) {
  if (v === null || v === undefined || v === 0 || (Array.isArray(v) && v.length === 0)) return;
  o[k] = v;
}
/* indices (into the record's dz / fn arrays) of a unit's scopes, distinct, first appearance, unknown values skipped */
function scopeIdx(list, rdz, rfn, o) {
  var l = A(list), dz = [], fn = [];
  for (var i = 0; i < l.length; i++) {
    var s = l[i];
    if (!s || typeof s !== 'object') continue;
    var d = S(O(s.dziedzinaMedycyny).nazwa);
    if (d !== null) { var di = rdz.indexOf(d); if (di >= 0 && dz.indexOf(di) < 0) dz.push(di); }
    var k = S(O(s.funkcjaOchronyZdrowia).kod);
    if (k !== null) { var fi = rfn.indexOf(k); if (fi >= 0 && fn.indexOf(fi) < 0) fn.push(fi); }
  }
  put(o, 'dz', dz); put(o, 'fn', fn);
}
function detailP(r, rec, today) {
  var ks = O(O(r).ksiegaPodmiotuLeczniczego), pl = O(ks.podmiotLeczniczy);
  var d = {};
  put(d, 'ks', S(ks.nrKsiegiRejestrowej)); put(d, 'zm', D(ks.dataZmiany)); put(d, 'wykr', D(ks.dataWykresleniaZRejestru));
  put(d, 'org', S(ks.nazwaOrganuRejestrowego));
  put(d, 'st', D(pl.dataRozpoczeciaDzialalnosci)); put(d, 'en', D(pl.dataZakonczeniaDzialalnosci));
  put(d, 'tw', S(pl.nazwaPodmiotuTworzacegoPodmiotLeczniczy));
  put(d, 'sie', addrText(pl.adresSiedzibyPodmiotuLeczniczego)); put(d, 'kor', addrText(pl.adresDoKorespondencjiPodmiotuLeczniczego));
  put(d, 'c', contactOf(pl.daneKontaktowe));
  var sc = [], scl = A(pl.stronyUmowySpolkiCywilnej);
  for (var i = 0; i < scl.length; i++) {
    var s = scl[i];
    if (!s || typeof s !== 'object') continue;
    var nm = [S(s.imie), S(s.nazwisko)].filter(Boolean).join(' ');
    sc.push([nm === '' ? null : nm, nipOf(s.numerNip)]);
  }
  put(d, 'sc', sc);
  var rodz = rec.rodzaje, rdz = rec.dz, rfn = rec.fn, zs = A(pl.zakladyLecznicze), zl = [], zx = 0, zi2 = [];
  function komorka(k, parentAddr) {
    var o = {};
    put(o, 'n', S(k.nazwaKomorkiOrganizacyjnej)); put(o, 's', S(O(k.specjalnoscKomorkiOrganizacyjnej).kod));
    put(o, 'c', contactOf(k.daneKontaktowe));
    var a = addrText(k.adres); if (a !== null && a !== parentAddr) o.a = a;
    scopeIdx(k.zakresySwiadczenZdrowotnych, rdz, rfn, o);
    var lo = O(k.informacjeOLiczbieLozek).liczbaLozekOgolem;
    if (typeof lo === 'number' && isFinite(lo) && lo > 0) put(o, 'lo', Math.trunc(lo));
    return o;
  }
  function active(x) { return activeAt(D(x.dataRozpoczeciaDzialalnosci), D(x.dataZakonczeniaDzialalnosci), today); }
  for (var zi = 0; zi < zs.length; zi++) {
    var z = zs[zi];
    if (!z || typeof z !== 'object') continue;
    if (!active(z)) {
      zx++;
      if (zi2.length < 100) {   /* UI-2: compact summary of an inactive / not-yet-started zaklad (no komorki) */
        var io = {}, ir = S(O(z.rodzajWykonywanejDzialalnosci).nazwa), ijl = A(z.jednostkiOrganizacyjne), ijn = [];
        put(io, 'n', S(z.nazwaZakladuLeczniczego)); put(io, 'rg', S(z.numerRegon));
        if (ir !== null) { var iri = rodz.indexOf(ir); if (iri >= 0) io.r = iri; }
        put(io, 'a', addrText(z.adres)); put(io, 'c', contactOf(z.daneKontaktowe));
        put(io, 'st', D(z.dataRozpoczeciaDzialalnosci)); put(io, 'en', D(z.dataZakonczeniaDzialalnosci));
        for (var ij = 0; ij < ijl.length && ijn.length < 20; ij++) { var ijo = ijl[ij]; if (ijo && typeof ijo === 'object') { var ijx = S(ijo.nazwaJednostkiOrganizacyjnej); if (ijx !== null) ijn.push(ijx); } }
        put(io, 'jn', ijn);
        /* UI-2: a zaklad that starts after the data date keeps its komorki (name, specialty, scopes) - the use case is new entries; ended ones do not */
        var ist = D(z.dataRozpoczeciaDzialalnosci);
        if (ist !== null && ist > today) {
          var ik = [], ikn = 0;
          var addK = function (list) { for (var q = 0; q < list.length; q++) { var kq = list[q]; if (!kq || typeof kq !== 'object') continue; if (ik.length < 60) ik.push(komorka(kq, io.a === undefined ? null : io.a)); else ikn++; } };
          addK(A(z.komorkiOrganizacyjne));
          for (var iq = 0; iq < ijl.length; iq++) { if (ijl[iq] && typeof ijl[iq] === 'object') addK(A(ijl[iq].komorkiOrganizacyjne)); }
          put(io, 'k', ik); if (ikn) io.kx = ikn;
        }
        zi2.push(io);
      }
      continue;
    }
    var za = addrText(z.adres), zo = {};
    put(zo, 'n', S(z.nazwaZakladuLeczniczego)); put(zo, 'rg', S(z.numerRegon));
    var rn = S(O(z.rodzajWykonywanejDzialalnosci).nazwa);
    if (rn !== null) { var ri = rodz.indexOf(rn); if (ri >= 0) zo.r = ri; }
    put(zo, 'a', za); put(zo, 'c', contactOf(z.daneKontaktowe));
    var jl = [], js = A(z.jednostkiOrganizacyjne);
    for (var ji = 0; ji < js.length; ji++) {
      var j = js[ji];
      if (!j || typeof j !== 'object' || !active(j)) continue;
      var ja = addrText(j.adres), jo = {};
      put(jo, 'n', S(j.nazwaJednostkiOrganizacyjnej)); put(jo, 'c', contactOf(j.daneKontaktowe));
      if (ja !== null && ja !== za) jo.a = ja;
      scopeIdx(j.zakresySwiadczenZdrowotnych, rdz, rfn, jo);
      var pa = ja !== null ? ja : za, jk = [], jkl = A(j.komorkiOrganizacyjne);
      for (var ki = 0; ki < jkl.length; ki++) { var kk = jkl[ki]; if (kk && typeof kk === 'object' && active(kk)) jk.push(komorka(kk, pa)); }
      put(jo, 'k', jk);
      jl.push(jo);
    }
    put(zo, 'j', jl);
    var zk = [], zkl = A(z.komorkiOrganizacyjne);
    for (var kj = 0; kj < zkl.length; kj++) { var k2 = zkl[kj]; if (k2 && typeof k2 === 'object' && active(k2)) zk.push(komorka(k2, za)); }
    put(zo, 'k', zk);
    zl.push(zo);
  }
  put(d, 'z', zl); put(d, 'zx', zx); put(d, 'zi', zi2);
  return d;
}
function specsOf(o) {
  var l = A(o.specjalizacja), out = [];
  for (var i = 0; i < l.length; i++) {
    var s = l[i];
    if (!s || typeof s !== 'object') continue;
    var t = S(O(s.typSpecjalizacji).nazwa);
    if (t !== null) out.push([t, S(O(s.stopienSpecjalizacji).nazwa)]);
  }
  return out;
}
function actDetail(a, rodzaj, rd) {
  var o = {}, t = S(O(a.typPraktykiZawodowej).nazwa), ta = S(O(a.typAktywnosci).nazwa);
  if (t !== null) { var ti = rodzaj.indexOf(t); if (ti >= 0) o.t = ti; }
  if (ta !== null) { var tai = rd.indexOf(ta); if (tai >= 0) o.ta = tai; }
  var dz = [], dl = A(a.dziedzinyMedycyny);
  for (var i = 0; i < dl.length; i++) {
    var dn = S(O(dl[i]).nazwa);
    if (dn !== null && dz.indexOf(dn) < 0) dz.push(dn);
  }
  put(o, 'dz', dz);
  var zk = O(a.zakresUdzielanychSwiadczen), mask = 0;
  for (var zi = 0; zi < ZAKRES.length; zi++) {
    var zd = ZAKRES[zi], v = zk[zd[0]];
    var on = zd[2] === 1 ? flagTrue(v) : (typeof v === 'string' ? v.trim() !== '' : v === true);
    if (on) mask |= (1 << zi);
  }
  put(o, 'zk', mask);
  var ad = [];
  for (var pf = 0; pf < PHONE_FIELDS.length; pf++) {
    var x = a[PHONE_FIELDS[pf]];
    if (!x || typeof x !== 'object') continue;
    var row = [pf, addrText(x.adres), S(x.nrTelefonu)];
    if (pf === 2) { row.push(S(x.nazwaZakladuLeczniczego)); row.push(S(x.nrRegonZakladuLeczniczego)); }
    for (var q = 1; q < row.length; q++) if (row[q] !== null) { ad.push(row); break; }
  }
  put(o, 'ad', ad);
  return o;
}
function actsDetail(list, rodzaj, rd) {
  var l = A(list), out = [];
  for (var i = 0; i < l.length; i++) { var a = l[i]; if (a && typeof a === 'object') out.push(actDetail(a, rodzaj, rd)); }
  return out;
}
function detailR(r, rec) {
  r = O(r);
  var root = EMPTY;
  for (var key in r) { if (key.indexOf('ksiega') === 0) { root = O(r[key]); break; } }
  var pz = O(root.praktykaZawodowa), d = {};
  put(d, 'ks', S(O(root.nrKsiegiRejestrowej).wartosc));
  put(d, 'zm', D(O(root.informacjeOWpisieDoRejestru).dataZmiany));
  put(d, 'wykr', D(O(root.informacjeOWykresleniuZRejestru).dataWykresleniaZRejestru));
  put(d, 'st', D(pz.dataRozpoczeciaDzialalnosci)); put(d, 'en', D(pz.dataZakonczeniaDzialalnosci));
  put(d, 'tyt', S(O(pz.tytulZawodowy).nazwa)); put(d, 'npwz', S(pz.numerPrawaWykonywaniaZawodu));
  put(d, 'kor', addrText(O(pz.adresDoKorespondencji).adres)); put(d, 'c', contactOf(root.daneKontaktowe));
  put(d, 'sp', specsOf(pz));
  put(d, 'a', actsDetail(pz.aktywnosciMedyczne, rec.rodzaj, rec.rd));
  var wl = [], ws = A(root.wspolnicyPraktykiGrupowej);
  for (var i = 0; i < ws.length; i++) {
    var w = ws[i];
    if (!w || typeof w !== 'object') continue;
    var wo = {}, nm = [S(w.imie), S(w.drugieImie), S(w.nazwaLubNazwisko)].filter(Boolean).join(' ');
    put(wo, 'n', nm === '' ? null : nm); put(wo, 'nip', nipOf(w.numerNip));
    put(wo, 'gz', S(O(w.grupaZawodowa).nazwa)); put(wo, 'tyt', S(O(w.tytulZawodowy).nazwa));
    put(wo, 'npwz', S(w.numerPrawaWykonywaniaZawodu)); put(wo, 'sp', specsOf(w));
    put(wo, 'a', actsDetail(w.aktywnosciMedyczne, rec.rodzaj, rec.rd));
    wl.push(wo);
  }
  put(d, 'w', wl);
  var zw = [], zl = A(root.zawieszeniaProwadzonejDzialalnosci);
  for (var zi = 0; zi < zl.length; zi++) {
    var oz = O(zl[zi]).okresZawieszenia;
    if (oz && typeof oz === 'object') zw.push([D(oz.dataOd), D(oz.dataDo)]);
  }
  put(d, 'zw', zw);
  return d;
}

/* ---------- Streaming JSON array scanner (spec 1) ---------- */
/* Feeds on text chunks; calls onObj(text) for each complete top-level object of the
   top-level array. Tracks string/escape state and a bracket stack (so a stray or missing
   bracket is reported instead of silently desynchronising); never holds more than the
   current object in memory. */
const MAX_OBJ_CHARS = 64 * 1024 * 1024;   // one register record is a few KB; this only stops runaway input
class ObjScanner {
  constructor(onObj) {
    this.onObj = onObj;
    this.stack = [];                     // expected closing bracket codes: 125 for '{', 93 for '['
    this.inStr = false; this.esc = false;
    this.inObj = false; this.carry = '';
    this.done = false; this.pos = 0;     // pos = characters consumed before the current chunk
  }
  fail(i, what) {
    throw new UserError('Plik JSON jest uszkodzony — ' + what + ' (w pobliżu znaku nr ' + fmt(this.pos + i) + ').');
  }
  tail(chunk) {
    for (var i = 0; i < chunk.length; i++) {
      var c = chunk.charCodeAt(i);
      if (c > 32 && c !== 0xFEFF) this.fail(i, 'dodatkowe dane po zamknięciu tablicy');
    }
    this.pos += chunk.length;
  }
  push(chunk) {
    if (this.done) { this.tail(chunk); return; }
    var n = chunk.length, stack = this.stack, depth = stack.length, inStr = this.inStr, esc = this.esc;
    var inObj = this.inObj, seg = inObj ? 0 : -1;
    for (var i = 0; i < n; i++) {
      var c = chunk.charCodeAt(i);
      if (inStr) {
        if (esc) esc = false;
        else if (c === 92) esc = true;
        else if (c === 34) inStr = false;
        continue;
      }
      if (c === 34) { inStr = true; }
      else if (c === 123) {
        if (depth === 0) this.fail(i, 'oczekiwano tablicy rekordów „[…]”');
        if (depth === 1) { inObj = true; seg = i; }
        stack.push(125); depth++;
      }
      else if (c === 91) { stack.push(93); depth++; }
      else if (c === 125) {
        if (stack.pop() !== 125) this.fail(i, 'nieoczekiwany znak „}”');
        depth--;
        if (depth === 1 && inObj) {
          var text = this.carry === '' ? chunk.substring(seg, i + 1) : this.carry + chunk.substring(seg, i + 1);
          this.carry = ''; inObj = false; seg = -1;
          this.inStr = inStr; this.esc = esc; this.inObj = inObj;
          this.onObj(text);
        }
      }
      else if (c === 93) {
        if (stack.pop() !== 93) this.fail(i, 'nieoczekiwany znak „]”');
        depth--;
        if (depth === 0) {
          this.done = true; this.inObj = false; this.carry = '';
          this.pos += i + 1;
          this.tail(chunk.substring(i + 1));
          return;
        }
      }
      else if (depth === 0 && c > 32 && c !== 0xFEFF) this.fail(i, 'oczekiwano tablicy rekordów „[…]”');
    }
    if (inObj) {
      this.carry += chunk.substring(seg < 0 ? 0 : seg);
      if (this.carry.length > MAX_OBJ_CHARS) throw new UserError('Pojedynczy rekord w pliku jest nienormalnie duży — plik wygląda na uszkodzony.');
    }
    this.inStr = inStr; this.esc = esc; this.inObj = inObj;
    this.pos += n;
  }
}

/* paint-friendly yield: next frame; in a hidden tab (A2) a MessageChannel round trip, because rAF never fires
   there and timers are throttled to >= 1 s, which made a hidden-tab ingest ~100x slower */
function yieldUI() {
  if (typeof document !== 'undefined' && document.hidden && typeof MessageChannel === 'function') {
    return new Promise(function (resolve) {
      var ch = new MessageChannel();
      ch.port1.onmessage = function () { ch.port1.close(); ch.port2.close(); resolve(); };
      ch.port2.postMessage(0);
    });
  }
  return new Promise(function (resolve) {
    var t = setTimeout(resolve, 30);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(function () { clearTimeout(t); resolve(); });
  });
}

async function consumeStream(stream, scanner, job) {
  var reader = stream.getReader();
  var dec = new TextDecoder('utf-8', { stream: true });
  var last = performance.now();
  try {
    for (;;) {
      var r = await reader.read();
      if (r.done) break;
      scanner.push(dec.decode(r.value, { stream: true }));
      var now = performance.now();
      if (now - last > 100) { if (job) job.progress(); await yieldUI(); last = performance.now(); }
    }
    scanner.push(dec.decode());
  } finally {
    try { reader.releaseLock(); } catch (e) { /* ignore */ }
  }
  if (job) job.progress();
}

/* counts the bytes passing through; with a limit, errors out when more arrives than expected (zip bombs) */
function countingTransform(counter, limit) {
  return new TransformStream({
    transform: function (chunk, ctl) {
      counter.bytes += chunk.length;
      if (limit && counter.bytes > limit) throw new UserError('Plik po rozpakowaniu jest większy, niż deklaruje archiwum — wygląda na uszkodzony.');
      ctl.enqueue(chunk);
    }
  });
}

/* ---------- ZIP reading (spec 1.1) ---------- */
async function readZipEntries(file) {
  var size = file.size;
  if (size < 22) throw new UserError('Plik jest za mały, aby być archiwum ZIP.');
  var tailLen = Math.min(size, 22 + 65535);
  var tail = new DataView(await file.slice(size - tailLen, size).arrayBuffer());
  var eocd = -1;
  for (var i = tailLen - 22; i >= 0; i--) { if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; } }
  if (eocd < 0) throw new UserError('To nie jest poprawne archiwum ZIP (brak końca katalogu centralnego).');
  var total = tail.getUint16(eocd + 10, true);
  var cdSize = tail.getUint32(eocd + 12, true);
  var cdOff = tail.getUint32(eocd + 16, true);
  if (total === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF) {
    throw new UserError('Archiwum ZIP64 nie jest obsługiwane przez to narzędzie.');
  }
  var cdBuf = await file.slice(cdOff, cdOff + cdSize).arrayBuffer();
  var cd = new DataView(cdBuf), bytes = new Uint8Array(cdBuf);
  var dec = new TextDecoder('utf-8');
  var pos = 0, entries = [];
  while (pos + 46 <= cdBuf.byteLength && cd.getUint32(pos, true) === 0x02014b50) {
    var flags = cd.getUint16(pos + 8, true), method = cd.getUint16(pos + 10, true);
    var csize = cd.getUint32(pos + 20, true), usize = cd.getUint32(pos + 24, true);
    var nl = cd.getUint16(pos + 28, true), el = cd.getUint16(pos + 30, true), cl = cd.getUint16(pos + 32, true);
    var lho = cd.getUint32(pos + 42, true);
    if (csize === 0xFFFFFFFF || usize === 0xFFFFFFFF || lho === 0xFFFFFFFF) {
      throw new UserError('Archiwum ZIP64 nie jest obsługiwane przez to narzędzie.');
    }
    var name = dec.decode(bytes.subarray(pos + 46, pos + 46 + nl));
    entries.push({ name: name, flags: flags, method: method, csize: csize, usize: usize, lho: lho });
    pos += 46 + nl + el + cl;
  }
  return entries;
}
async function entryDataStart(file, e) {
  var h = new DataView(await file.slice(e.lho, e.lho + 30).arrayBuffer());
  if (h.byteLength < 30 || h.getUint32(0, true) !== 0x04034b50) throw new UserError('Uszkodzone archiwum ZIP (nagłówek pliku).');
  return e.lho + 30 + h.getUint16(26, true) + h.getUint16(28, true);
}
function checkEntryUsable(e) {
  if (e.flags & 1) throw new UserError('Archiwum jest zaszyfrowane hasłem — nie można go odczytać.');
  if (e.method !== 0 && e.method !== 8) throw new UserError('Nieobsługiwana metoda kompresji w archiwum ZIP.');
}
/* counter (optional) counts the INFLATED bytes; limit (optional) caps them */
async function entryStream(file, e, counter, limit) {
  checkEntryUsable(e);
  if (e.csize === 0) return new Blob([]).stream();
  var start = await entryDataStart(file, e);
  var s = file.slice(start, start + e.csize).stream();
  if (e.method === 8) {
    if (typeof DecompressionStream === 'undefined') throw new UserError('Ta przeglądarka nie obsługuje dekompresji — użyj aktualnej wersji Google Chrome.');
    s = s.pipeThrough(new DecompressionStream('deflate-raw'));
  }
  if (counter) s = s.pipeThrough(countingTransform(counter, limit));
  return s;
}
/* reads at most maxBytes of an entry (Info.txt is tiny; never trust the archive about its size) */
async function readEntryText(file, e, maxBytes) {
  var s = await entryStream(file, e, null), rd = s.getReader(), parts = [], got = 0;
  try {
    for (;;) {
      var r = await rd.read();
      if (r.done) break;
      parts.push(r.value); got += r.value.length;
      if (got >= maxBytes) break;
    }
  } finally { try { await rd.cancel(); } catch (x) { /* ignore */ } }
  return new Blob(parts).slice(0, maxBytes).text();
}
function baseName(n) { var k = n.lastIndexOf('/'); return k >= 0 ? n.slice(k + 1) : n; }
function srcFromName(name) {
  var m = /Wpisy_([A-Za-z]+)/i.exec(baseName(name));
  if (!m) return null;
  return SRC_BY_LOWER[m[1].toLowerCase()] || null;
}
function reportDateFrom(text) {
  var m = /z dnia (\d{4}-\d{2}-\d{2})/.exec(text) || /(\d{4}-\d{2}-\d{2})/.exec(text);
  return m ? m[1] : null;
}
