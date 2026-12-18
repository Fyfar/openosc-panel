// What each view offers on the connected device: disabled controls with their reason, hidden items and offered
// lists, all from the capability record. Pure, so check-screens can record them for every fixture device.
import { bodeEta, bodeMaxHz, dmmFormatter, genHalvesScope, TRIG_TYPES, type DmmFunc, type LinkKind, type Shape, type Workspace } from '../device';
import { fmtHz } from '../format';
import { decOptions, decProtocols, type DecField } from '../decoder';
import { t } from '../i18n';
import { MEAS_MAX, MEAS_PICKS, useDev, type MeasPick, type State } from '../store';
import { msgText, type Caps, type Feature } from '../caps';
import { derivedOff } from '../caps/derive';

// The connected device as the views see it.
export type Device = Caps;
export const deviceOf = (s: Pick<State, 'caps'>): Device => s.caps;
export const useDevice = () => useDev(deviceOf);

type Gen = State['gen'];
type Ch = { on: boolean }[];
const why = (d: Device, f: Feature) => msgText(d.why[f]);

// App header, footer, PNG name
export const boardLabel = (d: Device) => d.board;
export const firmwareLabel = (d: Device) => d.firmware;
export const workspaceOff = (d: Device, id: Workspace) => (id === 'arb' ? why(d, 'arb') ?? null : null);
export const bodeTabOff = (d: Device) => msgText(derivedOff(d).bode ?? undefined) ?? null;
export const filesOff = (d: Device) => why(d, 'files') ?? null;
export const calOff = (d: Device) => why(d, 'cal') ?? null;

// Scope: channels, lists, acquisition
export const ch2Off = (d: Device) => why(d, 'ch2');
export const scopeChannels = (d: Device): (0 | 1)[] => (d.channels === 1 ? [0] : [0, 1]);
export const measSources = (d: Device): (0 | 1 | 2)[] => (d.channels === 1 ? [0] : [0, 1, 2]); // CH2 and MATH columns
// Saved readout picks this device can show; the rest stay saved for a device that has their source.
const ownPick = (d: Device) => (p: MeasPick) => measSources(d).includes(+p[0] as 0);
export const shownMeasPicks = (d: Device, picks: MeasPick[]) => picks.filter(ownPick(d));
// The picks after ticking `p`: hidden ones are kept while the total stays within MEAS_MAX.
export function toggleMeasPick(d: Device, picks: MeasPick[], p: MeasPick): MeasPick[] {
  const shown = shownMeasPicks(d, picks), next = shown.includes(p) ? shown.filter((x) => x !== p) : [...shown, p];
  const kept = picks.filter((x) => !ownPick(d)(x)).slice(0, MEAS_MAX - next.length);
  return MEAS_PICKS.filter((x) => next.includes(x) || kept.includes(x));
}
export const probeChoices = (d: Device) => d.scope.probes;
export const vdivSteps = (d: Device) => d.scope.vdivMv;
// The time/div steps offered (s/div); in X-Y only those the meter's X-Y takes.
export const timebaseSteps = (d: Device, xy: boolean) => (xy ? d.scope.timebases.filter((tb) => tb <= d.scope.xyMaxTb) : d.scope.timebases);
export const timebaseCount = (d: Device, xy: boolean) => timebaseSteps(d, xy).length;
export const memDepths = (d: Device, ch: Ch) => d.scope.depths.map((x) => (ch[0].on && ch[1].on ? x / 2 : x));
export const genHalved = (d: Device, g: Gen) => genHalvesScope(d.gen, g);
export const samplesShown = (d: Device) => d.scope.mean;
export const overviewShown = (d: Device) => d.scope.frames;
export const interleaveOff = (d: Device) => (d.scope.interleave ? undefined : why(d, 'ch2'));
export const interleaveNote = (d: Device) => msgText(d.scope.interleaveNote)!;
// Why the qualified trigger types are off, or undefined (Edge is always on).
export const qualTrigOff = (d: Device) => why(d, 'qualTrig');
export const trigTypes = () => TRIG_TYPES;
export function xyOff(d: Device, ch: Ch) {
  const off = derivedOff(d).xy;
  if (off) return msgText(off)!;
  return ch[0].on && ch[1].on ? null : t('X-Y needs CH1 and CH2 on');
}
// A readout kind with no CH1 pick (phase/delay: CH2 against CH1) on a one-input device.
export const measKindOff = (d: Device, ch1Pick: boolean) => (d.channels === 1 && !ch1Pick ? why(d, 'ch2') : undefined);

// Decoder
export const decoderSetup = (d: Device) => d.decoder.setup;
export const decProtocolChoices = (d: Device) =>
  decProtocols(d.decoder).map((p) => ({ ...p, off: p.lines === 'both' && d.channels === 1 ? why(d, 'ch2') : undefined }));
export const decFieldOptions = (d: Device, f: DecField & { kind: 'choice' }) => decOptions(f, d.channels === 1 ? d.why.ch2?.text : undefined);
export const decoderOffText = (d: Device) => why(d, 'decoderSetup');

// Generator
export const genSpec = (d: Device) => d.gen;
export const shapeOff = (d: Device, shape: Shape) => (d.gen.maxHz[shape] ? undefined : why(d, 'shapes'));
export const levelPanel = (d: Device) => d.gen.level;
export const fixedLevelLabel = (d: Device) => msgText(d.gen.fixedLabel ?? undefined);
export const fixedLevelNote = (d: Device) => msgText(d.gen.fixedNote ?? undefined);
export const arbLimits = (d: Device) => d.gen.arb;
export const arbNote = (d: Device) => msgText(d.gen.arbNote ?? undefined) ?? null;

// Bode
export const bodeSineMax = (d: Device, amp: number) => bodeMaxHz(d.gen, amp);
export const bodeSineText = (d: Device, amp: number) => {
  const top = fmtHz(bodeSineMax(d, amp), true);
  return d.gen.sineByAmp ? t('Sine, up to {top} at {amp} V.', { top, amp: amp.toFixed(1) }) : t('Sine, up to {top}.', { top });
};
export const bodeTime = (d: Device, plan: number[], via: LinkKind) => bodeEta(plan, d, via);

// Multimeter
export const dmmFormat = (d: Device, func: DmmFunc | undefined) => dmmFormatter(d.dmm.valueText, func);
export const dmmNativeTc = (d: Device) => d.dmm.nativeTc;
export const hasLoop = (d: Device) => d.dmm.loop;
export const dmmCounts = (d: Device) => d.dmm.counts;
