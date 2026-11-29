// The fake device the check-link/-dmm/-dmm-log/-scope scripts drive, and their shared helpers.
// Each script is its own process (scripts/run-checks.mjs runs them in parallel): own store, own link.
import assert from 'node:assert/strict';
import { sleep } from '../src/link.ts';
import { clearDmmData, dmmCsvParts, dmmRec, stopDmmLog } from '../src/io/dmm.ts';

export const enc = new TextEncoder();
const dec = new TextDecoder();
export const IDN = 'OpenOSC,DS1052,TEST0001,0.21.7';
export type Answer = string | Uint8Array | { after: number; reply: string } | null;

// Answers each line in order and only after the previous answer, like the firmware. `ahead`: the most
// lines ever received past the last answered query (the firmware parser holds 4).
export function fakePort(answer: (cmd: string) => Answer) {
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let busy = Promise.resolve();
  let pending = '', answered = -1;
  const written: string[] = [];
  const seen = { ahead: 0 };
  const emit = (b: Uint8Array) => { try { out.enqueue(b); } catch { /* port closed */ } };
  const port = {
    readable: new ReadableStream<Uint8Array>({ start(c) { out = c; } }),
    writable: new WritableStream<Uint8Array>({
      write(chunk) {
        pending += dec.decode(chunk);
        for (let i = pending.indexOf('\n'); i >= 0; i = pending.indexOf('\n')) {
          const cmd = pending.slice(0, i), at = written.length;
          pending = pending.slice(i + 1);
          written.push(cmd);
          seen.ahead = Math.max(seen.ahead, at - answered);
          busy = busy.then(async () => {
            await sleep(0); // a real port's reads are tasks: a loop that never sleeps must not starve timers
            const a = answer(cmd);
            if (a === null) return;
            if (a instanceof Uint8Array) emit(a);
            else if (typeof a === 'string') emit(enc.encode(a + '\n'));
            else { await sleep(a.after); emit(enc.encode(a.reply + '\n')); }
            if (cmd.includes('?')) answered = at;
          });
        }
      },
    }),
    open: async () => {},
    close: async () => {},
    getInfo: () => ({}),
  };
  // drop: the cable is pulled (the reader errors, as Web Serial's does).
  return { port: port as unknown as SerialPort, written, seen, drop: () => out.error(new Error('device lost')) };
}

// Each check file counts its own asserts and prints them at the end.
let checks = 0;
export const check = (n = 1) => void (checks += n);
export const passed = (name: string) => console.log(`${name}: ${checks} checks passed`);

export async function until(cond: () => boolean, what: string, ms = 2000) {
  for (const end = performance.now() + ms; !cond() && performance.now() < end;) await sleep(10);
  assert.ok(cond(), what);
  check();
}

// Recorded data outlives a loop and a link: each DMM section starts from none.
export const freshDmm = async () => { stopDmmLog(); await clearDmmData(); };
export const dmmCsv = () => dmmCsvParts().join('');
// The recorded entries; NaN = a break (OL, blank or pause).
export const recValues = () => Array.from({ length: dmmRec.length }, (_, i) => dmmRec.v(i));
export const lastValue = () => dmmRec.v(dmmRec.length - 1);

// A fake from three tables: set-commands change state, `wave` queries are computed, `cfg` are fixed.
export function tableDevice(setting: Record<string, (arg: string) => void>, wave: Record<string, () => Answer>, cfg: Record<string, string>) {
  return fakePort((c) => {
    const [cmd, arg] = c.split(' ');
    setting[cmd]?.(arg);
    return wave[c]?.() ?? cfg[c] ?? (c.includes('?') ? 'NAN' : null);
  });
}
