/**
 * The register's own files (the ZIPs, or the `Wpisy_*.json` unpacked from them) -> an index in the offline tool's
 * format, kept in the browser. The import then runs exactly as for an index saved by the tool (CONTRACT.md 6.5).
 */
import { SOURCES, SOURCE_LABEL_PL, type SourceId } from '../../../lib/contract';
import type { ImportEngine, ProgressFn, ScanResult } from '../engine';
import { ImportError, INDEX_FORMAT, type BlobLike } from '../parse';
import { extractPodmiot, extractPraktyka, type ExtractContext } from './extract';
import { baseName, entryStream, readZipEntries, scanJsonArray } from './zip';

export interface FileScan extends ScanResult {
  /** what the import history shows as the file */
  fileName: string;
  /** remarks about the picked files, shown in the preview */
  notes: string[];
}

interface Part { src: SourceId; fileName: string; reportDate: string | null; bytes: number; open: () => Promise<ReadableStream<Uint8Array>> }

const nameOf = (f: BlobLike) => f.name ?? 'plik';
/** local calendar day, as the offline tool uses it */
function localDay(): string {
  const d = new Date();
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
}
function sourceOf(name: string): SourceId | null {
  const id = /^Wpisy_([A-Za-z]+)/i.exec(baseName(name))?.[1]?.toLowerCase();
  return SOURCES.find((s) => s.toLowerCase() === id) ?? null;
}
async function startsWith(f: BlobLike): Promise<'zip' | 'array' | 'other'> {
  const head = new Uint8Array(await f.slice(0, 64).arrayBuffer());
  if (head[0] === 0x50 && head[1] === 0x4b) return 'zip';
  return /^\ufeff?\s*\[/.test(new TextDecoder('utf-8', { ignoreBOM: true }).decode(head)) ? 'array' : 'other';
}

/** The register files found in one picked file; an empty list when it is a ZIP of something else. */
async function partsOf(file: BlobLike, type: 'zip' | 'array'): Promise<Part[]> {
  const fileName = nameOf(file);
  if (type === 'array') {
    const src = sourceOf(fileName);
    return src ? [{ src, fileName, reportDate: null, bytes: file.size, open: async () => file.stream() }] : [];
  }
  const entries = await readZipEntries(file);
  const info = entries.find((e) => /^Info\.txt$/i.test(baseName(e.name)) && e.usize < 65536);
  const infoText = info ? await new Response(await entryStream(file, info)).text() : '';
  const reportDate = /\d{4}-\d{2}-\d{2}/.exec(infoText)?.[0] ?? null;
  return entries.flatMap((e) => {
    const src = /\.json$/i.test(e.name) ? sourceOf(e.name) : null;
    return src ? [{ src, fileName, reportDate, bytes: e.usize, open: () => entryStream(file, e) }] : [];
  });
}

/** Of two files with the same register: the newer report, then the larger file. */
const better = (a: Part, b: Part) => ((a.reportDate ?? '') !== (b.reportDate ?? '') ? (a.reportDate ?? '') > (b.reportDate ?? '') : a.bytes > b.bytes);

/** Names the file in an error about one of several picked files. */
function inFile(e: unknown, fileName: string): unknown {
  return e instanceof ImportError ? new ImportError(`${fileName}: ${e.messagePl}`) : e;
}

const BLOCK_CHARS = 8_000_000;

async function buildIndex(parts: Part[], today: string, notes: string[], onProgress: (done: number, total: number) => void): Promise<BlobLike> {
  const ctx: ExtractContext = { today, spec: Object.create(null) as Record<string, string>, fn: Object.create(null) as Record<string, string> };
  const total = parts.reduce((n, p) => n + p.bytes, 0);
  let done = 0;
  const sources: Array<Record<string, unknown> & { reportDate: string | null }> = [];
  const body: Record<'p' | 'r', Blob[]> = { p: [], r: [] };
  let newestChange: string | null = null;
  for (const part of parts) {
    const kind = part.src === 'Rpm' ? 'p' : 'r';
    let block = '', records = 0, bad = 0;
    const flush = () => { if (block) body[kind].push(new Blob([block])); block = ''; };
    try {
      await scanJsonArray(await part.open(), (json) => {
        let rec: Record<string, unknown>;
        try {
          const raw = JSON.parse(json) as Record<string, unknown>;
          if (!Object.keys(raw).some((k) => k.startsWith('ksiega'))) throw new Error('no register book');
          rec = kind === 'p' ? extractPodmiot(raw, ctx) : extractPraktyka(raw, part.src);
        } catch {
          bad++;
          return;
        }
        records++;
        if (typeof rec.stan === 'string' && rec.stan <= today && rec.stan > (newestChange ?? '')) newestChange = rec.stan;
        block += JSON.stringify(rec) + ',\n';
        if (block.length > BLOCK_CHARS) flush();
      }, (n) => { done += n; onProgress(done, total); });
    } catch (e) {
      throw inFile(e, part.fileName);
    }
    flush();
    if (records === 0 && bad > 0) throw new ImportError(`${part.fileName}: plik nie zawiera rozpoznawalnych wpisów rejestru. Przekaż ten komunikat administratorowi CRM.`);
    if (bad > 0) notes.push(`${part.fileName}: pominięto nieczytelne wpisy (liczba: ${bad}).`);
    sources.push({ id: part.src, label: SOURCE_LABEL_PL[part.src], records, reportDate: part.reportDate, file: part.fileName, kind, today, bad });
  }
  if (sources.some((s) => s.reportDate === null)) {
    for (const s of sources) s.reportDate ??= newestChange;
    notes.push(`Nie wszystkie pliki mają datę raportu (plik Info.txt w archiwum ZIP). Przyjęto datę ostatniej zmiany w danych${newestChange ? `: ${newestChange}` : ''}.`);
  }
  // the reader of the index (parse.ts) takes one record per line and drops the comma at its end
  const head = JSON.stringify({ format: INDEX_FORMAT, version: 2, today, createdAt: new Date().toISOString(), sources, names: { spec: ctx.spec, fn: ctx.fn }, records: {} }).slice(0, -2);
  return new Blob([head, '\n"p":[\n', ...body.p, '],\n"r":[\n', ...body.r, ']\n}}\n']);
}

/** Share of the reading bar for unpacking; the rest is the engine's own pass over the finished index. */
const UNPACK_SHARE = 0.8;

/** First step of an import: whatever was picked (an index file, or files of the register) is read by the engine. */
export async function scanFiles(engine: ImportEngine, files: BlobLike[], onProgress?: ProgressFn, today = localDay()): Promise<FileScan> {
  const notes: string[] = [];
  const types = await Promise.all(files.map(startsWith));
  const best = new Map<SourceId, Part>();
  const skip = (fileName: string, why: string) => notes.push(`Pominięto plik ${fileName}: ${why}.`);
  if (files.length === 1 && types[0] === 'other') {
    const file = files[0] as BlobLike;
    return { ...(await engine.scan(file, onProgress)), fileName: file.name ?? 'indeks.json.gz', notes };
  }
  for (const [i, file] of files.entries()) {
    const type = types[i];
    let parts: Part[];
    try {
      parts = type === 'zip' || type === 'array' ? await partsOf(file, type) : [];
    } catch (e) {
      throw inFile(e, nameOf(file));
    }
    if (parts.length === 0) skip(nameOf(file), 'nie zawiera danych rejestru w formacie JSON');
    for (const part of parts) {
      const other = best.get(part.src);
      const winner = other && !better(part, other) ? other : part;
      if (other) skip((winner === part ? other : part).fileName, `ten sam rejestr (${SOURCE_LABEL_PL[part.src]}) jest w pliku ${winner.fileName}`);
      best.set(part.src, winner);
    }
  }
  if (best.size === 0) {
    throw new ImportError('W wybranych plikach nie ma danych z rejestru RPWDL. Wybierz pliki ZIP w formacie JSON pobrane z rejestru (w środku jest plik „Wpisy_….json”) albo jeden plik indeksu „rpwdl-index-….json.gz”.');
  }
  const parts = SOURCES.flatMap((s) => best.get(s) ?? []);
  const index = await buildIndex(parts, today, notes, (done, total) => onProgress?.('reading', done * UNPACK_SHARE, total));
  const scan = await engine.scan(index, (phase, done, total) => (phase === 'reading'
    ? onProgress?.('reading', UNPACK_SHARE * total + (1 - UNPACK_SHARE) * done, total)
    : onProgress?.(phase, done, total)));
  const used = [...new Set(parts.map((p) => p.fileName))];
  return { ...scan, fileName: used.length === 1 ? (used[0] as string) : `RPWDL ${scan.reportDate} (pliki: ${used.length})`, notes };
}
