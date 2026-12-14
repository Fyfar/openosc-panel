import { t } from './i18n';
// Waveform maths on captured frames: Bode tone measurement, the scope's browser-side
// measurements (the fallback before firmware 0.21.9's WAV:MEAS?) and FFT, plus DMM statistics and
// the trend's Y floor. Pure, no device access.
// PEAK frames (WAV:POIN:MODE PEAK) carry each bucket's min and max in lo/hi; volts is then their
// midpoint, good for drawing levels but not for spectra.
// `win` and `scale` say where a device frame sits in its record (samples first…end − 1, `interval`
// seconds apart) and how its bytes became volts: enough to read the same window again. The screen spans
// `len` samples from `start` (fractional on a sparse screen, see screenWindow).
import { isRolling, TIMEBASES } from './device';

export type RecordWindow = { first: number; end: number; interval: number; start: number; len: number };
type Scale = { yinc: number; zero: number; yref: number }; // volts = (byte − yref − zero) · yinc
export type Frame = {
  ch: 0 | 1; seq: number; xinc: number; xorig: number; volts: Float32Array; lo?: Float32Array; hi?: Float32Array;
  win?: RecordWindow; scale?: Scale;
  screen?: number; clipped?: boolean; // full-rate FFT data: samples across the screen; any on an ADC rail
};

// The frame's record has a trigger: its index (−origin0 / interval, from the frame's own window) is past 0,
// rounding dust aside (screenWindow's test). Without a window: unknown, taken as none.
export const triggered = (f: Frame) => !!f.win && Math.round((f.win.first * f.win.interval - f.xorig) / f.win.interval) > 0;

// Where an untriggered record is placed as if triggered: its pretrigger point, where the firmware puts a triggered
// record's trigger (trigger_record.cpp: (N − 1)·‰/1000, floored). `pos`: TRIG:POS in %.
export const pretrigIdx = (samples: number, pos: number) => Math.floor(((samples - 1) * Math.round(pos * 10)) / 1000);

// Seconds from frame f's time 0 to its trigger point: 0 when triggered (xorigin is trigger-relative); untriggered
// (xorigin 0, time 0 = the record's start) the pretrigger point of its `samples`-long record. References keep
// trigger-relative time, so they line up only after this shift.
export function trigShift(f: Frame, samples: number, pos: number) {
  return f.win && !triggered(f) ? f.xorig + (pretrigIdx(samples, pos) - f.win.first) * f.win.interval : 0;
}

// The time of point i: a PEAK bucket's at the centre of its samples, (stride − 1) / 2 past its first. WAV:VIEW? sends
// pairs even for 1-sample buckets: those must land on their sample, as a WAV:FRAM? sample does (stopped zoom).
export function pointTime(f: Frame, i: number) {
  const interval = f.win?.interval ?? f.xinc / 2; // no window: a 2-sample bucket, as drawn before
  return f.xorig + i * f.xinc + (f.lo ? (f.xinc - interval) / 2 : 0);
}

// The scope settings that place a frame in time on the plot.
type TimeView = Parameters<typeof isRolling>[0] & { trig: { pos: number } };

// A rolling record has no trigger. A stopped one under Roll settings (Auto, Stop after a Single) keeps its
// trigger and is placed by it, as on the device (bench 0.30.0).
export const rolls = (s: TimeView, f: Frame) => isRolling(s) && !triggered(f);

// The time span across the plot: the frame's own window. Roll (Auto, ≥ 200 ms/div) fills from the
// right: a record still shorter than the screen ends at its right edge, at the real timebase, as on the device.
// No frame: time 0 (the trigger) at the trigger point, where a frame would put it (references still show).
// Zoomed: the zoom's window, so a step redraws the frames held at once, until its own read arrives.
export function timeWindow(s: TimeView, f0: Frame | undefined, zoom: { start: number; len: number } | null) {
  const screen = 10 * TIMEBASES[s.tb];
  if (!f0) return { t0: -(s.trig.pos / 100) * screen, span: screen };
  const fspan = f0.xinc * f0.volts.length, w = f0.win;
  if (rolls(s, f0) && fspan < screen) return { t0: f0.xorig + fspan - screen, span: screen };
  const v = zoom ?? w;
  return w && v ? { t0: f0.xorig + (v.start - w.first) * w.interval, span: v.len * w.interval } : { t0: f0.xorig, span: fspan };
}

// Samples wider apart than a column (undecimated) are joined (eachJoinedPoint); otherwise min/max of the samples
// (or PEAK buckets) per column (eachColumn). A reference keeps its points, so zoomed in past them it is joined too:
// as columns, a PEAK bucket holding an edge would fill its whole width from min to max (owner bench 0.38.0).
export const joins = (f: Frame, span: number, W: number, ref = false) =>
  (ref || (!!f.win && f.xinc < 1.5 * f.win.interval)) && (f.xinc / span) * W > 1;

// Each of W columns across t0…t0 + span: the min and max of the samples (PEAK: of lo and hi) under it.
export function eachColumn(f: Frame, W: number, t0: number, span: number, fn: (x: number, mn: number, mx: number) => void) {
  const lo = f.lo ?? f.volts, hi = f.hi ?? f.volts, n = lo.length;
  for (let x = 0; x < W; x++) {
    const i0 = Math.max(0, Math.floor((t0 + (x / W) * span - f.xorig) / f.xinc));
    const i1 = Math.min(n, Math.ceil((t0 + ((x + 1) / W) * span - f.xorig) / f.xinc));
    if (i1 <= 0 || i0 >= n) continue;
    let mn = Infinity, mx = -Infinity;
    for (let i = i0, end = Math.max(i1, i0 + 1); i < end; i++) { if (lo[i] < mn) mn = lo[i]; if (hi[i] > mx) mx = hi[i]; }
    fn(x, mn, mx);
  }
}

// The points of a joined trace in order (x in columns of W): those on screen and one past each edge, a point every
// ~2 columns between them for Sinc/Spline (interpAt). A PEAK bucket is its min then its max at its centre; WAV:VIEW?
// pairs of one sample each are samples (volts = their mean).
// ponytail: the data read ends one sample past the screen, so the edge gaps narrow to Spline/Linear where the meter
// (whole record) draws Sinc; pad the read and trim every consumer (measurements, FFT, MATH) to the screen if it shows.
export function eachJoinedPoint(f: Frame, W: number, t0: number, span: number, interp: Interp, fn: (x: number, v: number) => void) {
  const n = f.volts.length, x = (i: number) => ((pointTime(f, i) - t0) / span) * W;
  const first = Math.max(0, Math.floor((t0 - f.xorig) / f.xinc) - 1), end = Math.min(n, Math.ceil((t0 + span - f.xorig) / f.xinc) + 1);
  const { lo, hi } = f, buckets = lo && hi && !(f.win && f.xinc < 1.5 * f.win.interval);
  for (let i = first; i < end; i++) {
    if (buckets) { fn(x(i), lo[i]); fn(x(i), hi[i]); continue; }
    const x0 = x(i);
    fn(x0, f.volts[i]);
    if (interp === 'linear' || i + 1 >= end) continue;
    const dx = x(i + 1) - x0, steps = Math.ceil(dx / 2);
    for (let k = 1; k < steps; k++) fn(x0 + (dx * k) / steps, interpAt(f.volts, i, k / steps, interp));
  }
}

export function extent(v: Float32Array) {
  let mn = Infinity, mx = -Infinity;
  // Indexed: for-of over a typed array is several times slower, and this runs on 65 536 samples.
  for (let i = 0; i < v.length; i++) { const x = v[i]; if (x < mn) mn = x; if (x > mx) mx = x; }
  return { mn, mx };
}

// Mean removed and Hann weight applied once, so each trial frequency costs one rotation per sample.
function hannWeighted(v: Float32Array) {
  const n = v.length, out = new Float64Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) mean += v[i];
  mean /= n;
  let sum = 0;
  for (let i = 0; i < n; i++) { const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)); out[i] = (v[i] - mean) * w; sum += w; }
  return { x: out, sum };
}

// Complex amplitude at `cyc` cycles per sample (x = A·cos(2π·cyc·i + φ) → A·e^{jφ}).
function bin(h: { x: Float64Array; sum: number }, cyc: number) {
  const dc = Math.cos(2 * Math.PI * cyc), ds = Math.sin(2 * Math.PI * cyc);
  let c = 1, s = 0, re = 0, im = 0;
  for (let i = 0; i < h.x.length; i++) {
    re += h.x[i] * c; im -= h.x[i] * s;
    const nc = c * dc - s * ds; s = s * dc + c * ds; c = nc;
  }
  return { re: (2 * re) / h.sum, im: (2 * im) / h.sum };
}

// Bode point from one record pair: CH1's frequency found near the request (the generator plays a
// quantised one), then gain (dB) and phase (degrees, −180…180) of `out` relative to `inp` there.
// Hann over the whole record: the true frequency is never a whole number of periods.
export function bodeTone(inp: Frame, out: Frame, fReq: number) {
  const x = hannWeighted(inp.volts), y = hannWeighted(out.volts), n = x.x.length;
  const mag = (cyc: number) => { const b = bin(x, cyc); return Math.hypot(b.re, b.im); };
  // Golden-section search for the peak of the main lobe, ±1 bin (1/n cycles per sample) around the request.
  const c0 = fReq * inp.xinc, g = (Math.sqrt(5) - 1) / 2;
  let a = Math.max(c0 / 2, c0 - 1 / n), b = c0 + 1 / n;
  let p = b - g * (b - a), q = a + g * (b - a), mp = mag(p), mq = mag(q);
  while (b - a > c0 * 1e-7) {
    if (mp < mq) { a = p; p = q; mp = mq; q = a + g * (b - a); mq = mag(q); }
    else { b = q; q = p; mq = mp; p = b - g * (b - a); mp = mag(p); }
  }
  const cyc = (a + b) / 2, X = bin(x, cyc), Y = bin(y, cyc);
  const ph = ((((Math.atan2(Y.im, Y.re) - Math.atan2(X.im, X.re)) * 180) / Math.PI + 540) % 360) - 180;
  return { f: cyc / inp.xinc, db: 20 * Math.log10(Math.hypot(Y.re, Y.im) / Math.hypot(X.re, X.im)), ph };
}

// Phase continuous across points: each moved by whole turns to within 180° of the one before.
export function unwrapPhase(ph: number[]): number[] {
  const out: number[] = [];
  for (const p of ph) out.push(out.length ? p - 360 * Math.round((p - out[out.length - 1]) / 360) : p);
  return out;
}

// --- Bode analysis: the meter's own (OpenOSC acquisition/bode_analysis.cpp, 0.21.14) with one deliberate
// difference: the meter puts every −3 dB level under the peak, which is wrong for a low-pass or high-pass
// whose peak rises above its passband (Q > 0.707: f2 22 % low at Q = 2) and biased low by noise (the
// highest of many noisy points). Here a flat end of the sweep is the passband, as in the textbook.
// Points are all valid here (io/bode.ts drops the rest).
export type BodePt = { f: number; db: number; ph: number };

// Impedance of the part after a known series R (Bode Impedance): CH1 before R, CH2 at the part, so H = V2/V1 and
// Z = r·H/(1 − H). Series model: rs (ESR) + j·x; c for x < 0, l for x > 0 (else NaN); q = |x|/rs. `ok`: the range a
// ratio measures well (|Z| ≤ 10 r: 1 − H not tiny; gain ≥ −40 dB: above the ±0.5 dB / ±1° floor).
// `floor`: what the uncorrected CH2/CH1 gain (ε) and phase (δ) errors can move rs by. dZ = (ε + jδ)·Z·(r + Z)/r, so
// for Z ≈ jx: |x|·(δ + ε·|x|/r); the gain term reads rs high and grows with |x|/r. First order: within `ok` it holds
// to ~10 % (both errors at their worst, at 10 r); past 10 r it fails (5× at 37 r). `lossOk`: an `ok`
// point with rs above the floor, so rs, q and D mean something.
export const IMP_R = { min: 1, max: 1e6, initial: 100 }; // the known resistor, Ω (app limits, not the meter's)
const IMP_ERR = { tanPh: Math.tan(Math.PI / 180), gain: 0.02 }; // uncalibrated CH2/CH1 bounds on one V/div
export type ZPt = { f: number; z: number; th: number; rs: number; x: number; c: number; l: number; q: number; ok: boolean; floor: number; lossOk: boolean };
export function impedance(p: BodePt, r: number): ZPt {
  const m = 10 ** (p.db / 20), a = (p.ph * Math.PI) / 180, hr = m * Math.cos(a), hi = m * Math.sin(a);
  const dr = 1 - hr, d2 = dr * dr + hi * hi; // H / (1 − H) = H·conj(1 − H) / |1 − H|²
  const rs = (r * (hr * dr - hi * hi)) / d2, x = (r * (hi * dr + hr * hi)) / d2, w = 2 * Math.PI * p.f, z = Math.hypot(rs, x);
  const ax = Math.abs(x), floor = ax * (IMP_ERR.tanPh + (IMP_ERR.gain * ax) / r), ok = z <= 10 * r && p.db >= -40;
  return {
    f: p.f, z, th: (Math.atan2(x, rs) * 180) / Math.PI,
    rs, x, c: x < 0 ? -1 / (w * x) : NaN, l: x > 0 ? x / w : NaN, q: ax / rs,
    ok, floor, lossOk: ok && rs > floor,
  };
}

// The resistor to try instead of r: split when |Z| spans more than the `ok` window (10 r down to −40 dB ≈ r/100);
// else the median |Z| moved into [max/10, 100·min] (every point ok, R near |Z| for the loss floor), offered when r is
// outside that range or over 3× from it, to 2 digits. null: r is fine, or nothing swept.
export function rHint(zs: ZPt[], r: number): { split: true } | { r: number } | null {
  if (!zs.length) return null;
  const s = zs.map((p) => p.z).sort((a, b) => a - b), lo = s[0], hi = s[s.length - 1];
  if (hi > 1000 * lo) return { split: true };
  const min = hi / 10, max = 100 * lo, best = Math.min(max, Math.max(min, s[s.length >> 1]));
  return r < min || r > max || r > 3 * best || r < best / 3 ? { r: +best.toPrecision(2) } : null;
}

// The series resonance: the lowest f where Z's phase changes sign, found on the reactance x (same sign, but smooth
// through 0 where a high-Q phase jumps within one step), linear in log f between the two points; |Z| there is rs
// (x = 0), interpolated alike. Points in frequency order.
export function zResonance(zs: ZPt[]): { f: number; z: number } | null {
  for (let i = 1; i < zs.length; i++) {
    const a = zs[i - 1], b = zs[i];
    if (a.x * b.x > 0) continue;
    const t = a.x === b.x ? 0 : a.x / (a.x - b.x); // both 0: a
    return { f: a.f * (b.f / a.f) ** t, z: a.rs + t * (b.rs - a.rs) };
  }
  return null;
}
type At = { f: number; v: number } | null; // a crossing: its frequency and the value it reports
export type BodeResults = {
  centre: { f: number; db: number; notch: boolean } | null;
  ref: 'passband' | 'peak'; // what f1/f2 are 3 dB under (a notch: each side's highest gain)
  f1: number | null; f2: number | null; bw: number | null; gm: At; pm: At;
  slope: number | null; // dB/decade over the last decade swept (the whole sweep when shorter)
};

const NOTCH_DB = 6;
// A passband end: |slope| under 3 dB/decade over its first 0.3 decade (≥ 2 points at 5 points/decade,
// 0.5 dB/decade of slope noise at 0.1 dB per point and 10/decade), and within 20 dB of the peak: a deeper
// flat end is the noise floor. ponytail: a low-pass with Q > 10 (peak > 20 dB) is read as a band-pass,
// then f1/f2 are its resonance's half-power width, the number that matters there.
const FLAT_DB_DEC = 3, FLAT_SPAN_DEC = 0.3, PASSBAND_DB = 20;
export const wrap180 = (d: number) => d - 360 * Math.ceil((d - 180) / 360); // (-180, 180]
// Where `level` lies between a and b (0 at a, 1 at b); a flat pair crosses nothing.
const between = (a: number, b: number, level: number) => (a === b || (level < a && level < b) || (level > a && level > b) ? null : (level - a) / (b - a));
const logF = (p: BodePt, q: BodePt, t: number) => p.f * (q.f / p.f) ** t; // log-f interpolation

// The highest (or lowest) gain from `at` outwards on one side, `at` included.
function extreme(pts: BodePt[], at: number, dir: 1 | -1, highest: boolean): number {
  let v = pts[at].db;
  for (let i = at + dir; i >= 0 && i < pts.length; i += dir) v = highest ? Math.max(v, pts[i].db) : Math.min(v, pts[i].db);
  return v;
}

// The −3 dB bound on one side of the centre: the first crossing of `level` outwards, interpolated; none if
// the sweep ends first (nothing is extrapolated).
function bound(pts: BodePt[], centre: number, dir: 1 | -1, level: number, notch: boolean): number | null {
  for (let i = centre, j = i + dir; j >= 0 && j < pts.length; i = j, j += dir) {
    const beyond = notch ? pts[j].db >= level : pts[j].db <= level;
    const t = beyond ? between(pts[i].db, pts[j].db, level) : null;
    if (t !== null) return logF(pts[i], pts[j], t);
  }
  return null;
}

// The smaller margin wins (equal: the lower frequency).
const worst = (kept: At, f: number, v: number): At => (!kept || v < kept.v || (v === kept.v && f < kept.f) ? { f, v } : kept);

// Gain margin at each phase crossover (−180 + k·360), phase margin at each 0 dB gain crossover.
function margins(pts: BodePt[]): { gm: At; pm: At } {
  let gm: At = null, pm: At = null;
  for (let i = 0; i + 1 < pts.length; i++) {
    const p = pts[i], q = pts[i + 1], a = p.ph, b = a + wrap180(q.ph - a);
    for (let level = Math.ceil((Math.min(a, b) - 180) / 360) * 360 + 180; level <= Math.max(a, b); level += 360) {
      const t = between(a, b, level);
      if (t !== null) gm = worst(gm, logF(p, q, t), -(p.db + t * (q.db - p.db)));
    }
    const t = between(p.db, q.db, 0);
    if (t !== null) pm = worst(pm, logF(p, q, t), wrap180(180 + a + t * (b - a)));
  }
  return { gm, pm };
}

// The gain at one end of the sweep (dir 1: low end, −1: high end) when that end is a passband, else null.
function passbandEnd(pts: BodePt[], dir: 1 | -1, peak: number): number | null {
  const e = dir === 1 ? 0 : pts.length - 1, span = (j: number) => Math.abs(Math.log10(pts[j].f / pts[e].f));
  let j = e + dir;
  while (j >= 0 && j < pts.length && span(j) < FLAT_SPAN_DEC) j += dir;
  if (j < 0 || j >= pts.length) return null; // the sweep is shorter than the span: can't tell
  const flat = Math.abs(pts[j].db - pts[e].db) / span(j) < FLAT_DB_DEC;
  return flat && pts[e].db >= peak - PASSBAND_DB ? pts[e].db : null;
}

// Average slope over the last decade swept: from the gain at a tenth of the last frequency (log-f
// interpolated), or from the first point when the sweep is shorter.
function rolloff(pts: BodePt[]): number | null {
  if (pts.length < 2) return null;
  const b = pts[pts.length - 1], i = pts.findIndex((p) => p.f >= b.f / 10);
  if (i < 1) return (b.db - pts[0].db) / Math.log10(b.f / pts[0].f);
  const p = pts[i - 1], q = pts[i], t = Math.log(b.f / 10 / p.f) / Math.log(q.f / p.f);
  return b.db - (p.db + t * (q.db - p.db));
}

export function bodeResults(pts: BodePt[]): BodeResults {
  const { gm, pm } = margins(pts), slope = rolloff(pts);
  if (!pts.length) return { centre: null, ref: 'peak', f1: null, f2: null, bw: null, gm, pm, slope };
  let high = 0, low = 0;
  pts.forEach((p, i) => { if (p.db > pts[high].db) high = i; if (p.db < pts[low].db) low = i; });
  const below = extreme(pts, low, -1, true), above = extreme(pts, low, 1, true);
  const rise = Math.min(below, above) - pts[low].db;
  const drop = pts[high].db - Math.max(extreme(pts, high, -1, false), extreme(pts, high, 1, false));
  const notch = rise >= NOTCH_DB && rise > drop, c = notch ? low : high;
  const ends = [passbandEnd(pts, 1, pts[high].db), passbandEnd(pts, -1, pts[high].db)].filter((v) => v !== null);
  const level = (ends.length ? Math.max(...ends) : pts[high].db) - 3;
  const f1 = bound(pts, c, -1, notch ? below - 3 : level, notch);
  const f2 = bound(pts, c, 1, notch ? above - 3 : level, notch);
  const ref = ends.length && !notch ? 'passband' : 'peak';
  return { centre: { f: pts[c].f, db: pts[c].db, notch }, ref, f1, f2, bw: f1 !== null && f2 !== null ? f2 - f1 : null, gm, pm, slope };
}

// The device's readout set (WAV:MEAS? order, SCPI_DESKTOP.md) plus rise time and pulse widths, which only
// the browser computes. NaN = not measured. pt: the measured frame's time per point, what a width is
// precise to (a PEAK column holding an edge reads 50 % wherever in it the edge is). src: EDGE/SPEC/CNT/CNT? from the device, HOST when computed here.
// phase, delay: CH2 against CH1 (phaseDelay), only on CH2's.
export type Meas = {
  freq: number; period: number; vpp: number; amp: number; top: number; base: number; max: number; min: number;
  mean: number; rms: number; acRms: number; duty: number; edges: number; rise: number; pwid: number; nwid: number;
  pt: number; clipped: boolean; src: string; phase: number; delay: number;
};

// SPEC: estimated from the spectrum; CNT?: an approximate hardware count (0.22.0, upstream #171). CNT is exact.
export const approxFreq = (src: string) => src === 'SPEC' || src === 'CNT?';

export const MEAS_KEYS = ['freq', 'period', 'vpp', 'max', 'min', 'amp', 'top', 'base', 'mean', 'rms', 'acRms', 'duty', 'edges', 'rise', 'pwid', 'nwid', 'phase', 'delay'] as const;
export type MeasKey = (typeof MEAS_KEYS)[number];

// Statistics per `${ch}:${key}` (ch 2: MATH). `skipped`: readings left out, not measured (NaN) or read while the ADC
// clipped; frequency, period, duty and edges stand through a clip, as the device marks them.
export type MeasStat = { run: Run; skipped: number };
const CLIP_SAFE: ReadonlySet<MeasKey> = new Set(['freq', 'period', 'duty', 'edges']);

export function addMeas(stats: Map<string, MeasStat>, ch: 0 | 1 | 2, m: Meas) {
  for (const k of MEAS_KEYS) {
    const id = `${ch}:${k}`, s = stats.get(id) ?? { run: emptyRun(), skipped: 0 }, v = m[k];
    const ok = Number.isFinite(v) && (!m.clipped || CLIP_SAFE.has(k));
    stats.set(id, ok ? { run: addRun(s.run, v), skipped: s.skipped } : { run: s.run, skipped: s.skipped + 1 });
  }
}

// Rising crossings of `mid`, with hysteresis so noise on a slow edge counts once.
function risingEdges(v: Float32Array, mid: number, hyst: number): number[] {
  const rises: number[] = [];
  let armed = false;
  for (let i = 0; i < v.length; i++) {
    if (v[i] < mid - hyst) armed = true;
    else if (armed && v[i] > mid + hyst) { armed = false; rises.push(i); }
  }
  return rises;
}

// Samples from `lo` to `hi` around the edge at index a (10–90 % rise), both crossings interpolated
// (whole samples read about one sample long). NaN when the window cuts the edge.
function riseSamples(v: Float32Array, a: number, lo: number, hi: number): number {
  let i0 = a, i1 = a;
  while (i0 > 0 && v[i0] > lo) i0--;
  while (i1 < v.length - 1 && v[i1] < hi) i1++;
  if (v[i0] > lo || v[i1] < hi) return NaN;
  const at = (i: number, level: number) => i + (level - v[i]) / (v[i + 1] - v[i]);
  return at(i1 - 1, hi) - at(i0, lo);
}

// Where the trace crossed `mid` before sample i, interpolated: back to the last sample on the other side
// (bounded by the sample that set the previous level).
function crossing(v: Float32Array, i: number, mid: number, up: boolean): number {
  let j = i;
  while (up ? v[j - 1] > mid : v[j - 1] < mid) j--;
  return j - 1 + (mid - v[j - 1]) / (v[j] - v[j - 1]);
}

// Mean +Width and −Width in samples between `mid` crossings, complete pulses only: a level counts once the
// trace leaves the hysteresis band, so a pulse cut by the frame edge has no opening crossing. Index 1 = high
// (last rise, +Width), 0 = low (last fall, −Width).
function pulseWidths(v: Float32Array, mid: number, hyst: number) {
  const since = [NaN, NaN], sum = [0, 0], count = [0, 0];
  let level = -1; // not yet out of the band
  for (let i = 0; i < v.length; i++) {
    const now = v[i] > mid + hyst ? 1 : v[i] < mid - hyst ? 0 : level;
    if (now === level) continue;
    if (level >= 0) {
      const x = crossing(v, i, mid, now === 1);
      if (!Number.isNaN(since[level])) { sum[level] += x - since[level]; count[level]++; }
      since[now] = x;
    }
    level = now;
  }
  return { pos: sum[1] / count[1], neg: sum[0] / count[0] }; // 0/0 = NaN: none complete
}

// The 50 % level and 10 % hysteresis of the real envelope: a PEAK column holding a pulse narrower than itself
// reads that 50 %, so it never counts as high (the midpoints' own extent would make it the top). null under
// 12 ADC counts: a flat line's noise (±3 counts) never makes edges.
function edgeLevel(f: Frame, mn: number, mx: number) {
  const lo = f.lo ? extent(f.lo).mn : mn, hi = f.hi ? extent(f.hi).mx : mx, span = hi - lo;
  return span > Math.max(1e-6, 12 * (f.scale?.yinc ?? 0)) ? { mid: (lo + hi) / 2, hyst: span * 0.1 } : null;
}

function frameWidths(f: Frame, mn: number, mx: number) {
  const l = edgeLevel(f, mn, mx);
  return l ? pulseWidths(f.volts, l.mid, l.hyst) : { pos: NaN, neg: NaN };
}

// Rising 50 % crossings in seconds, interpolated; null for a flat trace.
function riseTimes(f: Frame): number[] | null {
  const { mn, mx } = extent(f.volts), l = edgeLevel(f, mn, mx);
  return l && risingEdges(f.volts, l.mid, l.hyst).map((i) => f.xorig + crossing(f.volts, i, l.mid, true) * f.xinc);
}

// CH2 (`b`) against CH1 (`a`): delay = mean of (nearest b rise − a rise), positive when b is later; phase =
// −delay / T · 360 (lag negative, as bodeTone), T from a's rises. Each delay is taken within half a period of
// the first, so a lag near ±180° stays one cluster instead of averaging to 0. NaN without edges; phase NaN
// with one a rise (no period), and both NaN for frames of two records. A PEAK column's midpoint places an edge
// to about one column.
export function phaseDelay(a: Frame, b: Frame) {
  if (a.seq !== b.seq) return { phase: NaN, delay: NaN };
  const ra = riseTimes(a), rb = riseTimes(b);
  if (!ra?.length || !rb?.length) return { phase: NaN, delay: NaN };
  const T = ra.length > 1 ? (ra[ra.length - 1] - ra[0]) / (ra.length - 1) : NaN;
  let d0 = NaN, sum = 0;
  for (const t of ra) {
    let d = rb.reduce((best, u) => (Math.abs(u - t) < Math.abs(best) ? u - t : best), Infinity);
    if (Number.isNaN(d0)) d0 = d;
    else if (T) d -= T * Math.round((d - d0) / T);
    sum += d;
  }
  const delay = sum / ra.length;
  return { delay, phase: wrap180((-delay / T) * 360) };
}

export function measure(f: Frame): Meas {
  const v = f.volts, n = v.length, { mn, mx } = extent(v), span = mx - mn, mid = (mn + mx) / 2;
  let s = 0, s2 = 0;
  for (const x of v) { s += x; s2 += x * x; }
  const rises = risingEdges(v, mid, span * 0.1);
  // One edge is enough for rise time (fast timebases show a single edge); period/duty need two.
  const rise = rises.length && span > 1e-6 ? riseSamples(v, rises[0], mn + 0.1 * span, mn + 0.9 * span) * f.xinc : NaN;
  let freq = NaN, duty = NaN;
  if (rises.length >= 2) {
    const a = rises[0], b = rises.at(-1)!;
    freq = (rises.length - 1) / ((b - a) * f.xinc);
    let high = 0;
    for (let i = a; i < b; i++) if (v[i] > mid) high++;
    duty = (100 * high) / (b - a);
  }
  const widths = frameWidths(f, mn, mx);
  const mean = s / n, rms = Math.sqrt(s2 / n);
  return {
    freq, period: 1 / freq, vpp: span, amp: NaN, top: NaN, base: NaN, max: mx, min: mn, mean, rms,
    acRms: Math.sqrt(Math.max(0, rms * rms - mean * mean)), duty, edges: rises.length, rise,
    pwid: widths.pos * f.xinc, nwid: widths.neg * f.xinc, pt: f.xinc, clipped: false, src: 'HOST', phase: NaN, delay: NaN,
  };
}

// --- FFT ------------------------------------------------------------------------------------

export const FFT_WINDOWS = ['RECT', 'HANN', 'HAMM', 'BLACK'] as const;
export type FftWindow = (typeof FFT_WINDOWS)[number];
const WINDOW_FN: Record<FftWindow, (x: number) => number> = { // x = 2πi/(N−1)
  RECT: () => 1,
  HANN: (x) => 0.5 - 0.5 * Math.cos(x),
  HAMM: (x) => 0.54 - 0.46 * Math.cos(x),
  BLACK: (x) => 0.42 - 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x),
};

// One-slot caches: the view transforms one channel with one window, over and over.
let winCache = { win: 'RECT' as FftWindow, w: new Float64Array(0), sum: 0 };
function windowFor(win: FftWindow, len: number) {
  if (winCache.win !== win || winCache.w.length !== len) {
    const w = new Float64Array(len);
    let sum = 0;
    for (let i = 0; i < len; i++) {
      w[i] = WINDOW_FN[win]((2 * Math.PI * i) / (len - 1));
      sum += w[i];
    }
    winCache = { win, w, sum };
  }
  return winCache;
}

let twiddles = { cos: new Float64Array(0), sin: new Float64Array(0) };
function twiddlesFor(N: number) {
  if (twiddles.cos.length !== N / 2) {
    const cos = new Float64Array(N / 2), sin = new Float64Array(N / 2);
    for (let k = 0; k < N / 2; k++) {
      cos[k] = Math.cos((-2 * Math.PI * k) / N);
      sin[k] = Math.sin((-2 * Math.PI * k) / N);
    }
    twiddles = { cos, sin };
  }
  return twiddles;
}

// Reused per size: a 64K spectrum would otherwise allocate 1 MB on every update.
let fftBuf: { re: Float64Array; im: Float64Array } | null = null;

// Peak amplitude (V) per bin of all of `v`: mean removed, windowed, zero-padded to a power of two N.
// The result holds bins k < N/2, bin k at k / (N·dt) Hz; a sine of amplitude A reads ≈ A at its bin.
export function spectrum(v: Float32Array, win: FftWindow): Float32Array {
  const L = v.length, { w, sum } = windowFor(win, L);
  let N = 1;
  while (N < L) N *= 2;
  let mean = 0;
  for (let i = 0; i < L; i++) mean += v[i];
  mean /= L;
  if (fftBuf?.re.length !== N) fftBuf = { re: new Float64Array(N), im: new Float64Array(N) };
  const { re, im } = fftBuf;
  re.fill(0, L);
  im.fill(0);
  for (let i = 0; i < L; i++) re[i] = (v[i] - mean) * w[i];
  fftInPlace(re, im);
  const amp = new Float32Array(N / 2);
  // ×2: one-sided, not DC. Math.sqrt, as Math.hypot is several times slower.
  for (let k = 0; k < amp.length; k++) amp[k] = ((k ? 2 : 1) * Math.sqrt(re[k] * re[k] + im[k] * im[k])) / sum;
  return amp;
}

// `amp` plus what its bins mean: spacing, the resolution of the analysed samples (1 / their time,
// coarser than the zero-padded spacing) and half the sample rate.
export type Spectrum = { amp: Float32Array; binHz: number; resHz: number; topHz: number };

export function spectrumOf(f: Frame, win: FftWindow): Spectrum {
  const amp = spectrum(f.volts, win), topHz = 1 / (2 * f.xinc);
  return { amp, binHz: topHz / amp.length, resHz: 1 / (f.volts.length * f.xinc), topHz };
}

// Highest bin in lo…hi (never bin 0, the window's DC leftover) as a fractional bin and level. A local
// maximum is refined by a parabola through the logs of its three bins; null when the range is empty.
export function peakIn(amp: Float32Array, lo: number, hi: number): { bin: number; amp: number } | null {
  const from = Math.max(1, Math.round(lo)), to = Math.min(amp.length - 1, Math.round(hi));
  if (from > to) return null;
  let k = from;
  for (let i = from + 1; i <= to; i++) if (amp[i] > amp[k]) k = i;
  const a = amp[k - 1], b = amp[k], c = amp[k + 1] ?? Infinity;
  if (!(a > 0 && c > 0 && b >= a && b >= c)) return { bin: k, amp: b };
  const la = Math.log(a), lb = Math.log(b), lc = Math.log(c), curve = la - 2 * lb + lc;
  const shift = curve < 0 ? (0.5 * (la - lc)) / curve : 0;
  return { bin: k + shift, amp: Math.exp(lb - 0.25 * (la - lc) * shift) };
}

// The highest point within `reachHz` of `hz` (a marker's reading); null above half the sample rate.
export function peakNear(s: Spectrum, hz: number, reachHz: number): { hz: number; amp: number } | null {
  if (!(hz <= s.topHz)) return null;
  const found = peakIn(s.amp, (hz - reachHz) / s.binHz, (hz + reachHz) / s.binHz);
  return found && { hz: found.bin * s.binHz, amp: found.amp };
}

// Auto shows 1000 resolution steps (100 kHz at 1 ms/div), never past half the sample rate.
export type FftSpan = 'AUTO' | 'FULL';
export const fftSpanHz = (s: Spectrum, span: FftSpan) => (span === 'FULL' ? s.topHz : Math.min(s.topHz, 1000 * s.resHz));

// The strongest component and how far to trust it. Thresholds come from simulation: under 5 periods
// the level is rough, under 2 or within 2 resolutions of half the sample rate both values are.
type Peak = {
  hz: number; amp: number; withheld: 'none' | 'low' | 'limit' | null;
  fewPeriods: boolean; approxHz: boolean; approxLevel: boolean;
};

export function findPeak(s: Spectrum, vdiv: number, win: FftWindow): Peak {
  const found = peakIn(s.amp, 1, s.amp.length - 1) ?? { bin: 0, amp: 0 };
  const hz = found.bin * s.binHz, periods = hz / s.resHz;
  let withheld: Peak['withheld'] = null;
  if (found.amp < vdiv / 50) withheld = 'none';
  else if (periods < 2) withheld = 'low';
  else if (hz > s.topHz - 2 * s.resHz) withheld = 'limit';
  const rect = win === 'RECT', fewPeriods = periods < 5;
  return { hz, amp: found.amp, withheld, fewPeriods, approxHz: rect, approxLevel: rect || fewPeriods };
}

// --- THD: least-squares fit of DC + H1…H10 at the fundamental, not FFT bins (works from 2 periods, where
// Hann lobes of neighbouring harmonics overlap). Floor and minimum measured on a ZT703S, 0.23.20: the ADC's
// own harmonics read 0.17–0.44 % from 230 down to 76 codes peak-to-peak.
export const THD_MAX_H = 10, THD_FLOOR_PCT = 0.5, THD_MIN_PP_CODES = 75;
// Left over after the fit, of the fundamental's RMS: a square counted to H7 leaves ~25 %, two equal tones 100 %.
const THD_MAX_RESIDUAL = 0.5;
export type Thd = {
  hz: number; rms: number; // the fundamental
  top: number; // highest harmonic counted: under 0.9 × half the sample rate
  rel: number[]; // [h] = amplitude of Hh / H1 for 2 ≤ h ≤ top, NaN to THD_MAX_H
  pct: number; // RMS of rel[2..top], %
  why: 'periods' | 'limit' | 'clipped' | 'small' | 'aperiodic' | null; // why `pct` can't be trusted
};

// cos/sin of harmonics 1…(m − 1)/2 at angle (c0, s0) into row[1…m − 1]; row[0] stays 1 (DC).
function harmonicRow(row: Float64Array, c0: number, s0: number) {
  let c = c0, s = s0;
  for (let k = 1; k < row.length; k += 2) { row[k] = c; row[k + 1] = s; const nc = c * c0 - s * s0; s = s * c0 + c * s0; c = nc; }
}

// Normal equations of the fit (upper triangle of A) and the samples' sum of squares.
function normalEquations(v: Float32Array, cyc: number, m: number) {
  const A = Array.from({ length: m }, () => new Float64Array(m)), b = new Float64Array(m), row = new Float64Array(m);
  const c1 = Math.cos(2 * Math.PI * cyc), s1 = Math.sin(2 * Math.PI * cyc);
  let c0 = 1, s0 = 0, tot = 0;
  row[0] = 1;
  for (let i = 0; i < v.length; i++) {
    harmonicRow(row, c0, s0);
    const x = v[i];
    for (let r = 0; r < m; r++) { const rr = row[r], Ar = A[r]; b[r] += rr * x; for (let k = r; k < m; k++) Ar[k] += rr * row[k]; }
    tot += x * x;
    const n0 = c0 * c1 - s0 * s1; s0 = s0 * c1 + c0 * s1; c0 = n0;
    if ((i & 1023) === 1023) { const r = Math.hypot(c0, s0); c0 /= r; s0 /= r; } // keep the rotation on the unit circle
  }
  return { A, b, tot };
}

// Gaussian elimination of a symmetric system given as its upper triangle.
function solveSymmetric(A: Float64Array[], b: Float64Array) {
  const m = b.length, x = Array.from(b);
  for (let r = 0; r < m; r++) for (let k = 0; k < r; k++) A[r][k] = A[k][r];
  for (let i = 0; i < m; i++) for (let r = i + 1; r < m; r++) {
    const f = A[r][i] / A[i][i];
    for (let k = i; k < m; k++) A[r][k] -= f * A[i][k];
    x[r] -= f * x[i];
  }
  for (let i = m - 1; i >= 0; i--) { for (let k = i + 1; k < m; k++) x[i] -= A[i][k] * x[k]; x[i] /= A[i][i]; }
  return x;
}

// DC + harmonics 1…h at `cyc` cycles per sample: amplitudes ([0] = DC) and the residual sum of squares.
function harmonicFit(v: Float32Array, cyc: number, h: number) {
  const { A, b, tot } = normalEquations(v, cyc, 2 * h + 1), x = solveSymmetric(A, b);
  const rss = x.reduce((r, xi, i) => r - xi * b[i], tot);
  return { amp: [x[0], ...Array.from({ length: h }, (_, k) => Math.hypot(x[2 * k + 1], x[2 * k + 2]))], rss: Math.max(rss, 0) };
}

// Means of k-sample blocks: the fit on 65 536 samples took ~120 ms, on 8 192 ~20 ms. Unlike every k-th sample
// it folds no noise onto a harmonic; its known gain at each harmonic (blockGain) is divided out.
const THD_FIT_PTS = 8192;
function blockMeans(v: Float32Array, k: number) {
  if (k === 1) return v;
  const out = new Float32Array(Math.floor(v.length / k));
  for (let j = 0; j < out.length; j++) { let s = 0; for (let i = j * k; i < (j + 1) * k; i++) s += v[i]; out[j] = s / k; }
  return out;
}
// |mean of k samples of a tone at `cyc` cycles per sample| / its amplitude.
const blockGain = (cyc: number, k: number) => (k === 1 ? 1 : Math.abs(Math.sin(Math.PI * cyc * k) / (k * Math.sin(Math.PI * cyc))));

// The fundamental's exact cycles per sample: golden section within ±1 resolution of the spectrum's guess, to a
// phase error at the top harmonic under 1/100 turn over the record.
function fundamentalCycles(v: Float32Array, guess: number, top: number) {
  const n = v.length, g = (Math.sqrt(5) - 1) / 2, err = (cyc: number) => harmonicFit(v, cyc, 1).rss;
  let a = guess - 1 / n, b = guess + 1 / n, p = b - g * (b - a), q = a + g * (b - a), ep = err(p), eq = err(q);
  while (b - a > 0.01 / (n * top)) {
    if (ep > eq) { a = p; p = q; ep = eq; q = a + g * (b - a); eq = err(q); }
    else { b = q; q = p; eq = ep; p = b - g * (b - a); ep = err(p); }
  }
  return (a + b) / 2;
}

// Why the fit can't be trusted; `residual` and `h1rms` both of the fitted (block-mean) samples.
function thdWhy(f: Frame, periods: number, top: number, ppCodes: number, residual: number, h1rms: number): Thd['why'] {
  if (periods < 2) return 'periods';
  if (top < 2) return 'limit';
  if (f.clipped) return 'clipped';
  if (ppCodes < THD_MIN_PP_CODES) return 'small';
  return residual > THD_MAX_RESIDUAL * h1rms ? 'aperiodic' : null;
}

// Harmonics of the frame's periodic signal whose fundamental the spectrum found near `hz`.
export function harmonics(f: Frame, hz: number): Thd {
  const top = Math.min(THD_MAX_H, Math.floor(0.45 / (hz * f.xinc))), fitTop = Math.max(top, 1);
  // Blocks no longer than keeps the top harmonic under 0.45 cycles per block.
  const k = Math.max(1, Math.min(Math.ceil(f.volts.length / THD_FIT_PTS), Math.floor(0.45 / (fitTop * hz * f.xinc))));
  const v = blockMeans(f.volts, k), n = v.length, cyc = fundamentalCycles(v, hz * f.xinc * k, fitTop);
  const fit = harmonicFit(v, cyc, fitTop);
  const amp = fit.amp.map((x, h) => (h ? x / blockGain((h * cyc) / k, k) : x));
  const rel = Array.from({ length: THD_MAX_H + 1 }, (_, h) => (h >= 2 && h <= top ? amp[h] / amp[1] : NaN));
  const pct = 100 * Math.sqrt(rel.reduce((s, r) => (Number.isNaN(r) ? s : s + r * r), 0));
  const ppCodes = f.scale ? (2 * amp[1]) / f.scale.yinc : Infinity;
  const why = thdWhy(f, cyc * n, top, ppCodes, Math.sqrt(fit.rss / n), fit.amp[1] / Math.SQRT2);
  return { hz: cyc / (f.xinc * k), rms: amp[1] / Math.SQRT2, top, rel, pct, why };
}

// Why the spectrum may mislead, as ids in the order the panel lists them (the view holds the text).
// samples: analysed; screen: samples across the screen; swing and vdiv in volts. wireless: the read was cut
// to the link's limit (io/scope.ts WIRELESS_FFT_MAX), not the FFT_MAX a longer record setting would lift.
export const MIN_FFT_SAMPLES = 64;
type FftState = {
  samples: number; screen: number; clipped: boolean; swing: number; vdiv: number; peak: Peak | null; spanHz: number;
  wireless: boolean; thd: Thd | null;
};
export type FftNote = 'partial' | 'partialLink' | 'clipped' | 'small' | 'few' | 'low' | 'limit' | 'periods' | 'rect' | 'beyond' | 'thdSmall' | 'thdLimit';

export function fftNotes(s: FftState): FftNote[] {
  const p = s.peak;
  const active: Record<FftNote, boolean> = {
    partial: s.screen > s.samples && !s.wireless,
    partialLink: s.screen > s.samples && s.wireless,
    clipped: s.clipped,
    small: s.swing < s.vdiv,
    few: s.samples < MIN_FFT_SAMPLES,
    low: p?.withheld === 'low',
    limit: p?.withheld === 'limit',
    periods: p?.withheld === null && p.fewPeriods,
    rect: p?.approxHz === true,
    beyond: p != null && p.withheld !== 'none' && p.hz > s.spanHz,
    thdSmall: s.thd?.why === 'small',
    thdLimit: s.thd?.why === 'limit',
  };
  return (Object.keys(active) as FftNote[]).filter((id) => active[id]);
}

// Radix-2 decimation in time; N a power of two.
function fftInPlace(re: Float64Array, im: Float64Array) {
  const N = re.length, { cos, sin } = twiddlesFor(N);
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  // Values held in locals: about 20 % faster than re-reading the arrays.
  for (let len = 2; len <= N; len <<= 1) {
    const half = len >> 1, step = N / len;
    for (let i = 0; i < N; i += len) {
      for (let k = 0, t = 0; k < half; k++, t += step) {
        const wr = cos[t], wi = sin[t], a = i + k, b = a + half;
        const ar = re[a], ai = im[a], br = re[b], bi = im[b];
        const tr = br * wr - bi * wi, ti = br * wi + bi * wr;
        re[a] = ar + tr; im[a] = ai + ti;
        re[b] = ar - tr; im[b] = ai - ti;
      }
    }
  }
}

// --- DMM: running statistics and the value histogram, O(1) per reading (never a rescan) -----

// Welford. A new object, so store identity moves.
type Run = { n: number; mean: number; m2: number; min: number; max: number };
const emptyRun = (): Run => ({ n: 0, mean: 0, m2: 0, min: Infinity, max: -Infinity });

function addRun(s: Run, v: number): Run {
  const n = s.n + 1, d = v - s.mean, mean = s.mean + d / n;
  return { n, mean, m2: s.m2 + d * (v - mean), min: Math.min(s.min, v), max: Math.max(s.max, v) };
}

export const stdDev = (s: Run) => (s.n ? Math.sqrt(s.m2 / s.n) : 0); // population σ

// `lsd` is the coarsest resolution seen (auto-range can change it); counts are keyed by the
// LSD-snapped value, so the map is bounded by distinct displayed values, not by session length.
export type DmmStats = Run & { lsd: number; counts: Map<number, number> };
export const emptyStats = (): DmmStats => ({ ...emptyRun(), lsd: 0, counts: new Map() });

// Shares the same counts Map.
export function addStat(s: DmmStats, v: number, lsd: number): DmmStats {
  const k = Math.round(v / lsd) * lsd;
  s.counts.set(k, (s.counts.get(k) ?? 0) + 1);
  return { ...addRun(s, v), lsd: Math.max(s.lsd, lsd), counts: s.counts };
}

type Bin = { value: number; count: number; kind: 'under' | 'in' | 'over' };

// One bin per displayable value, centred on the most-counted one (or `center` when empty).
// Shows ±10 bins at least, grows to include data within ±100 bins; anything further collects
// into edge bins one step outside (`under` = ≤ its value, `over` = ≥) so a lone outlier doesn't
// flatten the distribution. Values stay unique and ascending, as an ordinal axis needs.
export function histogram(counts: Map<number, number>, width: number, center = 0): Bin[] {
  let best = -1;
  for (const [v, n] of counts) if (n > best) { best = n; center = v; }
  const cb = Math.round(center / width);
  let lo = cb - 10, hi = cb + 10;
  for (const [v] of counts) {
    const b = Math.round(v / width);
    if (Math.abs(b - cb) <= 100) { lo = Math.min(lo, b); hi = Math.max(hi, b); }
  }
  const inRange = new Array<number>(hi - lo + 1).fill(0);
  let under = 0, over = 0;
  for (const [v, n] of counts) {
    const b = Math.round(v / width);
    if (b < lo) under += n; else if (b > hi) over += n; else inRange[b - lo] += n;
  }
  const bins: Bin[] = inRange.map((count, i) => ({ value: (lo + i) * width, count, kind: 'in' }));
  if (under) bins.unshift({ value: (lo - 1) * width, count: under, kind: 'under' });
  if (over) bins.push({ value: (hi + 1) * width, count: over, kind: 'over' });
  return bins;
}

// Axis range: the data extent widened about its middle to at least `span`, so a flat 0.1 dB Bode spread or a
// steady DMM reading's ±1-count dither doesn't fill the plot. No data → centred on 0.
export function spanAtLeast(min: number, max: number, span: number): [number, number] {
  if (!(Number.isFinite(min) && Number.isFinite(max))) return [-span / 2, span / 2];
  const pad = Math.max(0, span - (max - min)) / 2;
  return [min - pad, max + pad];
}

// Min/max of what a stepped trend draws inside [x0, x1]: the readings taken there and the one still held
// at x0.
export function windowExtent(t: number[], v: (number | null)[], x0: number, x1: number): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < t.length && t[i] <= x1; i++) {
    const x = v[i];
    if (x == null || t[i + 1] < x0) continue; // a gap, or replaced before the window starts
    lo = Math.min(lo, x);
    hi = Math.max(hi, x);
  }
  return [lo, hi];
}

// The point a stepped line draws at x: the last one at or before it (`near` is the closest one), null
// where there is no line.
export function heldIdx(t: ArrayLike<number>, near: number, x: number): number | null {
  if (x > t[t.length - 1]) return null;
  let i = near;
  while (i >= 0 && t[i] > x) i--;
  while (t[i + 1] <= x) i++;
  return i < 0 ? null : i;
}

// X-Y (the meter's ui/scope/xy.cpp): CH1 on x over 10 divisions, CH2 on y over 8, each 0 V offsetDiv from the
// centre. Position along `px` pixels = at + volts · perV (y counts up from the bottom).
export const xyAxis = (vdiv: number, offsetDiv: number, px: number, divs: number) =>
  ({ at: px / 2 + (offsetDiv * px) / divs, perV: px / divs / vdiv });

// The X-Y value at the pointer: the sample nearest (px, py) in canvas pixels (within maxPx, else null) picks the place
// on the curve, and it and its time neighbours (±k samples) are averaged. One sample flickers by ±1 ADC step (±2
// for a difference such as CH1 − CH2, owner bench 2026-12-13): neighbours in time share the place with independent
// noise, so the mean doesn't lean toward the side of the band the pointer is on (a pixel radius would). y counts
// down from the top. ponytail: a fixed ±k, ~1/128 of a sweep at 8192 points; fewer points (wireless) see more of it.
const MEAN_K = 8;
export function meanNear(vx: ArrayLike<number>, vy: ArrayLike<number>, ax: { at: number; perV: number }, ay: { at: number; perV: number }, H: number, px: number, py: number, maxPx: number, k = MEAN_K) {
  let best = -1, d2 = maxPx * maxPx;
  for (let i = 0; i < vx.length; i++) {
    const dx = ax.at + vx[i] * ax.perV - px, dy = H - (ay.at + vy[i] * ay.perV) - py, d = dx * dx + dy * dy;
    if (d <= d2) { d2 = d; best = i; }
  }
  if (best < 0) return null;
  const lo = Math.max(0, best - k), hi = Math.min(vx.length - 1, best + k), n = hi - lo + 1;
  let sx = 0, sy = 0;
  for (let i = lo; i <= hi; i++) { sx += vx[i]; sy += vy[i]; }
  return { x: sx / n, y: sy / n, n };
}
// V ÷ A at an X-Y point; NaN while |A| is under `floor` (one ADC step of current: a ratio there is noise).
export const xyRatio = (volts: number, amps: number, floor: number) => (Math.abs(amps) < floor ? NaN : volts / amps);
// ADC counts a division (WAV:PRE? yinc 37.5 mV at 1 V/div, ZT703S), for the current floor of MATH ÷ R.
export const ADC_PER_DIV = 26.7;

// CH1 and CH2 of one acquisition, sample for sample. Frames of two records never pair, nor PEAK frames (a
// bucket's midpoint is no sample: the frame read before X-Y was switched on).
export function xyPair(frames: Frame[]): [Frame, Frame] | null {
  const x = frames.find((f) => f.ch === 0), y = frames.find((f) => f.ch === 1);
  return x && y && !x.lo && !y.lo && x.seq === y.seq && x.volts.length === y.volts.length ? [x, y] : null;
}

// An X-Y axis: the values it plots, its scale a division and its offset (divisions). MATH comes from the same
// pair as the channels, so a pass that doesn't pair keeps every axis on one acquisition. null: MATH not available.
export type XySrc = 'CH1' | 'CH2' | 'MATH';
type XyAxisData = { v: Float32Array; scale: number; offsetDiv: number };
export function xySource(pair: [Frame, Frame], src: XySrc, ch: readonly { scale: number; offsetDiv: number }[],
  math: { op: MathOp; scale: number; offsetDiv: number; r: number } | null): XyAxisData | null {
  if (src !== 'MATH') { const i = src === 'CH1' ? 0 : 1; return { v: pair[i].volts, ...ch[i] }; }
  return math && { v: mathFrame(pair[0], pair[1], math.op, math.r).volts, scale: math.scale, offsetDiv: math.offsetDiv };
}

// MATH (the meter's ui/scope/source.cpp combines per sample too): CH1 op CH2 on the pair's own time axis.
// Samples only (xyPair): the min of a sum is not the sum of the mins. `ch` stays CH1's: unused by draw and measure.
export type MathOp = 'ADD' | 'SUB' | 'MUL';
const COMBINE: Record<MathOp, (x: number, y: number) => number> = { ADD: (x, y) => x + y, SUB: (x, y) => x - y, MUL: (x, y) => x * y };
// r: ÷ R (Ω), so CH1−CH2 over a series resistor reads its current (A), CH1×CH2 ÷ R power (W).
export function mathFrame(a: Frame, b: Frame, op: MathOp, r = 1): Frame {
  const f = COMBINE[op], volts = new Float32Array(a.volts.length);
  for (let i = 0; i < volts.length; i++) volts[i] = f(a.volts[i], b.volts[i]) / r;
  return { ch: a.ch, seq: a.seq, xinc: a.xinc, xorig: a.xorig, win: a.win, volts };
}

// MATH scale a division: 1-2-5 over 1 µ…1 k (µ for ÷ R: 1 V ÷ 1 MΩ = 1 µA). Never sent, so not the firmware's VDIV_MV list.
export const MATH_SCALES = [...[-6, -5, -4, -3, -2, -1, 0, 1, 2].flatMap((e) => [1, 2, 5].map((m) => +(m * 10 ** e).toPrecision(1))), 1000];
export const mathUnit = (op: MathOp | 'OFF', perR: boolean) => (op === 'MUL' ? (perR ? 'W' : 'V²') : perR ? 'A' : 'V');
export const mathScaleNear = (x: number) =>
  MATH_SCALES.reduce((best, s) => (Math.abs(Math.log(s / x)) < Math.abs(Math.log(best / x)) ? s : best));

export type Refs = readonly [Frame | null, Frame | null]; // R1 (CH1's scale), R2 (CH2's)
const REF_COLS = ['CH1_V', 'CH2_V'];

// The app's own scope CSV (io/scope.ts scopeCsv: time_s, then CH1_V and/or CH2_V) back into reference frames.
// Every sample kept (512K a channel: 2 MB): at fast timebases the record is ~1000 screens, so buckets spread over all
// of it left a 10 MHz square only noise at the timebase it was taken (owner bench 0.39.0). Drawing reads only the
// points on screen.
export function refsFromCsv(text: string): { refs: Refs } | { error: string } {
  const lines = text.split(/\r?\n/);
  while (lines.length && !lines.at(-1)) lines.pop();
  const head = lines[0]?.split(',') ?? [], chs = refColumns(head), n = lines.length - 1;
  if (!chs) return { error: t('not a scope CSV exported by this app (time_s, CH1_V, CH2_V)') };
  if (n < 2) return { error: t('the file has fewer than two rows') };
  const times = new Float64Array(n), cols = chs.map(() => new Float32Array(n));
  for (let r = 0; r < n; r++) {
    const bad = readRow(lines[r + 1], r, head.length, times, cols);
    if (bad) return { error: t('row {row}: {problem}', { row: r + 2, problem: bad }) };
  }
  const xinc = (times[n - 1] - times[0]) / (n - 1); // the 7-digit times make one row-to-row difference inexact
  const refs: [Frame | null, Frame | null] = [null, null];
  chs.forEach((ch, i) => { refs[ch] = { ch, seq: 0, xorig: times[0], xinc, volts: cols[i] }; });
  return { refs };
}

// The channel of each column after time_s, or null for any other header.
function refColumns(head: string[]) {
  const chs = head.slice(1).map((h) => REF_COLS.indexOf(h) as 0 | 1 | -1);
  const ok = head[0] === 'time_s' && chs.length > 0 && !chs.includes(-1) && new Set(chs).size === chs.length;
  return ok ? (chs as (0 | 1)[]) : null;
}

function readRow(line: string, r: number, width: number, times: Float64Array, cols: Float32Array[]): string | null {
  const cells = line.split(',');
  if (cells.length !== width) return t('{n} cells, not {width}', { n: cells.length, width });
  for (let c = 0; c < width; c++) {
    const v = Number(cells[c]);
    if (cells[c] === '' || !Number.isFinite(v)) return t('"{value}" is not a number', { value: cells[c] });
    if (c) cols[c - 1][r] = v;
    else times[r] = v;
  }
  return null;
}

// Drawing between samples, as the meter's ui/scope/interpolation.cpp: Sinc is an 8-tap Lanczos (a = 4, taps
// −3…+4, each phase's weights summing to 1, 65 phases), Spline a Catmull-Rom cubic (−1…+2). Where the taps run
// past the samples (the edges of the data read) Sinc narrows to Spline, Spline to Linear.
export const INTERPS = ['linear', 'sinc', 'spline'] as const;
export type Interp = (typeof INTERPS)[number];
let sincTable: Float64Array | null = null; // 65 phases × 8 taps
function sincWeights() {
  if (sincTable) return sincTable;
  sincTable = new Float64Array(65 * 8);
  for (let p = 0; p <= 64; p++) {
    let sum = 0;
    for (let k = 0; k < 8; k++) {
      const x = k - 3 - p / 64;
      sincTable[p * 8 + k] = Math.abs(x) < 1e-12 ? 1 : (Math.sin(Math.PI * x) * Math.sin((Math.PI * x) / 4)) / ((Math.PI * Math.PI * x * x) / 4);
      sum += sincTable[p * 8 + k];
    }
    for (let k = 0; k < 8; k++) sincTable[p * 8 + k] /= sum;
  }
  return sincTable;
}

// The value t (0…1) of the way from sample i to sample i + 1.
export function interpAt(v: Float32Array, i: number, t: number, mode: Interp) {
  if (mode === 'sinc' && i >= 3 && i + 4 < v.length) {
    const w = sincWeights(), p = Math.round(t * 64) * 8;
    let s = 0;
    for (let k = 0; k < 8; k++) s += w[p + k] * v[i - 3 + k];
    return s;
  }
  if (mode !== 'linear' && i >= 1 && i + 2 < v.length) {
    const t2 = t * t, t3 = t2 * t;
    return 0.5 * ((-t + 2 * t2 - t3) * v[i - 1] + (2 - 5 * t2 + 3 * t3) * v[i] + (t + 4 * t2 - 3 * t3) * v[i + 1] + (t3 - t2) * v[i + 2]);
  }
  return v[i] + (v[i + 1] - v[i]) * t;
}
