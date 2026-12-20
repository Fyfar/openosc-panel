// SYST:CAP?: `KEY=value` fields separated by commas, a list value with `;` between its items. Keys this panel
// doesn't read are dropped here; a value it doesn't know is dropped where the field is read (words()).
const KEYS = [
  'MODEL', 'FW', 'CHAN', 'REC', 'GEN', 'DMM', 'INTL', 'PAR', 'UPL', 'INST', 'DATA', 'CAL',
  'CODES', 'TIMEBASE', 'VDIV', 'PROBE', 'COUP', 'BWL', 'SLOPE', 'ROLL', 'REM', 'TRIGREC',
  'TRIG', 'DEPTH', 'MODE', 'GENF', 'DUTY', 'GENLEV', 'GENOFF', 'DMMF', 'DMMX', 'SCOPE',
] as const;
type Key = (typeof KEYS)[number];
type Fields = Partial<Record<Key, string[]>>;

export function parseCaps(reply: string): Fields {
  const f: Fields = {};
  for (const part of reply.split(',')) {
    const at = part.indexOf('='), key = part.slice(0, at).trim() as Key;
    const items = part.slice(at + 1).split(';').map((v) => v.trim()).filter(Boolean);
    if (at > 0 && KEYS.includes(key) && items.length) f[key] = items;
  }
  return f;
}

export const text = (f: Fields, k: Key): string | undefined => f[k]?.join(';');
export const words = <W extends string>(f: Fields, k: Key, known: readonly W[]): W[] => (f[k] ?? []).filter((v): v is W => known.includes(v as W));

// The numbers of a field, ascending: each item a number or `min..max`, the 1-2-5 steps between them inclusive.
export function nums(f: Fields, k: Key): number[] {
  const out = (f[k] ?? []).flatMap((v) => {
    const [a, b] = v.split('..').map(Number);
    return v.includes('..') ? steps125(a, b) : [a];
  });
  return [...new Set(out.filter(Number.isFinite))].sort((x, y) => x - y);
}

function steps125(min: number, max: number): number[] {
  if (!(min > 0 && max >= min)) return [];
  const out: number[] = [];
  for (let e = Math.floor(Math.log10(min)); 10 ** e <= max * 1.000001; e++)
    for (const m of [1, 2, 5]) {
      const v = +(m * 10 ** e).toPrecision(3);
      if (v >= min / 1.000001 && v <= max * 1.000001) out.push(v);
    }
  return out;
}

// `min..max:step` (DUTY, GENLEV, GENOFF); null when absent or not three numbers in order.
export function span(f: Fields, k: Key): { min: number; max: number; step: number } | null {
  const m = /^(.+)\.\.(.+):(.+)$/.exec(text(f, k) ?? ''), [min, max, step] = (m ?? []).slice(1).map(Number);
  return m && Number.isFinite(min) && max >= min && step > 0 ? { min, max, step } : null;
}

// `name:min..max` items (GENF) as [name, min, max]; an item that isn't one is dropped.
export function ranges(f: Fields, k: Key): [string, number, number][] {
  return (f[k] ?? []).flatMap((v) => {
    const m = /^(\w+):(.+)\.\.(.+)$/.exec(v), [min, max] = (m ?? []).slice(2).map(Number);
    return m && min > 0 && max >= min ? [[m[1], min, max] as [string, number, number]] : [];
  });
}
