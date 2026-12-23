/**
 * Register record (one object of a `Wpisy_*.json` array) -> index record. A port of `extractP` / `extractR` and the
 * compact detail of the offline tool (tools/rpwdl-leadfilter/src/03-core.js). The content hash of an entry covers the
 * exact text produced here, so any difference from the tool would show up as a change of every entry in the register:
 * extract.test.ts compares both implementations. Change them together.
 */
type Obj = Record<string, unknown>;

export interface ExtractContext {
  /** units that ended before / start after this day are not active (YYYY-MM-DD) */
  today: string;
  /** names of specialty and function codes met on the way (go to the index header) */
  spec: Record<string, string>;
  fn: Record<string, string>;
}

/* ---------- small helpers ---------- */
const EMPTY: Obj = {};
const obj = (v: unknown): Obj => (v && typeof v === 'object' ? (v as Obj) : EMPTY);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object';
/** trimmed text; empty -> null; numbers and booleans as text */
function text(v: unknown): string | null {
  if (typeof v !== 'string') {
    if (typeof v !== 'number' && typeof v !== 'boolean') return null;
    v = String(v);
  }
  const s = (v as string).trim();
  return s === '' ? null : s;
}
function nipOf(v: unknown): string | null {
  const s = text(v)?.replace(/\D+/g, '');
  return s ? s : null;
}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function date(v: unknown): string | null {
  const s = text(v);
  return s !== null && DATE_RE.test(s) ? s : null;
}
function validEmail(v: unknown): string | null {
  const s = text(v)?.toLowerCase();
  return s?.includes('@') ? s : null;
}
const phoneKey = (t: string) => t.replace(/\D+/g, '');
const activeAt = (x: Obj, today: string): boolean => {
  const st = date(x.dataRozpoczeciaDzialalnosci), en = date(x.dataZakonczeniaDzialalnosci);
  return (st === null || st <= today) && (en === null || en >= today);
};
const nameOf = (v: unknown) => text(obj(v).nazwa);
const pushDistinct = (a: string[], v: string | null) => { if (v !== null && !a.includes(v)) a.push(v); };
const joined = (...parts: Array<string | null>): string | null => parts.filter(Boolean).join(' ') || null;

/** At most 10 phone numbers, distinct by their digits. */
function phoneList() {
  const phones: string[] = [];
  const keys = new Set<string>();
  return {
    phones,
    add(t: string | null) {
      if (t === null) return;
      const key = phoneKey(t);
      if (phones.length < 10 && !keys.has(key)) { keys.add(key); phones.push(t); }
    },
  };
}

/* ---------- address and contact ---------- */
interface Addr { woj: string | null; miasto: string | null; ulica: string | null; kod: string | null }
function addrOf(v: unknown): Addr {
  if (!isObj(v)) return { woj: null, miasto: null, ulica: null, kod: null };
  const street = [text(v.prefixUlicy), text(v.ulica)].filter(Boolean).join(' ');
  const flat = text(v.nrLokalu);
  const num = (text(v.nrBudynku) ?? '') + (flat ? '/' + flat : '');
  const ulica = (street + ' ' + num).trim();
  return { woj: text(v.wojewodztwo)?.toLowerCase() ?? null, miasto: text(v.miejscowosc), ulica: ulica === '' ? null : ulica, kod: text(v.kodPocztowy) };
}
function addrText(v: unknown): string | null {
  if (!isObj(v)) return null;
  const f = addrOf(v);
  const parts = [f.ulica, joined(f.kod, f.miasto), f.woj ? 'woj. ' + f.woj : null].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}
function contactOf(v: unknown): Array<string | null> | null {
  if (!isObj(v)) return null;
  const c = [text(v.adresEmail), text(v.adresStronyInternetowej), text(v.nrTelefonu)];
  return c.every((x) => x === null) ? null : c;
}

/* ---------- compact detail ---------- */
/** JSON in which every UTF-16 unit above U+00FF is written as \uXXXX (the tool's storage format of `d`) */
function encodeDetail(d: Obj): string {
  return JSON.stringify(d).replace(/[\u0100-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}
/** null, 0 and empty arrays are left out */
function put(o: Obj, k: string, v: unknown): void {
  if (v === null || v === undefined || v === 0 || (Array.isArray(v) && v.length === 0)) return;
  o[k] = v;
}
/** a unit's scopes as positions in the record's `dz` / `fn` arrays */
function putScopes(o: Obj, scopes: unknown, rec: { dz: string[]; fn: string[] }): void {
  const dz: number[] = [], fn: number[] = [];
  const add = (out: number[], all: string[], v: string | null) => {
    const i = v === null ? -1 : all.indexOf(v);
    if (i >= 0 && !out.includes(i)) out.push(i);
  };
  for (const s of list(scopes)) {
    if (!isObj(s)) continue;
    add(dz, rec.dz, nameOf(s.dziedzinaMedycyny));
    add(fn, rec.fn, text(obj(s.funkcjaOchronyZdrowia).kod));
  }
  put(o, 'dz', dz);
  put(o, 'fn', fn);
}

/* ---------- podmioty lecznicze (Rpm) ---------- */
const isJunkField = (v: string | null) => v === null || /^\d+$/.test(v) || v === '-' || /brak/i.test(v) || /nieprawid/i.test(v);

export function extractPodmiot(r: unknown, ctx: ExtractContext): Obj {
  const { today } = ctx;
  const book = obj(obj(r).ksiegaPodmiotuLeczniczego);
  const pl = obj(book.podmiotLeczniczy);
  const start = date(pl.dataRozpoczeciaDzialalnosci), end = date(pl.dataZakonczeniaDzialalnosci);
  const plants = list(pl.zakladyLecznicze);
  const contacts: unknown[] = [pl.daneKontaktowe];
  const rodzaje = new Set<string>(), grp = new Set<string>(), spec = new Set<string>(), dz = new Set<string>(), fn = new Set<string>();
  let nz = 0, nk = 0;
  let firstPlant: Obj | null = null;

  const scopes = (v: unknown) => {
    for (const x of list(v)) {
      const s = obj(x);
      const field = nameOf(s.dziedzinaMedycyny);
      if (!isJunkField(field)) dz.add(field as string);
      const f = obj(s.funkcjaOchronyZdrowia);
      const code = text(f.kod);
      if (code === null) continue;
      fn.add(code);
      const name = text(f.nazwa);
      if (name !== null) ctx.fn[code] ??= name;
    }
  };
  const cells = (v: unknown) => {
    for (const x of list(v)) {
      const k = obj(x);
      if (!activeAt(k, today)) continue;
      nk++;
      contacts.push(k.daneKontaktowe);
      const sp = obj(k.specjalnoscKomorkiOrganizacyjnej);
      const code = text(sp.kod);
      spec.add(code ?? '?');
      grp.add(code !== null && /^[0-9]/.test(code) ? code.charAt(0) : '?');
      const name = text(sp.nazwa);
      if (code !== null && name !== null) ctx.spec[code] ??= name;
      scopes(k.zakresySwiadczenZdrowotnych);
    }
  };
  for (const x of plants) {
    const z = obj(x);
    if (!activeAt(z, today)) continue;
    nz++;
    firstPlant ??= z;
    const kind = nameOf(z.rodzajWykonywanejDzialalnosci);
    if (kind !== null) rodzaje.add(kind);
    contacts.push(z.daneKontaktowe);
    for (const y of list(z.jednostkiOrganizacyjne)) {
      const j = obj(y);
      if (!activeAt(j, today)) continue;
      contacts.push(j.daneKontaktowe);
      scopes(j.zakresySwiadczenZdrowotnych);
      cells(j.komorkiOrganizacyjne);
    }
    cells(z.komorkiOrganizacyjne);
  }

  let status = 'aktywny';
  if (end !== null && end < today) status = 'zakonczony';
  else if (start !== null && start > today) status = 'nierozpoczety';
  else if (plants.length >= 1 && nz === 0) status = 'zakonczony';

  let email: string | null = null, www: string | null = null, tel: string | null = null;
  const emails: string[] = [];
  const ph = phoneList();
  for (const x of contacts) {
    const c = obj(x);
    const e = validEmail(c.adresEmail), t = text(c.nrTelefonu);
    email ??= e;
    if (emails.length < 10) pushDistinct(emails, e);
    www ??= text(c.adresStronyInternetowej);
    tel ??= t;
    ph.add(t);
  }

  const a = addrOf([pl.adresSiedzibyPodmiotuLeczniczego, pl.adresDoKorespondencjiPodmiotuLeczniczego, firstPlant?.adres].find(isObj));
  const rec = {
    k: 'p', src: 'Rpm', name: text(pl.nazwaPodmiotuLeczniczego), nip: nipOf(pl.numerNip), email, www, tel, emails, phones: ph.phones,
    forma: nameOf(pl.formaOrganizacyjnoPrawna), woj: a.woj, miasto: a.miasto, ulica: a.ulica, kod: a.kod, status, stan: date(obj(r).stanNaDzien),
    rodzaje: [...rodzaje], grp: [...grp], spec: [...spec], dz: [...dz], fn: [...fn], nz, nk, wpis: date(book.dataWpisu), d: null as string | null,
  };
  rec.d = encodeDetail(podmiotDetail(book, pl, rec, today));
  return rec;
}

function podmiotDetail(book: Obj, pl: Obj, rec: { rodzaje: string[]; dz: string[]; fn: string[] }, today: string): Obj {
  const d: Obj = {};
  put(d, 'ks', text(book.nrKsiegiRejestrowej)); put(d, 'zm', date(book.dataZmiany)); put(d, 'wykr', date(book.dataWykresleniaZRejestru));
  put(d, 'org', text(book.nazwaOrganuRejestrowego));
  put(d, 'st', date(pl.dataRozpoczeciaDzialalnosci)); put(d, 'en', date(pl.dataZakonczeniaDzialalnosci));
  put(d, 'tw', text(pl.nazwaPodmiotuTworzacegoPodmiotLeczniczy));
  put(d, 'sie', addrText(pl.adresSiedzibyPodmiotuLeczniczego)); put(d, 'kor', addrText(pl.adresDoKorespondencjiPodmiotuLeczniczego));
  put(d, 'c', contactOf(pl.daneKontaktowe));
  put(d, 'sc', list(pl.stronyUmowySpolkiCywilnej).filter(isObj).map((s) => [joined(text(s.imie), text(s.nazwisko)), nipOf(s.numerNip)]));

  const cell = (k: Obj, parentAddr: string | null): Obj => {
    const o: Obj = {};
    put(o, 'n', text(k.nazwaKomorkiOrganizacyjnej)); put(o, 's', text(obj(k.specjalnoscKomorkiOrganizacyjnej).kod));
    put(o, 'c', contactOf(k.daneKontaktowe));
    const a = addrText(k.adres);
    if (a !== parentAddr) put(o, 'a', a);
    putScopes(o, k.zakresySwiadczenZdrowotnych, rec);
    const beds = obj(k.informacjeOLiczbieLozek).liczbaLozekOgolem;
    if (typeof beds === 'number' && Number.isFinite(beds) && beds > 0) put(o, 'lo', Math.trunc(beds));
    return o;
  };
  const activeCells = (v: unknown, parentAddr: string | null) => list(v).filter(isObj).filter((k) => activeAt(k, today)).map((k) => cell(k, parentAddr));
  const putKind = (o: Obj, z: Obj) => {
    const kind = nameOf(z.rodzajWykonywanejDzialalnosci);
    const i = kind === null ? -1 : rec.rodzaje.indexOf(kind);
    if (i >= 0) o.r = i;
  };

  const active: Obj[] = [], inactive: Obj[] = [];
  let inactiveCount = 0;
  for (const z of list(pl.zakladyLecznicze)) {
    if (!isObj(z)) continue;
    const addr = addrText(z.adres);
    const units = list(z.jednostkiOrganizacyjne).filter(isObj);
    const o: Obj = {};
    if (!activeAt(z, today)) {
      inactiveCount++;
      if (inactive.length >= 100) continue;
      const st = date(z.dataRozpoczeciaDzialalnosci);
      put(o, 'n', text(z.nazwaZakladuLeczniczego)); put(o, 'rg', text(z.numerRegon));
      putKind(o, z);
      put(o, 'a', addr); put(o, 'c', contactOf(z.daneKontaktowe)); put(o, 'st', st); put(o, 'en', date(z.dataZakonczeniaDzialalnosci));
      put(o, 'jn', units.map((j) => text(j.nazwaJednostkiOrganizacyjnej)).filter((n) => n !== null).slice(0, 20));
      // a plant that has not started yet keeps its cells: the use case is new entries
      if (st !== null && st > today) {
        const all = [z, ...units].flatMap((u) => list(u.komorkiOrganizacyjne)).filter(isObj);
        put(o, 'k', all.slice(0, 60).map((k) => cell(k, addr)));
        put(o, 'kx', Math.max(0, all.length - 60));
      }
      inactive.push(o);
      continue;
    }
    put(o, 'n', text(z.nazwaZakladuLeczniczego)); put(o, 'rg', text(z.numerRegon));
    putKind(o, z);
    put(o, 'a', addr); put(o, 'c', contactOf(z.daneKontaktowe));
    put(o, 'j', units.filter((j) => activeAt(j, today)).map((j) => {
      const unitAddr = addrText(j.adres);
      const jo: Obj = {};
      put(jo, 'n', text(j.nazwaJednostkiOrganizacyjnej)); put(jo, 'c', contactOf(j.daneKontaktowe));
      if (unitAddr !== addr) put(jo, 'a', unitAddr);
      putScopes(jo, j.zakresySwiadczenZdrowotnych, rec);
      put(jo, 'k', activeCells(j.komorkiOrganizacyjne, unitAddr ?? addr));
      return jo;
    }));
    put(o, 'k', activeCells(z.komorkiOrganizacyjne, addr));
    active.push(o);
  }
  put(d, 'z', active); put(d, 'zx', inactiveCount); put(d, 'zi', inactive);
  return d;
}

/* ---------- praktyki zawodowe (all other sources) ---------- */
/** [field, label, is a yes/no flag]; the position is the bit in the detail's `zk` mask */
const SCOPES: ReadonlyArray<readonly [string, string, boolean]> = [
  ['opisZakresuDiagnostycznego', 'Diagnostyczne', false],
  ['opisZakresuLeczniczego', 'Lecznicze', false],
  ['opisZakresuRehabilitacyjnego', 'Rehabilitacyjne', false],
  ['opisZakresuPielegniarskiego', 'Pielęgnacyjne', false],
  ['opisZakresuEdukacjiZdrowotnejIPromocjiZdrowia', 'Edukacja zdrowotna i promocja zdrowia', false],
  ['opisZakresuMedycznychCzynnosciRatunkowych', 'Medyczne czynności ratunkowe', false],
  ['opisZakresuCertyfikacjiMedycznej', 'Uprawnienia do wydawania orzeczeń lekarskich', false],
  ['opisPozostalegoZakresuUdzielaniaSwiadczen', 'Pozostałe', false],
  ['czyCzynnosciMedycynyLaboratoryjnejWykonywaneSaZgodnieZeStandardamiOrganizacyjnymiPoct', 'Wykonywanie czynności medycyny laboratoryjnej zgodnie ze standardami organizacyjnymi POCT', true],
  ['czyPobieranyJestMaterialBiologicznyDoBadanLaboratoryjnych', 'Pobieranie materiału biologicznego do badań laboratoryjnych', true],
  ['czyWydawaneSaOpinieIOrzeczeniaZZakresuMedycynyLaboratoryjnej', 'Wydawanie opinii i orzeczeń z zakresu medycyny laboratoryjnej', true],
];
/** the register writes the flags as "Tak" / "Nie" */
function scopeOn(v: unknown, flag: boolean): boolean {
  if (typeof v !== 'string') return v === true;
  return flag ? /^(tak|true|1|yes)$/i.test(v.trim()) : v.trim() !== '';
}
const PLACES = ['adresUdzielaniaSwiadczen', 'adresUdzielaniaSwiadczenWMiejscuWezwania', 'adresUdzielaniaSwiadczenWZakladzieLeczniczym', 'adresPrzechowywaniaDokumentacjiMedycznej'] as const;

/** The record's register book: the top-level key that starts with "ksiega" (its name depends on the register). */
function practiceBook(r: Obj): Obj {
  const key = Object.keys(r).find((k) => k.startsWith('ksiega'));
  return key === undefined ? EMPTY : obj(r[key]);
}

export function extractPraktyka(raw: unknown, src: string): Obj {
  const r = obj(raw);
  const book = practiceBook(r);
  const pz = obj(book.praktykaZawodowa);
  const partners = list(book.wspolnicyPraktykiGrupowej).map(obj);
  const acts = [pz, ...partners].flatMap((x) => list(x.aktywnosciMedyczne)).map(obj);
  let nip = nipOf(pz.numerNip);
  for (const w of partners) nip ??= nipOf(w.numerNip);

  const contact = obj(book.daneKontaktowe);
  const rootTel = text(contact.nrTelefonu);
  const ph = phoneList();
  ph.add(rootTel);
  let tel: string | null = null;
  const gz: string[] = [], rodzaj: string[] = [], rd: string[] = [], spec: string[] = [], zakres: string[] = [];
  for (const a of acts) {
    for (const p of PLACES) {
      const t = text(obj(a[p]).nrTelefonu);
      tel ??= t;
      ph.add(t);
    }
    pushDistinct(rodzaj, nameOf(a.typPraktykiZawodowej));
    pushDistinct(rd, nameOf(a.typAktywnosci));
    const zk = obj(a.zakresUdzielanychSwiadczen);
    for (const [field, label, flag] of SCOPES) if (scopeOn(zk[field], flag)) pushDistinct(zakres, label);
  }
  for (const x of [pz, ...partners]) {
    pushDistinct(gz, nameOf(x.grupaZawodowa));
    for (const s of list(x.specjalizacja)) pushDistinct(spec, nameOf(obj(s).typSpecjalizacji));
  }

  const a = addrOf([obj(pz.adresDoKorespondencji).adres, obj(acts[0]?.adresUdzielaniaSwiadczen).adres].find(isObj));
  const rec = {
    k: 'r', src, name: joined(text(pz.imie), text(pz.drugieImie), text(pz.nazwaLubNazwisko)), nip,
    email: validEmail(contact.adresEmail), www: text(contact.adresStronyInternetowej), tel: tel ?? rootTel, phones: ph.phones,
    grupaPraktyk: nameOf(book.grupaPraktykiZawodowej), typ: nameOf(book.typPraktykiZawodowej), forma: nameOf(book.formaOrganizacyjnoPrawna),
    organ: nameOf(book.organRejestrowy), status: text(r.statusWpisuWRejestrze) ?? '?', woj: a.woj, miasto: a.miasto, ulica: a.ulica, kod: a.kod,
    stan: date(r.stanNaDzien), gz, rodzaj, rd, spec, zakres, wpis: date(obj(book.informacjeOWpisieDoRejestru).dataWpisu), d: null as string | null,
  };
  rec.d = encodeDetail(praktykaDetail(book, pz, rec));
  return rec;
}

function praktykaDetail(book: Obj, pz: Obj, rec: { rodzaj: string[]; rd: string[] }): Obj {
  const specs = (o: Obj) => list(o.specjalizacja).filter(isObj)
    .map((s) => [nameOf(s.typSpecjalizacji), nameOf(s.stopienSpecjalizacji)]).filter((s) => s[0] !== null);
  const activities = (o: Obj) => list(o.aktywnosciMedyczne).filter(isObj).map((a) => activityDetail(a, rec));
  const d: Obj = {};
  put(d, 'ks', text(obj(book.nrKsiegiRejestrowej).wartosc));
  put(d, 'zm', date(obj(book.informacjeOWpisieDoRejestru).dataZmiany));
  put(d, 'wykr', date(obj(book.informacjeOWykresleniuZRejestru).dataWykresleniaZRejestru));
  put(d, 'st', date(pz.dataRozpoczeciaDzialalnosci)); put(d, 'en', date(pz.dataZakonczeniaDzialalnosci));
  put(d, 'tyt', nameOf(pz.tytulZawodowy)); put(d, 'npwz', text(pz.numerPrawaWykonywaniaZawodu));
  put(d, 'kor', addrText(obj(pz.adresDoKorespondencji).adres)); put(d, 'c', contactOf(book.daneKontaktowe));
  put(d, 'sp', specs(pz));
  put(d, 'a', activities(pz));
  put(d, 'w', list(book.wspolnicyPraktykiGrupowej).filter(isObj).map((w) => {
    const o: Obj = {};
    put(o, 'n', joined(text(w.imie), text(w.drugieImie), text(w.nazwaLubNazwisko))); put(o, 'nip', nipOf(w.numerNip));
    put(o, 'gz', nameOf(w.grupaZawodowa)); put(o, 'tyt', nameOf(w.tytulZawodowy));
    put(o, 'npwz', text(w.numerPrawaWykonywaniaZawodu)); put(o, 'sp', specs(w));
    put(o, 'a', activities(w));
    return o;
  }));
  put(d, 'zw', list(book.zawieszeniaProwadzonejDzialalnosci).map((z) => obj(z).okresZawieszenia).filter(isObj).map((z) => [date(z.dataOd), date(z.dataDo)]));
  return d;
}

function activityDetail(a: Obj, rec: { rodzaj: string[]; rd: string[] }): Obj {
  const o: Obj = {};
  const kind = nameOf(a.typPraktykiZawodowej), type = nameOf(a.typAktywnosci);
  if (kind !== null && rec.rodzaj.includes(kind)) o.t = rec.rodzaj.indexOf(kind);
  if (type !== null && rec.rd.includes(type)) o.ta = rec.rd.indexOf(type);
  const dz: string[] = [];
  for (const x of list(a.dziedzinyMedycyny)) pushDistinct(dz, nameOf(x));
  put(o, 'dz', dz);
  const zk = obj(a.zakresUdzielanychSwiadczen);
  put(o, 'zk', SCOPES.reduce((mask, [field, , flag], i) => (scopeOn(zk[field], flag) ? mask | (1 << i) : mask), 0));
  const places: unknown[][] = [];
  PLACES.forEach((p, i) => {
    const x = a[p];
    if (!isObj(x)) return;
    const row = [addrText(x.adres), text(x.nrTelefonu), ...(i === 2 ? [text(x.nazwaZakladuLeczniczego), text(x.nrRegonZakladuLeczniczego)] : [])];
    if (row.some((v) => v !== null)) places.push([i, ...row]);
  });
  put(o, 'ad', places);
  return o;
}
