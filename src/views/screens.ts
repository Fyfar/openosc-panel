// What each view offers on the connected device: disabled controls with their reason, hidden items and offered
// lists. Pure, so check-screens can record them for every board and firmware level. Views only call these.
import { useShallow } from 'zustand/react/shallow';
import {
  bodeEta, bodeMaxHz, dmmFormatter, FW, fwHas, genHalvesScope, genMaxHz, MODELS, NO_BODE, ONE_INPUT, oneInput, probesFor,
  SQUARE_ONLY, TIMEBASES, TRIG_TYPES, VDIV_MV, workspaceBlocker, XY_TB_MAX,
  type DmmFunc, type LinkKind, type Model, type Shape, type Workspace,
} from '../device';
import { fmtHz } from '../format';
import { decOptions, decProtocols, type DecField } from '../decoder';
import { t } from '../i18n';
import { useDev, type State } from '../store';
import { openoscCaps } from '../caps/openosc';

// ponytail: until 1.8 makes Device the record itself.
const capsOf = (d: Device) => ({ ...openoscCaps(d.model, d.fw), tone: d.tone });

// The connected device as the views see it.
export type Device = { model: Model; fw: string | undefined; tone: boolean };
export const deviceOf = (s: Pick<State, 'model' | 'idn' | 'tone'>): Device => ({ model: s.model, fw: s.idn?.fw, tone: s.tone });
export const useDevice = () => useDev(useShallow(deviceOf));

type Gen = State['gen'];
type Ch = { on: boolean }[];

// App header, footer, PNG name
export const boardLabel = (d: Device) => d.model;
export const firmwareLabel = (d: Device) => `OpenOSC ${d.fw ?? '?'}`;
export const workspaceOff = (d: Device, id: Workspace) => workspaceBlocker(id, d.model, d.fw);
export const bodeTabOff = (d: Device) => (MODELS[d.model].bode ? null : NO_BODE);
export const filesOff = (d: Device) => (fwHas(d.fw, 'desktop') ? null : t('Files: needs firmware {fw}', { fw: FW.desktop }));
export const calOff = (d: Device) => (fwHas(d.fw, 'cal') ? null : t('Scope calibration: needs firmware {fw}', { fw: FW.cal }));

// Scope: channels, lists, acquisition
export const ch2Off = (d: Device) => (oneInput(d.model) ? t(ONE_INPUT) : undefined);
export const scopeChannels = (d: Device): (0 | 1)[] => (oneInput(d.model) ? [0] : [0, 1]);
export const measSources = (d: Device): (0 | 1 | 2)[] => (oneInput(d.model) ? [0] : [0, 1, 2]); // CH2 and MATH columns
export const probeChoices = (d: Device) => probesFor(d.fw);
export const vdivSteps = (_d: Device) => VDIV_MV;
// The time/div steps offered (s/div); in X-Y only those the meter's X-Y takes.
export const timebaseSteps = (_d: Device, xy: boolean) => (xy ? TIMEBASES.filter((tb) => tb <= XY_TB_MAX) : TIMEBASES);
export const timebaseCount = (d: Device, xy: boolean) => timebaseSteps(d, xy).length;
export const memDepths = (d: Device, ch: Ch) => MODELS[d.model].depths.map((x) => (ch[0].on && ch[1].on ? x / 2 : x));
export const genHalved = (d: Device, g: Gen) => genHalvesScope(capsOf(d).gen, g);
export const samplesShown = (d: Device) => fwHas(d.fw, 'mean');
export const overviewShown = (d: Device) => fwHas(d.fw, 'desktop');
export const interleaveOff = (d: Device) => (MODELS[d.model].interleave ? undefined : t(ONE_INPUT)); // INTL=NONE
export const interleaveNote = (d: Device) =>
  !MODELS[d.model].interleave ? t('{why}: no interleave.', { why: t(ONE_INPUT) })
    : d.model === 'ZT703S' ? t('On: CH1 at 200 MSa/s with CH2 off (experimental on the ZT703S). Auto: CH1 alone at 10 or 25 ns/div.')
    : t('On: CH1 at 200 MSa/s with CH2 off. Auto: CH1 alone at 10 or 25 ns/div.');
// Why the qualified trigger types are off, or undefined (Edge is always on).
export const qualTrigOff = (d: Device) => (fwHas(d.fw, 'qualTrig') ? undefined : t('Needs OpenOSC {fw} or newer', { fw: FW.qualTrig }));
export const trigTypes = () => TRIG_TYPES;
export const xyOff = (d: Device, ch: Ch) =>
  oneInput(d.model) ? t(ONE_INPUT)
    : !fwHas(d.fw, 'desktop') ? t('X-Y needs firmware 0.21.9 or newer (both channels from one acquisition)')
    : !(ch[0].on && ch[1].on) ? t('X-Y needs CH1 and CH2 on') : null;
// A readout kind with no CH1 pick (phase/delay: CH2 against CH1) on a one-input board.
export const measKindOff = (d: Device, ch1Pick: boolean) => (oneInput(d.model) && !ch1Pick ? t(ONE_INPUT) : undefined);

// Decoder
export const decoderSetup = (d: Device) => fwHas(d.fw, 'v022');
export const decProtocolChoices = (d: Device) =>
  decProtocols(d.fw).map((p) => ({ ...p, off: p.lines === 'both' && oneInput(d.model) ? t(ONE_INPUT) : undefined }));
export const decFieldOptions = (d: Device, f: DecField & { kind: 'choice' }) => decOptions(f, d.model);
export const decoderOffText = () =>
  t('The decoder is off at the meter: turn it on there under Analyze → Decoder (setting it up here needs OpenOSC {fw}).', { fw: FW.v022 });

// Generator
export const genSpec = (d: Device) => ({ ...MODELS[d.model], maxHz: genMaxHz(d.model, d.fw) });
export const shapeOff = (d: Device, shape: Shape) => (genSpec(d).maxHz[shape] ? undefined : SQUARE_ONLY);
export const levelPanel = (d: Device): 'dac' | 'amp' | 'fixed' => (MODELS[d.model].levels ? 'dac' : MODELS[d.model].amplitude ? 'amp' : 'fixed');
export const fixedLevelLabel = () => t('Logic level, about 3 V');
export const fixedLevelNote = () => t("The ZT702S generator puts out a square wave at a fixed logic level of about 3 V. Its level can't be set.");
export const arbLimits = (d: Device) => MODELS[d.model].arb;
export const arbNote = (d: Device) => (d.model === 'ZT706S' ? t('ZT706S: AWG has not run on hardware upstream yet; levels are nominal.') : null);

// Bode
export const bodeSineMax = (d: Device, amp: number) => bodeMaxHz(capsOf(d).gen, amp);
export const bodeSineText = (d: Device, amp: number) => {
  const top = fmtHz(bodeSineMax(d, amp), true);
  return d.model === 'ZT706S' ? t('Sine, up to {top} at {amp} V.', { top, amp: amp.toFixed(1) }) : t('Sine, up to {top}.', { top });
};
export const bodeTime = (d: Device, plan: number[], via: LinkKind) => bodeEta(plan, capsOf(d), via);

// Multimeter
export const dmmFormat = (d: Device, func: DmmFunc | undefined) => dmmFormatter(d.fw, func);
export const dmmNativeTc = (d: Device) => fwHas(d.fw, 'v022');
export const dmmLoop = (d: Device) => fwHas(d.fw, 'loop');
export const dmmCounts = (d: Device) => MODELS[d.model].counts;
