// The Scope calibration dialog's device side: the meter's own SYST:CAL procedures followed through
// SYST:CAL:STAT?, and the panel's before/after readings. index.ts holds the lease ('cal') from open to close, so
// nothing else talks to the meter meanwhile: a waveform read pending while a run holds the scope stalls the
// meter's one-command queue. Below FW.calQuery USB only (App's menu): a run starves the Wireless Module of SCPI until it ends.
import { CAL_NONE, CAL_RESULTS, cellKey, frameMean, gainBefore, parseCalGain, parseCalStat, type CalRun, type CalStat, type CalView, type GainResult, type ZeroResult } from '../cal';
import { fwHas, MODELS, oneInput, VDIV_MV } from '../device';
import type { Frame } from '../frame';
import { fmtVolt } from '../format';
import { t } from '../i18n';
import { sleep } from '../link';
import { latestSeq, putScopeBack, readSaved, scopeRestore, untilRecord, type Saved } from './bode';
import { ctl, errText, fail, get, link, num, on, set } from './core';
import { fetchChannel, forgetWav } from './scope';

const wait = () => (link.kind === 'usb' ? 3000 : 8000);
const POLL_MS = 250;
const READ_PTS = 4096; // samples a channel for a mean: a quick read over Bluetooth, noise still < 0.1 % of a span
let remoteWas = false;
let saveRefused = false;
let active: Promise<void> = Promise.resolve();
let checkGo: ((go: boolean) => void) | null = null; // the after-check waits for the grounded tip (calCheck)
const isOpen = () => get().lease === 'cal' && !link.closed;
const chans = (): (0 | 1)[] => (oneInput(get().model) ? [0] : [0, 1]);

const patchCal = (p: Partial<CalView>) => set({ cal: { ...get().cal, ...p } });
const patchRun = (p: Partial<CalRun>) => { const r = get().cal.run; if (r) patchCal({ run: { ...r, ...p } }); };

// Remote refuses every calibration start (-221): off while the dialog is open, back on at close.
export async function calBegin() {
  set({ cal: CAL_NONE });
  remoteWas = on(await link.q('SYST:REM?', wait()).catch(() => '0'));
  if (remoteWas && !(await ctl(['SYST:REM OFF'], wait()))) set({ remote: false });
  await readStored();
}

// The zero in force and every range's stored gain, in one batch: at open and after each run.
async function readStored() {
  if (!fwHas(get().idn?.fw, 'calQuery') || !isOpen()) return;
  const cells = chans().flatMap((ch) => VDIV_MV.map((mv) => ({ ch, mv })));
  // The meter's input, as gainRun: under Swap CH1/CH2 the panel's CH1 is its CH2 (Link swaps only CHANn).
  const lines = ['SYST:CAL:ZERO?', ...cells.map(({ ch, mv }) => `SYST:CAL:GAIN? ${(link.swapped ? 1 - ch : ch) + 1},${mv / 1000}`)];
  const r = await link.run(lines, wait()).catch(() => null);
  if (!r) return;
  const gain: Record<string, number> = {};
  let enabled = false;
  cells.forEach(({ ch, mv }, k) => {
    const g = parseCalGain(r[k + 1]?.text ?? '');
    if (g) { gain[cellKey(ch, mv)] = g.gain; enabled = g.enabled; }
  });
  patchCal({ stored: { zero: r[0]?.text?.trim() ?? '', gain, enabled } });
}

// A run still going is cancelled on the meter (the previous correction stays), then the scope put back.
export async function calEnd() {
  calCheck(false);
  if (get().cal.run && !link.closed) await ctl(['SYST:CAL:ABOR'], wait(), true);
  await active;
  if (remoteWas && !link.closed && !(await ctl(['SYST:REM ON'], wait()))) set({ remote: true });
  remoteWas = false;
}

const stat = async () => parseCalStat(await link.q('SYST:CAL:STAT?', wait()).catch(() => ''));
const refusal = (err: string) =>
  err.startsWith('-222') ? t('the reference does not fit this range') : err.startsWith('-221') ? t('refused: close menus on the meter and try again') : err;
const resultText = (st: CalStat) => t(CAL_RESULTS[st.result] ?? st.result);

// Starts one procedure and follows it until the meter is idle again: its last STAT?, or why it never ran. A
// newer `run` is ours; a start the meter refused itself still counts one and carries its reason.
async function runCal(cmd: string): Promise<CalStat | string> {
  const run0 = (await stat())?.run ?? 0;
  const err = await ctl([cmd], wait(), true);
  for (;;) {
    const st = await stat();
    if (st && st.run > run0) {
      if (st.state === 'IDLE' || err) return st;
      patchRun({ step: st.state, percent: st.percent, values: st.values });
    } else if (err) return refusal(err);
    if (!isOpen()) return t('cancelled');
    await sleep(POLL_MS);
  }
}

// Newest records of `list`, each from an acquisition that started after this call (s0 + 2, as Bode's freshPair).
async function freshFrames(list: (0 | 1)[]): Promise<Frame[] | null> {
  const until = performance.now() + wait();
  const s0 = await untilRecord(until, latestSeq, isOpen);
  if (s0 === null) return null;
  const out: Frame[] = [];
  for (const i of list) {
    let f: Frame | null = null;
    while (!f || f.seq < s0 + 2) {
      f = await untilRecord(until, (ms) => fetchChannel(i, READ_PTS, ms, true), isOpen);
      if (!f) return null;
    }
    out.push(f);
  }
  return out;
}

// `body` runs at `setup` and its result is returned: never at the user's acquisition settings (a stopped scope, Normal
// trigger or 1 s/div would leave a read waiting), the way Bode reads, and everything put back after. `setup` gets
// the device's own readback (probe, V/div). Null when the setup was refused or the link failed.
async function onScope<T>(setup: (s: Saved) => string[], body: (s: Saved) => Promise<T>): Promise<T | null> {
  const qual = fwHas(get().idn?.fw, 'qualTrig');
  let restore: string[] | null = null;
  try {
    const saved = await readSaved(qual);
    restore = scopeRestore(saved);
    forgetWav();
    const depth = MODELS[get().model].depths[0] / 2;
    const cmds = [...(qual ? ['TRIG:MODE EDGE'] : []), ...chans().map((i) => `CHAN${i + 1}:DISP ON`), ...setup(saved),
      'ACQ:ROLL OFF', `ACQ:MDEP ${depth}`, 'TIM:SCAL 0.001', 'TIM:OFFS 0', 'TRIG:SWE AUTO', 'RUN'];
    return (await ctl(cmds, wait(), true)) ? null : await body(saved);
  } catch {
    return null;
  } finally {
    if (restore && !link.closed) await putScopeBack(restore, wait());
  }
}
const means = async (list: (0 | 1)[]) => (await freshFrames(list))?.map(frameMean) ?? null;

const probeOf = (s: Saved, ch: 0 | 1) => num(ch ? s.p2 : s.p1) || 1;

function track(job: Promise<void>) {
  active = job.catch((e) => { if (!link.closed) fail(t('Calibration: {err}', { err: errText(e) })); })
    .then(readStored).catch(() => {}).finally(() => patchCal({ run: null }));
}

const startRun = (run: Omit<CalRun, 'step' | 'percent' | 'values' | 'note'>) => {
  if (get().cal.run || !isOpen()) return false;
  saveRefused = false;
  patchCal({ run: { ...run, step: 'RUN', percent: 0, values: [], note: null } });
  return true;
};

// One range of one channel: vdivMv at the input, vref at the probe tip (the meter divides by the probe).
export function startGain(ch: 0 | 1, vdivMv: number, vref: number) {
  if (startRun({ ch, vdivMv, vref })) track(gainRun(ch, vdivMv, vref));
}

async function gainRun(ch: 0 | 1, vdivMv: number, vref: number) {
  const done = (r: GainResult) => patchCal({ gain: { ...get().cal.gain, [cellKey(ch, vdivMv)]: r } });
  // The meter calibrates a physical input; under Swap CH1/CH2 the panel's CH1 is its CH2 (Link.swapped).
  const st = await runCal(`SYST:CAL:GAIN ${(link.swapped ? 1 - ch : ch) + 1},${vdivMv / 1000},${vref}`);
  if (typeof st === 'string') return done({ error: st });
  if (st.result !== 'COMPLETE') return done({ error: saveRefused ? t('the meter refused Save: nothing saved') : resultText(st) });
  const before = gainBefore(st.values[0], st.values[1]);
  patchRun({ step: 'CHECK' });
  // The reference, then the grounded tip, at the calibrated range and one setup: their difference cancels the
  // zero error a single reading carries (a code is ~2 % of a small reference). The user may skip the ground.
  const n = ch + 1, at = (s: Saved) => (vdivMv / 1000) * probeOf(s, ch);
  const r = await onScope((s) => [`CHAN${n}:COUP DC`, `CHAN${n}:SCAL ${at(s)}`, `CHAN${n}:OFFS 0`], async () => {
    const ref = (await means([ch]))?.[0];
    if (!ref || ref.clipped) return { ref, gnd: undefined };
    patchRun({ step: 'GROUND' });
    if (!(await new Promise<boolean>((go) => { checkGo = go; })) || !isOpen()) return { ref, gnd: undefined };
    patchRun({ step: 'CHECK_GND' });
    return { ref, gnd: (await means([ch]))?.[0] };
  });
  const volts = r?.ref && r.gnd && !r.ref.clipped && !r.gnd.clipped ? r.ref.mean - r.gnd.mean : null;
  done({ before, volts, after: volts === null ? null : volts / vref - 1, clipped: !!r?.ref?.clipped || !!r?.gnd?.clipped });
}

// Hardware zero, both channels; the grounded means at the user's V/div before and after.
export function startZero() {
  if (startRun({ ch: null, vdivMv: 0, vref: 0 })) track(zeroRun());
}

async function zeroRun() {
  const list = chans(), done = (r: ZeroResult) => patchCal({ zero: r });
  const setup = () => list.flatMap((i) => [`CHAN${i + 1}:COUP DC`, `CHAN${i + 1}:OFFS 0`]);
  const read = () => onScope(setup, async (saved) => ({ saved, m: await means(list) }));
  const volts = (r: Awaited<ReturnType<typeof read>>) => list.map((_, k) => r?.m?.[k]?.mean ?? NaN);
  const first = await read();
  // The user's V/div (as displayed, probe included) the means were read at.
  const at = list.map((i) => (first ? `${fmtVolt(num(i ? first.saved.s2 : first.saved.s1))}/div` : '?'));
  const st = await runCal('SYST:CAL:ZERO HARD');
  if (typeof st === 'string') return done({ error: st });
  if (st.result !== 'COMPLETE') return done({ error: resultText(st) });
  done({ at, before: volts(first), after: volts(await read()) });
}

async function calCmd(cmd: string) {
  const err = await ctl([cmd], wait(), true);
  if (err) patchRun({ note: refusal(err) });
  return err;
}
// The after-check: true once the tip is grounded, false to skip it.
export function calCheck(go: boolean) { const g = checkGo; checkGo = null; g?.(go); }
export const calProceed = () => void calCmd('SYST:CAL:GAIN:PROC');
export const calCancel = () => void calCmd('SYST:CAL:ABOR');
export async function calSave() {
  if (!(await ctl(['SYST:CAL:GAIN:SAVE'], wait(), true))) return;
  saveRefused = true;
  patchRun({ note: t('The meter refused Save. Cancel leaves the gain as it was.') });
}
