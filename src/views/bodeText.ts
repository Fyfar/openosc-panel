// The Bode result tiles as text cells: the tiles on screen and the PNG's text rows read the same cells.
// `tone`: the tile's value colour class.
import { fmtHz, fmtStable } from '../format';
import type { BodeResults, ZPt } from '../bodeMath';
import { t } from '../i18n';

export type Cell = { label: string; value: string; tone?: string };

export const ohm = (v: number, digits = 4) => fmtStable(v, 'Ω', digits).text;
const hzOrDash = (f: number | null) => (f === null ? '—' : fmtHz(f, true));
const atHz = (v: string, f: number) => `${v} @ ${fmtHz(f, true)}`;

// The meter's result set, f1/f2 labelled with what they are 3 dB under, then roll-off and progress. '—': not crossed.
export function sweepCells(res: BodeResults, n: number, planned: number): Cell[] {
  const notch = res.centre?.notch, under = notch ? t('notch −3 dB') : res.ref === 'passband' ? t('−3 dB vs passband') : t('−3 dB vs peak');
  return [
    { label: notch ? t('Notch (f0)') : t('Peak (f0)'), value: res.centre ? atHz(`${res.centre.db.toFixed(2)} dB`, res.centre.f) : '—', tone: 'text-ch1' },
    { label: t('f1 ({under})', { under }), value: hzOrDash(res.f1) },
    { label: t('f2 ({under})', { under }), value: hzOrDash(res.f2) },
    { label: notch ? t('Notch width') : t('Bandwidth'), value: hzOrDash(res.bw) },
    { label: t('Gain margin'), value: res.gm ? atHz(`${res.gm.v.toFixed(1)} dB`, res.gm.f) : '—' },
    { label: t('Phase margin'), value: res.pm ? atHz(`${res.pm.v.toFixed(1)}°`, res.pm.f) : '—', tone: 'text-ch2' },
    { label: t('Roll-off (last decade)'), value: res.slope !== null ? `${res.slope.toFixed(1)} dB/dec` : '—' },
    { label: t('Points'), value: `${n} / ${planned}` },
  ];
}

export function zCells(zs: ZPt[], res: { f: number; z: number } | null, planned: number): Cell[] {
  return [
    { label: t('Series resonance'), value: res ? fmtHz(res.f, true) : '—', tone: 'text-ch1' },
    { label: t('|Z| there (≈ ESR)'), value: res ? ohm(res.z) : '—' },
    { label: t('Reliable points'), value: `${zs.filter((p) => p.ok).length} / ${zs.length}` },
    { label: t('Points'), value: `${zs.length} / ${planned}` },
  ];
}

// One PNG text part per cell.
export const cellText = (c: Cell) => `${c.label} ${c.value}`;
