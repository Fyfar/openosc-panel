// The OpenOSC adapter: its SYST:CAP? fields (0.23 level) or the SOUR:VOLT? probe name the board; the board table and
// the firmware level fill in what OpenOSC doesn't report.
import { capsModel, FW, fwHas, MODELS, NO_BODE, ONE_INPUT, SQUARE_ONLY, TIMEBASES, TRIG_TYPES, VDIV_MV, genMaxHz, probesFor, type Model } from '../device';
import { DEC_PROTOCOLS } from '../decoder';
import { N_ } from '../i18n';
import { parseCaps, words } from './fields';
import type { Caps, Feature, Link, Msg } from '.';

const msg = (text: string, values?: Msg['values']): Msg => ({ text, values });

type Board = (typeof MODELS)[Model];
type Has = (f: keyof typeof FW) => boolean;

function reasons(m: Board, has: Has): Partial<Record<Feature, Msg>> {
  const one = m.channels === 1, why: Partial<Record<Feature, Msg>> = {};
  const off = (f: Feature, on: boolean, reason: Msg) => { if (!on) why[f] = reason; };
  off('ch2', !one, msg(ONE_INPUT));
  off('bode', m.bode, msg(NO_BODE));
  off('files', has('desktop'), msg(N_('Files: needs firmware {fw}'), { fw: FW.desktop }));
  off('cal', has('cal'), msg(N_('Scope calibration: needs firmware {fw}'), { fw: FW.cal }));
  off('qualTrig', has('qualTrig'), msg(N_('Needs OpenOSC {fw} or newer'), { fw: FW.qualTrig }));
  off('xy', has('desktop'), msg(N_('X-Y needs firmware 0.21.9 or newer (both channels from one acquisition)')));
  off('math', has('desktop'), msg(N_('MATH needs firmware 0.21.9 or newer (both channels from one acquisition)')));
  off('arb', !!m.arb && has('v022'), msg(!m.arb ? SQUARE_ONLY : `The arbitrary waveform needs OpenOSC ${FW.v022} or newer`));
  off('shapes', m.maxHz.SIN > 0, msg(SQUARE_ONLY));
  off('decoderSetup', has('v022'), msg(N_('The decoder is off at the meter: turn it on there under Analyze → Decoder (setting it up here needs OpenOSC {fw}).'), { fw: FW.v022 }));
  return why;
}

const interleaveNote = (model: Model, m: Board) =>
  !m.interleave ? msg(N_('{why}: no interleave.'), { why: ONE_INPUT })
    : model === 'ZT703S' ? msg(N_('On: CH1 at 200 MSa/s with CH2 off (experimental on the ZT703S). Auto: CH1 alone at 10 or 25 ns/div.'))
    : msg(N_('On: CH1 at 200 MSa/s with CH2 off. Auto: CH1 alone at 10 or 25 ns/div.'));

const scopeOf = (model: Model, m: Board, fw: string | undefined, has: Has): Caps['scope'] => ({
  timebases: TIMEBASES,
  xyMaxTb: 100e-3,
  vdivMv: VDIV_MV,
  probes: probesFor(fw),
  depths: m.depths,
  trigTypes: has('qualTrig') ? TRIG_TYPES.map((x) => x.id) : ['EDGE'],
  interleave: m.interleave,
  interleaveNote: interleaveNote(model, m),
  frames: has('desktop'),
  preview: has('v022'),
  grouped: has('v022'),
  mean: has('mean'),
  view: has('v023'),
  swap: has('v023') && m.channels === 2,
  calibration: has('cal'),
});

function genOf(model: Model, m: Board, fw: string | undefined): Caps['gen'] {
  const fixed = !m.levels && !m.amplitude, module = model === 'ZT706S';
  return {
    maxHz: genMaxHz(model, fw),
    minHz: m.minHz,
    duty: m.duty,
    level: m.levels ? 'dac' : m.amplitude ? 'amp' : 'fixed',
    fixedLabel: fixed ? msg(N_('Logic level, about 3 V')) : null,
    fixedNote: fixed ? msg(N_("The ZT702S generator puts out a square wave at a fixed logic level of about 3 V. Its level can't be set.")) : null,
    ack: module,
    settleS: module ? 0.6 : 0,
    halvesScope: model === 'ZT703S',
    sineByAmp: m.amplitude,
    arb: m.arb,
    arbNote: module ? msg(N_('ZT706S: AWG has not run on hardware upstream yet; levels are nominal.')) : null,
  };
}

export function openoscCaps(model: Model, fw: string | undefined, capReply = ''): Caps {
  const m = MODELS[model], has: Has = (f) => fwHas(fw, f);
  return {
    board: model,
    firmware: `OpenOSC ${fw ?? '?'}`,
    askFirmware: !has('min'),
    channels: m.channels,
    scope: scopeOf(model, m, fw, has),
    gen: genOf(model, m, fw),
    dmm: { counts: m.counts, prefix: has('v022'), nativeTc: has('v022'), valueText: has('v022'), loop: has('loop'), warn: has('v023') },
    session: { oneSession: model === 'ZT702S', par: has('v022') },
    decoder: { setup: has('v022'), protocols: DEC_PROTOCOLS.filter((p) => has(p.fw)).map((p) => p.id), irRc: has('rcDec') },
    signal: has('v023'),
    buzzer: has('buzz'),
    tone: words(parseCaps(capReply), 'DATA', ['TONE'] as const).length > 0,
    why: reasons(m, has),
  };
}

// *IDN? names only the emulated instrument. On the 0.23 level SYST:CAP? names the board; a reply without a known
// MODEL (a leftover one too) falls back to the probe: SOUR:VOLT (module amplitude) exists on the ZT706S only, which
// answers a number and no error, the ZT703S NAN and -241 "Hardware missing". Both replies must agree: one left over
// from the module's previous client shifts them, and a NAN read as the error made a ZT703S a ZT706S (Bode offered
// 10 MHz). Otherwise resync and ask again; never clear, the ZT703S, whose limits are the lower ones.
async function probeBoard(link: Link): Promise<Model> {
  for (let i = 0; i < 3; i++) {
    const [volt, err] = await link.texts(['*CLS', 'SOUR:VOLT?', 'SYST:ERR?']).catch(() => ['', '']);
    const amplitude = Number.isFinite(parseFloat(volt));
    if (amplitude ? err.startsWith('0,') : err.startsWith('-241')) return amplitude ? 'ZT706S' : 'ZT703S';
    await link.identify(3).catch(() => null);
  }
  return 'ZT703S';
}

export async function learnOpenosc(link: Link, fw: string | undefined): Promise<Caps> {
  const cap = fwHas(fw, 'v023') ? await link.q('SYST:CAP?').catch(() => '') : '';
  return openoscCaps(capsModel(cap) ?? (await probeBoard(link)), fw, cap);
}
