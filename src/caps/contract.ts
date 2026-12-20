// The device contract (COMMANDS.md): firmware other than OpenOSC says what it has in its SYST:CAP? line, and the
// panel offers that and sends nothing else. No model is known here by name.
import { DMM_FUNC_IDS, SHAPES, type DmmFunc, type Shape } from '../device';
import { N_ } from '../i18n';
import { nums, parseCaps, ranges, span, text, words } from './fields';
import type { Caps, Idn, Link, Msg } from '.';

type Fields = ReturnType<typeof parseCaps>;
const msg = (text: string): Msg => ({ text });

const COUPS = ['DC', 'AC', 'GND'] as const, SLOPES = ['POS', 'NEG', 'RFAL'] as const;
const TRIG = ['NREJ', 'FORCE', 'PULS', 'RUNT', 'SLOP'] as const;
const DATA = ['WIN', 'MEAS', 'SHOT'] as const, SCOPE = ['AUTO', 'HPOS', 'HOFF', 'FCNT'] as const;
const DMMX = ['RANG', 'HOLD', 'REL'] as const;
const or = <T,>(list: T[], rest: T[]) => (list.length ? list : rest);

function scopeOf(f: Fields): Caps['scope'] {
  const trig = words(f, 'TRIG', TRIG), data = words(f, 'DATA', DATA), extra = words(f, 'SCOPE', SCOPE);
  return {
    timebases: nums(f, 'TIMEBASE'),
    xyMaxTb: Infinity,
    rollTb: nums(f, 'ROLL')[0] ?? Infinity,
    rollAnySweep: true,
    vdivMv: nums(f, 'VDIV').map((v) => +(v * 1000).toPrecision(6)),
    probes: or(nums(f, 'PROBE'), [1]),
    coups: or(words(f, 'COUP', COUPS), ['DC']),
    slopes: or(words(f, 'SLOPE', SLOPES), ['POS', 'NEG']),
    depths: nums(f, 'DEPTH'),
    nrej: trig.includes('NREJ'), force: trig.includes('FORCE'),
    autoset: extra.includes('AUTO'), hpos: extra.includes('HPOS'), hoff: extra.includes('HOFF'), fcnt: extra.includes('FCNT'),
    held: false, window: data.includes('WIN'), devMeas: data.includes('MEAS'),
    trigTypes: ['EDGE', ...(['PULS', 'RUNT', 'SLOP'] as const).filter((x) => trig.includes(x))],
    interleave: false,
    interleaveNote: msg(N_('This device has no interleave')),
    frames: true, preview: false, grouped: false, mean: false, view: false, swap: false, calibration: false,
  };
}

function genOf(f: Fields): Caps['gen'] {
  const shapes = ranges(f, 'GENF').filter(([name]) => SHAPES.some((s) => s.id === name)) as [Shape, number, number][];
  if (!shapes.length) return null;
  const maxHz = Object.fromEntries(SHAPES.map((s) => [s.id, 0])) as Record<Shape, number>;
  for (const [id, , max] of shapes) maxHz[id] = max;
  const vpp = span(f, 'GENLEV');
  return {
    maxHz,
    minHz: Math.min(...shapes.map(([, min]) => min)),
    minHzOf: Object.fromEntries(shapes.map(([id, min]) => [id, min])),
    duty: span(f, 'DUTY'),
    level: vpp ? 'vpp' : 'fixed',
    vpp,
    offset: span(f, 'GENOFF'),
    startup: false,
    fixedLabel: vpp ? null : msg(N_('Fixed level')),
    fixedNote: vpp ? null : msg(N_("The level of this output is fixed: it can't be set.")),
    ack: false, settleS: 0, halvesScope: false, sineByAmp: null, ampMax: null, dacTopV: null, arb: null, arbNote: null,
  };
}

function dmmOf(f: Fields): Caps['dmm'] {
  const funcs = words(f, 'DMMF', DMM_FUNC_IDS.filter((x): x is Exclude<DmmFunc, 'LOOP'> => x !== 'LOOP')), extra = words(f, 'DMMX', DMMX);
  if (!funcs.length) return null;
  return {
    funcs, counts: Infinity, // unknown: no limit on a typed continuity value
    ranges: extra.includes('RANG'), hold: extra.includes('HOLD'), rel: extra.includes('REL'), setup: false,
    prefix: false, nativeTc: false, valueText: true, loop: false, warn: false,
  };
}

// A device that names no block at all isn't one this panel can show: the user is told before anything is polled.
const NOTHING = {
  title: msg(N_('This device does not say what it can do')),
  body: msg(N_('Its SYST:CAP? reply names no oscilloscope, multimeter or generator. The panel needs firmware that follows its device contract (COMMANDS.md).')),
};

function contractCaps(idn: Idn, reply: string): Caps {
  const f = parseCaps(reply), chan = nums(f, 'CHAN')[0], scope = scopeOf(f), dmm = dmmOf(f), gen = genOf(f);
  const hasScope = chan >= 1 && scope.timebases.length > 0 && scope.vdivMv.length > 0;
  return {
    board: text(f, 'MODEL') ?? idn.model,
    firmware: `${idn.maker} ${idn.fw}`,
    firmwareAsk: hasScope || dmm || gen ? null : NOTHING,
    channels: chan >= 2 ? 2 : 1,
    hasScope,
    scope,
    gen,
    dmm,
    session: { oneSession: true, par: false, instruments: text(f, 'MODE') === '1' ? 'modes' : 'both' },
    remote: text(f, 'REM') === '1' ? 'scope' : null,
    screenshot: words(f, 'DATA', DATA).includes('SHOT'),
    generic: true,
    decoder: null,
    files: false, signal: false, buzzer: false, tone: false,
    why: {},
  };
}

export const learnContract = async (link: Link, idn: Idn): Promise<Caps> => contractCaps(idn, await link.q('SYST:CAP?').catch(() => ''));
