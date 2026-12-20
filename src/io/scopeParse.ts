// What the scope's replies hold: the preamble, a WAV:FRAM? block, WAV:MEAS?. No I/O here.
import type { Frame } from '../frame';
import { t } from '../i18n';
import type { Meas } from '../meas';
import { num } from './core';

const dec = new TextDecoder();

// Preamble: format,type,points,count,xinc,xorigin,xref,yinc,zero code,128. Type 1 = PEAK
// (min,max byte pairs, points = buckets), type 2 = MEAN (min, max, int16 mean). For the whole record (WAV:POIN 0) points = samples,
// xinc = sample interval and xorigin = −interval·triggerIndex when triggered, else 0 (waveform.cpp).
type Pre = { type: number; points: number; xinc: number; xorig: number; yinc: number; zero: number; yref: number };
export function parsePre(text: string): Pre {
  const [, type, points, , xinc, xorig, , yinc, zero, yref] = text.split(',').map(Number);
  if (!(points > 0 && xinc > 0)) throw new Error(`preamble "${text}"`);
  return { type, points, xinc, xorig, yinc, zero, yref };
}

export function toFrame(ch: 0 | 1, seq: number, p: Pre, b: Uint8Array): Frame {
  const volt = (x: number) => (x - p.yref - p.zero) * p.yinc;
  const head = { ch, seq, xinc: p.xinc, xorig: p.xorig, scale: { yinc: p.yinc, zero: p.zero, yref: p.yref } };
  if (p.type !== 1 && p.type !== 2) {
    // A plain loop: Float32Array.from(b, volt) takes 8 ms on a full 65 536-sample window, this 0.3 ms.
    const volts = new Float32Array(b.length);
    for (let i = 0; i < b.length; i++) volts[i] = volt(b[i]);
    return { ...head, volts };
  }
  // Type 2 (MEAN): min, max, then the bucket's mean as a signed int16 LE in ADC codes × 256 (SCPI_DESKTOP.md).
  const mean = p.type === 2, w = mean ? 4 : 2, n = Math.floor(b.length / w);
  const lo = new Float32Array(n), hi = new Float32Array(n), volts = new Float32Array(n);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 0; i < n; i++) {
    lo[i] = volt(b[w * i]);
    hi[i] = volt(b[w * i + 1]);
    volts[i] = mean ? (dv.getInt16(w * i + 2, true) / 256 - p.zero) * p.yinc : (lo[i] + hi[i]) / 2;
  }
  return { ...head, volts, lo, hi, ...(mean ? { mean } : {}) };
}

// WAV:FRAM? payload: "seq,count\n", one "CHANn,<preamble of the points sent>\n" per channel, then
// each channel's points in that order (SCPI_DESKTOP.md).
export function parseFrame(bin: Uint8Array, swapped = false): Frame[] {
  let at = 0;
  const line = () => {
    const i = bin.indexOf(0x0a, at);
    if (i < 0) throw new Error(t('WAV:FRAM? header cut short'));
    const text = dec.decode(bin.subarray(at, i));
    at = i + 1;
    return text;
  };
  const [seq, count] = line().split(',').map(Number);
  const heads: { ch: 0 | 1; pre: Pre }[] = [];
  for (let k = 0; k < count; k++) {
    const text = line(), comma = text.indexOf(',');
    const input = text.startsWith('CHAN2') ? 1 : 0;
    heads.push({ ch: swapped ? (input ? 0 : 1) : input, pre: parsePre(text.slice(comma + 1)) }); // swapped: as the screen numbers it
  }
  return heads.map(({ ch, pre }) => {
    const n = pre.points * (pre.type === 2 ? 4 : pre.type === 1 ? 2 : 1), bytes = bin.subarray(at, at + n);
    if (bytes.length < n) throw new Error(t('WAV:FRAM? data cut short'));
    at += n;
    return toFrame(ch, seq, pre, bytes);
  });
}

// WAV:MEAS? fields (SCPI_DESKTOP.md): freq, Vpp, RMS, period, mean, min, max, AC RMS, duty, rising
// edges, reserved, counter, amplitude, top, bottom, clipped 0|1, frequency source. NAN = unknown.
export function parseMeas(text: string): Meas | null {
  const f = text.split(',');
  if (f.length < 17) return null;
  const n = f.map(num);
  return {
    freq: n[0], vpp: n[1], rms: n[2], period: n[3], mean: n[4], min: n[5], max: n[6], acRms: n[7], duty: n[8],
    edges: n[9], amp: n[12], top: n[13], base: n[14], rise: NaN, pwid: NaN, nwid: NaN, pt: NaN, clipped: f[15] === '1', src: f[16].trim(),
    phase: NaN, delay: NaN,
  };
}
