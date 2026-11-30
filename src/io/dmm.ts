// Multimeter: config read/write, reading poll loop and parsing. The logging rules are in ../dmmlog.
import { HOLD_MODES, type DmmFunc } from '../device';
import { dmmCsvParts, dmmRec, logReading, measuredAs, recChanged, shownFunc } from '../dmmlog';
import { emptyStats } from '../dsp';
import { sleep } from '../link';
import type { State } from '../store';
import { tcCelsius, type TcType } from '../thermocouple';
import { alive, ctl, download, get, lastSent, link, now, num, on, remote, set } from './core';

type Dmm = State['dmm'];

const CONF: Record<DmmFunc, string> = {
  VDC: 'CONF:VOLT:DC', VAC: 'CONF:VOLT:AC', MVDC: 'CONF:MVOL:DC', MVAC: 'CONF:MVOL:AC',
  ADC: 'CONF:CURR:DC', AAC: 'CONF:CURR:AC', MADC: 'CONF:MCUR:DC', MAAC: 'CONF:MCUR:AC',
  RES: 'CONF:RES', CONT: 'CONF:CONT', DIOD: 'CONF:DIOD', CAP: 'CONF:CAP', TEMP: 'CONF:TEMP',
};

export function dmmDiff(a: Dmm, b: Dmm): string[] {
  const c: string[] = [];
  if (a.func !== b.func) return [CONF[b.func]]; // a function change resets range/hold/rel on the device
  if (a.auto !== b.auto) c.push(`AUTO ${b.auto ? 'ON' : 'OFF'}`);
  if (!b.auto && (a.range !== b.range || a.auto !== b.auto)) c.push(`RANGe ${b.range + 1}`);
  if (a.holdMode !== b.holdMode) c.push(`SYST:DMM:HOLD:MODE ${b.holdMode}`);
  if (a.hold !== b.hold) c.push(`SYST:DMM:HOLD ${b.hold ? 'ON' : 'OFF'}`);
  if (a.rel !== b.rel) c.push(`SYST:DMM:REL ${b.rel ? 'ON' : 'OFF'}`);
  // A value selects the Manual junction. Never NONE: that leaves Type K for DC mV, and the MCU
  // junction has no SCPI (meter menu only), so `null` just means "not set from here".
  if (b.cj !== null && a.cj !== b.cj) c.push(`SYST:DMM:TEMP:CJUN ${b.cj}`);
  return c;
}

// dmm::Function, field 0 of SYST:DMM:RES?, in the firmware's order. 13 (Unknown) is none of these.
const BY_ID: DmmFunc[] = ['VDC', 'VAC', 'RES', 'CONT', 'DIOD', 'CAP', 'ADC', 'AAC', 'MVDC', 'MVAC', 'MADC', 'MAAC', 'TEMP'];

let discardNext = false;
let confBusy = false; // our CONF is out: the meter answers the old function until it settles
let lastFunc = '';
// Outlives the loop: a view change restarts it, and the reading it finds must not be recorded again.
let lastSeq = NaN;
const UNIT_Q = 'SYST:DMM:TEMP:UNIT?';

export async function flushDmm(a: Dmm, b: Dmm) {
  const c = dmmDiff(a, b);
  if (!c.length) return;
  const conf = c[0].startsWith('CONF');
  confBusy = conf;
  const err = await ctl(c, conf ? 12000 : 3000).finally(() => { confBusy = false; }); // CONF waits for the meter chip, up to 8 s
  if (!conf) return;
  // Only an accepted CONF changes the function: a refused one leaves the old readings valid. Set after
  // the reply, so a RES? already in flight can't consume discardNext (Link answers batches in order).
  if (!err) { discardNext = true; clearReading(); }
  // Type K is refused (-221) while no cold junction is configured (DataAccess::selectDmmFunction). With a
  // manual junction stored, -221 means something else (busy); a timeout is never about the junction.
  set({ junctionNeeded: b.func === 'TEMP' && b.cj === null && !!err?.startsWith('-221') });
  await readDmmCfg(true).catch(() => {}); // the loop's FUNC? poll catches up
}

function funcFromDevice(s: string, ranges: number[]): DmmFunc | null {
  const f = s.replace(/"/g, '').trim().toUpperCase();
  const small = ranges.length > 0 && Math.max(...ranges) < 1; // mV / mA report as VOLT / CURR
  const map: Record<string, DmmFunc> = {
    VOLT: small ? 'MVDC' : 'VDC', 'VOLT AC': small ? 'MVAC' : 'VAC',
    CURR: small ? 'MADC' : 'ADC', 'CURR AC': small ? 'MAAC' : 'AAC',
    RES: 'RES', CONT: 'CONT', DIOD: 'DIOD', CAP: 'CAP', TEMP: 'TEMP',
  };
  return map[f] ?? null;
}

async function readDmmCfg(force = false) {
  // FUNC2 FREQ: SYST:DMM:RES? reports the secondary (AC Hz) only after it; the flag is off at boot.
  // *CLS: CJUN? queues -230 when no junction is stored; don't leave it for the console to report.
  const [func, list, auto, hold, rel, hmode, cjun, unit] = await link.texts(['FUNC2 FREQ', 'FUNC?', 'SYST:DMM:RANG:LIST?', 'AUTO?', 'SYST:DMM:HOLD?', 'SYST:DMM:REL?', 'SYST:DMM:HOLD:MODE?', 'SYST:DMM:TEMP:CJUN?', UNIT_Q, '*CLS']);
  const ranges = list.split(',').slice(1).map(Number).filter(Number.isFinite);
  const f = funcFromDevice(func, ranges);
  const fahrenheit = unit === 'F';
  const temp = f !== null && measuredAs(f, get().tc).func === 'TEMP';
  if ((func !== lastFunc && lastFunc) || (temp && fahrenheit !== get().fahrenheit)) clearReading();
  lastFunc = func;
  set({ ranges, fahrenheit });
  // The meter still answers its old function while our CONF settles or a newer edit waits to be sent:
  // applying it would undo that edit (and its thermocouple type) before it reaches the meter.
  if (confBusy || unsent()) return;
  // An app type applies only on DC mV: the meter's keys (mV → Type K) or a refused CONF end it.
  if (f && f !== 'MVDC' && get().tc) set({ tc: null });
  const holdMode = HOLD_MODES.find((h) => hmode.toUpperCase().startsWith(h));
  const cj = num(cjun); // the stored manual junction; NAN (-230) when none is set
  remote('dmm', { ...(f ? { func: f } : {}), ...(holdMode ? { holdMode } : {}), auto: on(auto), hold: on(hold), rel: on(rel), cj: Number.isFinite(cj) ? cj : null }, force);
}

// A local edit of the `dmm` slice not flushed yet (`flush` sets `lastSent` when it sends).
const unsent = () => lastSent.dmm !== undefined && get().dmm !== lastSent.dmm;

type Poll = { func?: string; n: number; winT: number; cfgDue: number };

export async function dmmLoop(id: number) {
  const p: Poll = { n: 0, winT: now(), cfgDue: 0 };
  while (alive(id)) {
    let waited = false;
    try {
      waited = await poll(p);
    } catch {
      if (link.closed) break;
      p.cfgDue = 0; // a query timed out (Link has resynced): re-read the config, keep polling
    }
    if (now() - p.winT > 2000) {
      set({ stats: `CDC · ${((p.n * 1000) / (now() - p.winT)).toFixed(1)} readings/s · errors ${get().errors}` });
      p.n = 0; p.winT = now();
    }
    if (!waited) await sleep(100); // DMM queries cost ~0.5 ms; the meter chip gives ~3 readings/s
  }
}

// A hidden tab runs timers about once a second (Chrome, Firefox), so there READ? paces the loop: the
// firmware answers it at the meter's next reading (2 s at most, then NAN/-230), and RES? right after it
// carries that reading (every sequence number, ~330 ms apart, ZT703S 0.21.19). Not while visible: an
// edit would wait behind it, up to 2 s on a slow function. Under HOLD it answers NAN/-221 at once.
const waitsForReading = () => typeof document !== 'undefined' && document.hidden && !get().dmm.hold;

// True when the meter itself paced this pass (READ? answered a reading).
async function poll(p: Poll): Promise<boolean> {
  if (!p.cfgDue) { await readDmmCfg(true); p.cfgDue = now() + 1500; }
  const wait = waitsForReading();
  const replies = await link.texts(wait ? ['READ?', 'SYST:DMM:RES?', '*CLS'] : ['SYST:DMM:RES?']);
  // SYST:DMM:RES?: func id, value, status, sec value, sec qty, range idx, range mode, HOLD, REL, seq, ts
  const f = replies.at(-1)!.split(',');
  if (f.length >= 10) {
    if (+f[9] !== lastSeq) await take(p, f);
    // Range index is 1-based, 0 = unknown (scpi/meter.cpp): keep the last known one then.
    remote('dmm', { ...(f[6] !== '-1' ? { auto: f[6] === '1' } : {}), ...(+f[5] > 0 ? { range: +f[5] - 1 } : {}), hold: f[7] === '1', rel: f[8] === '1' });
  }
  if (now() > p.cfgDue) {
    p.cfgDue = now() + 1500;
    await readDeviceSide();
  }
  return wait && replies[0] !== 'NAN';
}

// A reading not seen before.
async function take(p: Poll, f: string[]) {
  lastSeq = +f[9];
  p.n++;
  // FUNC? says VOLT for V and mV alike (CURR for A and mA): the reading's id shows a change on the
  // meter's keys. Read the new ranges before the reading is used.
  if (p.func !== undefined && p.func !== f[0]) await readDmmCfg(true);
  p.func = f[0];
  // The first reading after CONF is a settling placeholder (read 0 in 3 of 3 tests).
  if (discardNext) discardNext = false;
  else pushReading(f);
}

// What the device can change by itself: the function on its keys, the temperature unit in its menu,
// Remote ending (MENU hold) or starting from its menu.
async function readDeviceSide() {
  const temp = shownFunc(get()).func === 'TEMP'; // also an app thermocouple type: °C / °F follows the meter
  const [func, rem, unit] = await link.texts(['FUNC?', 'SYST:REM?', ...(temp ? [UNIT_Q] : [])]);
  if (rem !== 'NAN' && on(rem) !== get().remote) set({ remote: on(rem) });
  if (func !== lastFunc || (temp && (unit === 'F') !== get().fahrenheit)) await readDmmCfg(true);
}

type Reading = NonNullable<State['reading']>;

// One SYST:DMM:RES? reply in the shown unit.
function readingOf(f: string[], s: Pick<State, 'fahrenheit' | 'tc' | 'tcCj'>): Reading {
  return { ...valueOf(f, s), ...(BY_ID[+f[0]] ? measuredAs(BY_ID[+f[0]], s.tc) : {}) };
}

function valueOf(f: string[], s: Pick<State, 'fahrenheit' | 'tc' | 'tcCj'>): Reading {
  const raw = num(f[1]), status = +f[2], sec = num(f[3]);
  // Overload is NAN with status 6; 1E+9 is the sentinel of MEAS?.
  const over = status === 6 || raw >= 9e8;
  const blank = !over && (status === 14 || !Number.isFinite(raw));
  if (s.tc && BY_ID[+f[0]] === 'MVDC') return tcReading(s.tc, raw, over, blank, f, s);
  const fahrenheit = s.fahrenheit;
  // Temperature (function 12) is always °C here, the meter converts only its screen. Under REL it is
  // a difference: no +32.
  const shown = fahrenheit && f[0] === '12' ? raw * 1.8 + (f[8] === '1' ? 0 : 32) : raw;
  return { v: over || blank ? null : shown, over, blank, sec: Number.isFinite(sec) && sec !== 0 ? sec : null, seq: +f[9] };
}

// A DC mV reading as the app's thermocouple type. Under REL it is a mV difference: no temperature.
function tcReading(tc: TcType, raw: number, over: boolean, blank: boolean, f: string[], s: Pick<State, 'fahrenheit' | 'tcCj'>): Reading {
  const rel = f[8] === '1';
  const c = over || blank || rel ? null : tcCelsius(tc, raw, s.tcCj);
  const shown = c === null ? null : s.fahrenheit ? c * 1.8 + 32 : c;
  return { v: shown, over: over || (!blank && !rel && c === null), blank: blank || rel, sec: over || blank ? null : raw, seq: +f[9] };
}

function pushReading(f: string[]) {
  const reading = readingOf(f, get());
  set({ reading });
  // REL and HOLD readings are not the current: the charge skips them, as the meter's does.
  if (BY_ID[+f[0]]) logReading(BY_ID[+f[0]], reading.v, +f[5], f[7] !== '1' && f[8] !== '1');
}

function clearReading() {
  set({ reading: null, junctionNeeded: false });
}

export async function clearDmmData() {
  dmmRec.clear();
  set({ ...recChanged(), recorded: null, dstats: emptyStats() });
  await ctl(['SYST:DMM:STAT:RES']);
}

export function exportDmmLog() {
  download(`dmm-${Date.now()}.csv`, new Blob(dmmCsvParts(), { type: 'text/csv' }));
}
