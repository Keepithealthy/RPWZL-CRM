import { Blob as NodeBlob } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { ImportEngine } from '../engine';
import { buildIndex, standardDataset } from '../fixtures';
import type { BlobLike } from '../parse';
import { scanFiles } from './convert';
import { INFO, plainPodmiot, plainPraktyka, registerZip, zipOf } from './fixtures';
import { MSG_JSON_BROKEN, MSG_ZIP_BROKEN } from './zip';

const file = (data: Uint8Array | string, name: string) => Object.assign(new NodeBlob([data]), { name }) as unknown as BlobLike;
const scan = (...files: BlobLike[]) => scanFiles(new ImportEngine(), files, undefined, '2026-11-20');
const podmioty = [1, 2, 3].map(plainPodmiot), praktyki = [1, 2].map(plainPraktyka);

describe('files downloaded from the register', () => {
  it('reads several ZIPs as one import', async () => {
    const seen: number[] = [];
    const engine = new ImportEngine();
    const res = await scanFiles(engine, [file(registerZip('Rpz', praktyki), 'praktyki.zip'), file(registerZip('Rpm', podmioty), 'podmioty.zip')],
      (phase, done, total) => { if (phase === 'reading') seen.push(done / total); }, '2026-11-20');
    expect(res).toMatchObject({ records: 5, rejected: 0, reportDate: '2026-11-14', fileName: 'RPWDL 2026-11-14 (pliki: 2)', bySource: { Rpm: 3, Rpz: 2 }, notes: [] });
    expect(res.header.today).toBe('2026-11-20');
    expect(res.header.names.spec).toEqual({ '0010': 'Poradnia POZ testowa' });
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(seen.at(-1)).toBe(1);
    // the second pass (rows to send) reads the same data again
    engine.plan();
    const rows = await engine.nextEntries(100);
    expect(rows.map((r) => r.name)).toContain('Przychodnia "Próba" {1] \\');
    expect(rows).toHaveLength(5);
  });

  it('keeps the newer of two files with the same register and names what it left out', async () => {
    const older = registerZip('Rpm', podmioty, INFO.replace('2026-11-14', '2026-10-14'));
    const res = await scan(file(older, 'stary.zip'), file(registerZip('Rpm', podmioty.slice(0, 2)), 'nowy.zip'), file(zipOf({ 'Wpisy_Rpm.csv': 'a;b' }), 'csv.zip'), file('x', 'notatki.txt'));
    expect(res).toMatchObject({ records: 2, reportDate: '2026-11-14', fileName: 'nowy.zip' });
    expect(res.notes).toEqual([
      'Pominięto plik stary.zip: ten sam rejestr (Podmioty lecznicze) jest w pliku nowy.zip.',
      'Pominięto plik csv.zip: nie zawiera danych rejestru w formacie JSON.',
      'Pominięto plik notatki.txt: nie zawiera danych rejestru w formacie JSON.',
    ]);
  });

  it('accepts an unpacked JSON; without Info.txt the last change in the data is the report date', async () => {
    const res = await scan(file(JSON.stringify(praktyki), 'Wpisy_Rpz (1).json'));
    expect(res).toMatchObject({ records: 2, reportDate: '2026-11-12' });
    expect(res.notes[0]).toContain('2026-11-12');
  });

  it('counts unreadable entries and goes on', async () => {
    const res = await scan(file(registerZip('Rpz', [...praktyki, { inne: 1 }]), 'a.zip'));
    expect(res.records).toBe(2);
    expect(res.notes).toEqual(['a.zip: pominięto nieczytelne wpisy (liczba: 1).']);
  });

  it('refuses damaged and foreign files, naming the file', async () => {
    const zip = registerZip('Rpm', podmioty);
    await expect(scan(file(zip.slice(0, zip.length - 60), 'uciety.zip'))).rejects.toMatchObject({ messagePl: `uciety.zip: ${MSG_ZIP_BROKEN}` });
    const holed = zip.slice();
    holed.fill(0xff, 200, 260);
    await expect(scan(file(holed, 'dziura.zip'))).rejects.toMatchObject({ messagePl: expect.stringMatching(/^dziura\.zip: /) as string });
    await expect(scan(file(zipOf({ 'Wpisy_Rpz.json': JSON.stringify(praktyki).slice(0, -1) }), 'b.zip'))).rejects.toMatchObject({ messagePl: `b.zip: ${MSG_JSON_BROKEN}` });
    await expect(scan(file(zipOf({ 'inne.json': '[]' }), 'c.zip'))).rejects.toMatchObject({ messagePl: expect.stringContaining('nie ma danych z rejestru') as string });
    await expect(scan(file(JSON.stringify([{ a: 1 }]), 'Wpisy_Rpz.json'))).rejects.toMatchObject({ messagePl: expect.stringContaining('rozpoznawalnych') as string });
  });

  it('still reads an index file saved by the offline tool', async () => {
    const { p, r } = standardDataset();
    const res = await scan(file(buildIndex({ p, r }), 'rpwdl-index-2026-11-14.json'));
    expect(res).toMatchObject({ records: p.length + r.length, fileName: 'rpwdl-index-2026-11-14.json', notes: [] });
  });
});
