/** Minimal ZIP reader and a streaming scanner of a JSON array, for the register's own files (up to about 1.5 GB unpacked). */
import { ImportError, type BlobLike } from '../parse';

const MSG_AGAIN = 'Pobierz go jeszcze raz ze strony rejestru i spróbuj ponownie.';
export const MSG_ZIP_BROKEN = `Plik ZIP jest niekompletny albo uszkodzony (np. przerwane pobieranie). ${MSG_AGAIN}`;
export const MSG_JSON_BROKEN = `Dane w pliku są ucięte albo uszkodzone. ${MSG_AGAIN}`;

export interface ZipEntry { name: string; flags: number; method: number; csize: number; usize: number; offset: number }

export const baseName = (n: string) => n.slice(n.lastIndexOf('/') + 1);

export async function readZipEntries(file: BlobLike): Promise<ZipEntry[]> {
  const tailStart = Math.max(0, file.size - 22 - 65535);
  const tail = new DataView(await file.slice(tailStart, file.size).arrayBuffer());
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new ImportError(MSG_ZIP_BROKEN);
  const size = tail.getUint32(end + 12, true), start = tail.getUint32(end + 16, true);
  const buf = await file.slice(start, start + size).arrayBuffer();
  const dir = new DataView(buf);
  const dec = new TextDecoder('utf-8');
  const out: ZipEntry[] = [];
  let pos = 0;
  while (pos + 46 <= buf.byteLength && dir.getUint32(pos, true) === 0x02014b50) {
    const nameLen = dir.getUint16(pos + 28, true);
    const e: ZipEntry = {
      name: dec.decode(new Uint8Array(buf, pos + 46, Math.min(nameLen, buf.byteLength - pos - 46))),
      flags: dir.getUint16(pos + 8, true), method: dir.getUint16(pos + 10, true),
      csize: dir.getUint32(pos + 20, true), usize: dir.getUint32(pos + 24, true), offset: dir.getUint32(pos + 42, true),
    };
    if ([e.csize, e.usize, e.offset].includes(0xffffffff)) throw new ImportError('To archiwum ZIP jest w formacie ZIP64, którego CRM nie obsługuje. Przekaż ten komunikat administratorowi CRM.');
    out.push(e);
    pos += 46 + nameLen + dir.getUint16(pos + 30, true) + dir.getUint16(pos + 32, true);
  }
  if (out.length === 0) throw new ImportError(MSG_ZIP_BROKEN);
  return out;
}

/** The unpacked bytes of an entry; fails when more arrives than the archive declares. */
export async function entryStream(file: BlobLike, e: ZipEntry): Promise<ReadableStream<Uint8Array>> {
  if (e.flags & 1) throw new ImportError('Archiwum ZIP jest zabezpieczone hasłem, więc CRM nie może go odczytać.');
  if (e.method !== 0 && e.method !== 8) throw new ImportError(MSG_ZIP_BROKEN);
  const h = new DataView(await file.slice(e.offset, e.offset + 30).arrayBuffer());
  if (h.byteLength < 30 || h.getUint32(0, true) !== 0x04034b50) throw new ImportError(MSG_ZIP_BROKEN);
  const start = e.offset + 30 + h.getUint16(26, true) + h.getUint16(28, true);
  if (start + e.csize > file.size) throw new ImportError(MSG_ZIP_BROKEN);
  let s = file.slice(start, start + e.csize).stream();
  if (e.method === 8) {
    if (typeof DecompressionStream === 'undefined') throw new ImportError('Ta przeglądarka nie obsługuje dekompresji — użyj aktualnej wersji Google Chrome.');
    s = s.pipeThrough(new DecompressionStream('deflate-raw') as unknown as TransformStream<Uint8Array, Uint8Array>);
  }
  let bytes = 0;
  return s.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl) {
      bytes += chunk.length;
      if (bytes > e.usize) throw new ImportError(MSG_ZIP_BROKEN);
      ctl.enqueue(chunk);
    },
  }));
}

/** Longest single record accepted; a real one has a few KB (the largest hospitals: a few MB). */
const MAX_RECORD_CHARS = 64 * 1024 * 1024;

/**
 * Calls `onRecord` with the text of every object of a top-level JSON array, holding only the current one in memory.
 * `onChunk` gets the size of every chunk read.
 */
export async function scanJsonArray(stream: ReadableStream<Uint8Array>, onRecord: (json: string) => void, onChunk: (bytes: number) => void): Promise<void> {
  const reader = stream.getReader();
  const dec = new TextDecoder('utf-8');
  let depth = 0, inString = false, escaped = false, closed = false;
  let carry = '';
  const push = (t: string) => {
    let from = depth >= 2 ? 0 : -1;
    for (let i = 0; i < t.length; i++) {
      const c = t.charCodeAt(i);
      if (inString) {
        if (escaped) escaped = false;
        else if (c === 92 /* \ */) escaped = true;
        else if (c === 34 /* " */) inString = false;
        continue;
      }
      if (c <= 32 || c === 0xfeff) continue;
      if (closed || (depth === 0 && c !== 91 /* [ */)) throw new ImportError(MSG_JSON_BROKEN);
      if (c === 34) inString = true;
      else if (c === 123 /* { */ || c === 91) {
        if (depth === 1) from = i;
        depth++;
      } else if (c === 125 /* } */ || c === 93 /* ] */) {
        depth--;
        if (depth === 1) {
          onRecord(carry + t.slice(from, i + 1));
          carry = '';
          from = -1;
        } else if (depth === 0) closed = true;
      }
    }
    if (from >= 0) carry += t.slice(from);
    if (carry.length > MAX_RECORD_CHARS) throw new ImportError(MSG_JSON_BROKEN);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      push(dec.decode(value, { stream: true }));
      onChunk(value.length);
    }
    push(dec.decode());
  } catch (e) {
    // a broken deflate stream or an interrupted read arrives as a TypeError
    throw e instanceof ImportError ? e : new ImportError(MSG_JSON_BROKEN);
  } finally {
    reader.releaseLock();
  }
  if (!closed) throw new ImportError(MSG_JSON_BROKEN);
}
