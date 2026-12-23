/** Synthetic register files (records in the register's own JSON layout, and ZIPs of them). Nothing here is real data. */
import { deflateRawSync } from 'node:zlib';

type Obj = Record<string, unknown>;

/** Small deterministic generator, so that a failing case can be repeated. */
export function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random records with the gaps and oddities of the register: missing parts, blanks, junk values, past and future dates. */
export function registerRecords(seed: number) {
  const rnd = random(seed);
  const pick = <T,>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)] as T;
  const maybe = (v: unknown, p = 0.8): unknown => (rnd() < p ? v : pick([null, undefined, '', '  ', 0]));
  const many = <T,>(max: number, f: () => T): T[] => Array.from({ length: Math.floor(rnd() * (max + 1)) }, f);
  const digits = (n: number) => Array.from({ length: n }, () => Math.floor(rnd() * 10)).join('');
  const day = () => maybe(pick(['2001-05-06', '2019-12-31', '2026-11-14', '2027-03-01', '2031-01-01', '2024-1-1']), 0.5);
  const life = () => ({ dataRozpoczeciaDzialalnosci: maybe(pick(['2001-05-06', '2019-12-31', '2027-03-01']), 0.7), dataZakonczeniaDzialalnosci: maybe(pick(['2020-01-01', '2030-01-01']), 0.3) });
  const phone = () => maybe(pick([`22 555 ${digits(2)} ${digits(2)}`, `+48 601555${digits(3)}`, 'brak', 225550000 + Math.floor(rnd() * 9)]));
  const contact = () => maybe({ adresEmail: maybe(pick([`Biuro${digits(2)}@Firma.example.pl`, 'brak', ` a${digits(1)}@b.example.pl `])), adresStronyInternetowej: maybe('www.firma.example.pl', 0.3), nrTelefonu: phone() }, 0.8);
  const address = () => maybe({ wojewodztwo: maybe('ŁÓDZKIE'), miejscowosc: maybe(pick(['Łódź', 'Żarów Testowy'])), prefixUlicy: maybe('ul.'), ulica: maybe(pick(['Świętej „Próby”', 'Testowa'])), nrBudynku: maybe(digits(2)), nrLokalu: maybe(digits(1), 0.4), kodPocztowy: maybe(`00-${digits(3)}`) }, 0.85);
  const named = (a: string[]) => maybe({ nazwa: maybe(pick(a), 0.9) }, 0.95);
  const scopes = () => many(3, () => maybe({
    dziedzinaMedycyny: named(['medycyna rodzinna', 'kardiologia', '-', '123', 'Brak danych', 'nieprawidłowa wartość']),
    funkcjaOchronyZdrowia: maybe({ kod: maybe(pick(['HC.1.1.', 'HC.1.3.1.', 'HC.4.1.'])), nazwa: maybe(pick(['Usługi A', 'Usługi B'])) }),
  }, 0.95));
  const cell = () => maybe({
    ...life(), nazwaKomorkiOrganizacyjnej: maybe(`Poradnia ${digits(1)}`), daneKontaktowe: contact(), adres: address(), zakresySwiadczenZdrowotnych: scopes(),
    specjalnoscKomorkiOrganizacyjnej: maybe({ kod: maybe(pick(['0010', '1100', '1800', 'X1'])), nazwa: maybe(pick(['Poradnia POZ', 'Poradnia kardiologiczna'])) }),
    informacjeOLiczbieLozek: maybe({ liczbaLozekOgolem: pick([0, 12, 7.5, '3', null]) }, 0.4),
  }, 0.97);
  const unit = () => maybe({ ...life(), nazwaJednostkiOrganizacyjnej: maybe(`Jednostka ${digits(1)}`), daneKontaktowe: contact(), adres: address(), zakresySwiadczenZdrowotnych: scopes(), komorkiOrganizacyjne: many(3, cell) }, 0.97);
  const plant = () => maybe({
    ...life(), nazwaZakladuLeczniczego: maybe(`Zakład ${digits(2)}`), numerRegon: maybe(digits(14)), rodzajWykonywanejDzialalnosci: named(['Ambulatoryjne', 'Szpitalne']),
    adres: address(), daneKontaktowe: contact(), jednostkiOrganizacyjne: many(25 * Number(rnd() < 0.1) + 2, unit), komorkiOrganizacyjne: many(70 * Number(rnd() < 0.1) + 3, cell),
  }, 0.97);
  const podmiot = (): Obj => ({
    stanNaDzien: day(),
    ksiegaPodmiotuLeczniczego: {
      nrKsiegiRejestrowej: maybe(digits(12), 0.95), dataWpisu: day(), dataZmiany: day(), dataWykresleniaZRejestru: maybe('2025-01-01', 0.1), nazwaOrganuRejestrowego: maybe('Wojewoda Testowy'),
      podmiotLeczniczy: maybe({
        ...life(), nazwaPodmiotuLeczniczego: maybe(` Przychodnia „Próba” ${digits(3)} `), numerNip: maybe(`${digits(3)}-${digits(7)}`), formaOrganizacyjnoPrawna: named(['spółka cywilna', 'fundacja']),
        nazwaPodmiotuTworzacegoPodmiotLeczniczy: maybe('Gmina Testowa', 0.2), daneKontaktowe: contact(), adresSiedzibyPodmiotuLeczniczego: address(), adresDoKorespondencjiPodmiotuLeczniczego: address(),
        stronyUmowySpolkiCywilnej: many(2, () => maybe({ imie: maybe('Anna'), nazwisko: maybe('Testowa'), numerNip: maybe(digits(10)) })), zakladyLecznicze: maybe(many(110 * Number(rnd() < 0.03) + 3, plant), 0.95),
      }, 0.98),
    },
  });
  const flag = () => pick(['Tak', 'Nie', ' tak ', true, false, null]);
  const place = () => maybe({ adres: address(), nrTelefonu: phone(), nazwaZakladuLeczniczego: maybe('Szpital Testowy', 0.5), nrRegonZakladuLeczniczego: maybe(digits(9), 0.5) }, 0.5);
  const activity = () => maybe({
    typPraktykiZawodowej: named(['w miejscu udzielania świadczeń', 'w miejscu wezwania']), typAktywnosci: named(['ambulatoryjne', 'szpitalne']), dziedzinyMedycyny: many(3, () => named(['pediatria', 'geriatria'])),
    adresUdzielaniaSwiadczen: place(), adresUdzielaniaSwiadczenWMiejscuWezwania: place(), adresUdzielaniaSwiadczenWZakladzieLeczniczym: place(), adresPrzechowywaniaDokumentacjiMedycznej: place(),
    zakresUdzielanychSwiadczen: maybe({
      opisZakresuDiagnostycznego: maybe('opis', 0.4), opisZakresuLeczniczego: pick(['leczenie', ' ', true, false]), opisPozostalegoZakresuUdzielaniaSwiadczen: maybe('inne', 0.3),
      czyPobieranyJestMaterialBiologicznyDoBadanLaboratoryjnych: flag(), czyWydawaneSaOpinieIOrzeczeniaZZakresuMedycynyLaboratoryjnej: flag(),
    }),
  }, 0.95);
  const person = () => ({
    imie: maybe('Jan'), drugieImie: maybe('Łukasz', 0.3), nazwaLubNazwisko: maybe('Próbny-Testowy'), numerNip: maybe(digits(10)), numerPrawaWykonywaniaZawodu: maybe(digits(7)),
    grupaZawodowa: named(['lekarz', 'pielęgniarka']), tytulZawodowy: named(['lekarz', 'magister']), aktywnosciMedyczne: many(3, activity),
    specjalizacja: many(2, () => maybe({ typSpecjalizacji: named(['kardiologia', 'pediatria']), stopienSpecjalizacji: named(['I stopień', 'specjalista']) })),
  });
  const praktyka = (): Obj => ({
    stanNaDzien: day(), statusWpisuWRejestrze: maybe('active'),
    ksiegaPraktykiTestowej: maybe({
      nrKsiegiRejestrowej: maybe({ wartosc: maybe(digits(9), 0.95) }, 0.97), informacjeOWpisieDoRejestru: maybe({ dataWpisu: day(), dataZmiany: day() }), informacjeOWykresleniuZRejestru: maybe({ dataWykresleniaZRejestru: day() }, 0.1),
      daneKontaktowe: contact(), grupaPraktykiZawodowej: named(['lekarska']), typPraktykiZawodowej: named(['indywidualna', 'grupowa']), formaOrganizacyjnoPrawna: named(['praktyka']), organRejestrowy: named(['Izba Testowa']),
      praktykaZawodowa: maybe({ ...person(), ...life(), adresDoKorespondencji: maybe({ adres: address() }) }, 0.95), wspolnicyPraktykiGrupowej: many(2, () => maybe(person(), 0.95)),
      zawieszeniaProwadzonejDzialalnosci: many(2, () => maybe({ okresZawieszenia: maybe({ dataOd: day(), dataDo: day() }) })),
    }, 0.98),
  });
  return { podmiot, praktyka };
}

/** One complete, valid podmiot and practice in the register's layout. */
export const plainPodmiot = (i: number): Obj => ({
  stanNaDzien: '2026-11-10',
  ksiegaPodmiotuLeczniczego: {
    nrKsiegiRejestrowej: String(100000 + i), dataWpisu: '2020-03-04', nazwaOrganuRejestrowego: 'Wojewoda Testowy',
    podmiotLeczniczy: {
      nazwaPodmiotuLeczniczego: `Przychodnia "Próba" {${i}] \\ `, numerNip: String(9000000000 + i), daneKontaktowe: { adresEmail: `biuro${i}@firma${i}.example.pl`, nrTelefonu: '22 555 00 01' },
      zakladyLecznicze: [{ nazwaZakladuLeczniczego: 'Zakład', komorkiOrganizacyjne: [{ specjalnoscKomorkiOrganizacyjnej: { kod: '0010', nazwa: 'Poradnia POZ testowa' } }] }],
    },
  },
});
export const plainPraktyka = (i: number): Obj => ({
  stanNaDzien: '2026-11-12', statusWpisuWRejestrze: 'active',
  ksiegaPraktykiTestowej: {
    nrKsiegiRejestrowej: { wartosc: String(500000 + i) }, informacjeOWpisieDoRejestru: { dataWpisu: '2019-01-01' }, daneKontaktowe: { nrTelefonu: `601 555 ${100 + i}` },
    organRejestrowy: { nazwa: 'Izba Testowa' }, praktykaZawodowa: { imie: 'Jan', nazwaLubNazwisko: `Próbny ${i}`, numerNip: String(9100000000 + i) },
  },
});

/** A ZIP archive with deflated entries, laid out like the register's. */
export function zipOf(files: Record<string, string>): Uint8Array {
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = Buffer.from(name), plain = Buffer.from(content), data = deflateRawSync(plain);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(plain.length, 22); h.writeUInt16LE(nameBytes.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(plain.length, 24); c.writeUInt16LE(nameBytes.length, 28); c.writeUInt32LE(offset, 42);
    local.push(h, nameBytes, data);
    central.push(c, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...local, dir, end]));
}

export const INFO = 'Raport wygenerowany na podstawie danych w systemie RPWDL z dnia 2026-11-14 00:00:00';
export const registerZip = (src: string, records: Obj[], info = INFO) => zipOf({ 'Info.txt': info, [`Wpisy_${src}.json`]: JSON.stringify(records) });
