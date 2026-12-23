import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { extractPodmiot, extractPraktyka } from './extract';
import { registerRecords } from './fixtures';

type Rec = Record<string, unknown>;
interface Tool { extractP: (r: Rec, today: string) => Rec; extractR: (r: Rec, src: string) => Rec; seen: { spec: Rec; fn: Rec } }

/** The offline tool's own code, run as it is. */
function loadTool(): Tool {
  const code = readFileSync('../tools/rpwdl-leadfilter/src/03-core.js', 'utf8');
  return runInNewContext(`${code}\n;({ extractP, extractR, seen })`) as Tool;
}

describe('register extraction', () => {
  it('gives exactly the text the offline tool writes, for 3000 random records', () => {
    const tool = loadTool();
    const today = '2026-11-14';
    const ctx = { today, spec: {}, fn: {} };
    const gen = registerRecords(20261114);
    let details = 0;
    for (let i = 0; i < 1500; i++) {
      const p = JSON.parse(JSON.stringify(gen.podmiot())) as Rec, r = JSON.parse(JSON.stringify(gen.praktyka())) as Rec;
      const mine = extractPodmiot(p, ctx);
      expect(JSON.stringify(mine)).toBe(JSON.stringify(tool.extractP(p, today)));
      expect(JSON.stringify(extractPraktyka(r, 'Rpzg'))).toBe(JSON.stringify(tool.extractR(r, 'Rpzg')));
      if (/"zi":.*"kx":/.test(String(mine.d))) details++;
    }
    expect(details).toBeGreaterThan(0); // the rare branches were reached
    expect(JSON.stringify(ctx.spec)).toBe(JSON.stringify(tool.seen.spec));
    expect(JSON.stringify(ctx.fn)).toBe(JSON.stringify(tool.seen.fn));
  });
});
