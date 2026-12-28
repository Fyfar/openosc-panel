// The trigger in words.
import { isBand, TRIG_TYPES } from '../device';
import { fmtTime, fmtVolt } from '../format';
import { t } from '../i18n';
import type { ScopeTrig } from '../store';

// One line for the top bar, the Trigger section and the PNG: "Runt ↑ CH1 1 V–2 V", "Pulse ↑ <50 µs CH1 2 V", and
// the holdoff when it is on: it is why a trace updates slowly.
export const trigText = (tg: ScopeTrig) => trigName(tg) + (tg.hold ? ` · ${t('holdoff {time}', { time: fmtTime(tg.hold) })}` : '');
function trigName(tg: ScopeTrig): string {
  if (tg.type === 'VID') return t('Video CH{n}', { n: tg.src }); // its settings live on the meter only
  const found = TRIG_TYPES.find((x) => x.id === tg.type)?.label;
  const name = tg.type === 'SLOP' ? (tg.slope === 'POS' ? t('Rise') : t('Fall')) : tg.type === 'EDGE' ? '' : found && t(found);
  const arrow = tg.type === 'SLOP' ? '' : { POS: '↑', NEG: '↓', RFAL: '↕' }[tg.slope];
  const level = isBand(tg.type) ? `${fmtVolt(tg.lvLow)}–${fmtVolt(tg.lvHigh)}` : fmtVolt(tg.level);
  return [name, arrow, tg.type === 'EDGE' ? '' : condText(tg), `CH${tg.src}`, level].filter(Boolean).join(' ');
}

function condText(tg: ScopeTrig): string {
  // The firmware orders a window's limits itself (measured 0.21.19), so show them ordered too.
  const lo = fmtTime(Math.min(tg.tLow, tg.tUpp)), hi = fmtTime(Math.max(tg.tLow, tg.tUpp));
  return { ANY: '', LESS: `<${fmtTime(tg.tUpp)}`, GRE: `>${fmtTime(tg.tLow)}`, INS: t('in {lo}–{hi}', { lo, hi }), OUTS: t('out {lo}–{hi}', { lo, hi }) }[tg.when];
}
