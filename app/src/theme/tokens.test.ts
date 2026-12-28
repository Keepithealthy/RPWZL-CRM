import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

type Rgb = [number, number, number];
const css = readFileSync(resolve(import.meta.dirname, 'tokens.css'), 'utf8');
const vars = new Map([...css.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
const hex = (h: string): Rgb => {
  const s = h.length === 4 ? [...h.slice(1)].map((c) => c + c).join('') : h.slice(1);
  return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16)) as Rgb;
};
const color = (name: string): Rgb => {
  if (name.startsWith('#')) return hex(name);
  const v = vars.get(name);
  if (!v) throw new Error(`no token ${name}`);
  const ref = /^var\(--([\w-]+)\)$/.exec(v);
  return ref ? color(ref[1]!) : hex(v);
};
const lum = (c: Rgb) => {
  const [r, g, b] = c.map((x) => (x / 255 <= 0.04045 ? x / 255 / 12.92 : ((x / 255 + 0.055) / 1.055) ** 2.4)) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: Rgb, b: Rgb) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number]; return (x + 0.05) / (y + 0.05); };
const mix = (a: Rgb, b: Rgb, part: number) => a.map((x, i) => x * part + b[i]! * (1 - part)) as Rgb;

describe('colour tokens (WCAG AA)', () => {
  it.each([
    ['text', 'bg'], ['text', 'panel'], ['text', 'warn-bg'], ['text', 'err-bg'], ['text', 'info-bg'], ['text', 'ai-bg'],
    ['muted', 'bg'], ['muted', 'panel'], ['muted', 'sunken'], ['muted', 'tint'], ['muted', 'ok-bg'], ['muted', 'ai-bg'],
    ['link', 'bg'], ['link', 'panel'], ['link', 'warn-bg'], ['link', 'err-bg'], ['primary-d', 'tint-strong'],
    ['danger', 'panel'], ['danger', 'err-bg'], ['warn', 'panel'], ['ok', 'ok-bg'],
    ['#ffffff', 'primary'], ['#ffffff', 'primary-d'], ['#ffffff', 'danger'], ['#ffffff', 'danger-d'],
    ['shell-text', 'shell'], ['shell-text', 'shell-raised'], ['shell-muted', 'shell'], ['green-200', 'shell'],
  ])('%s on %s', (fg, bg) => expect(contrast(color(fg), color(bg))).toBeGreaterThanOrEqual(4.5));

  it.each(['bg', 'panel', 'shell'])('the focus ring is visible on %s', (bg) => expect(contrast(color('focus'), color(bg))).toBeGreaterThanOrEqual(3));

  // the same mix as .status-dot in styles.css; the owner may give a status any colour
  it('a status pill stays readable in every colour', () => {
    const steps = [0, 51, 102, 153, 204, 255];
    for (const r of steps) for (const g of steps) for (const b of steps) {
      const c: Rgb = [r, g, b];
      expect(contrast(mix(c, color('text'), 0.35), mix(c, hex('#fff'), 0.13)), `rgb(${c.join()})`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
