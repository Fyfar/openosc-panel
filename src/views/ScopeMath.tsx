// MATH: CH1 op CH2 as a third Y-T trace (view-only, never sent). The trace comes from io (scopeData.math),
// drawn by scopeCanvas; here the toolbar control, its sidebar fold and the label text.
import { Sigma } from 'lucide-react';
import { MODELS, vdiv } from '../device';
import { MATH_SCALES, mathScaleNear, type MathOp } from '../dsp';
import { fmtVolt } from '../format';
import { mathBlocker, useDev, type State } from '../store';
import { Seg, Slider, Stepper } from '../ui';
import { Fold, useFold } from './ScopeCapture';

export const MATH_COLOR = 'var(--color-math)';
const OP_LABEL: Record<MathOp, string> = { ADD: 'CH1+CH2', SUB: 'CH1−CH2', MUL: 'CH1×CH2' };
const SAMPLES_HINT = 'While on, CH1 and CH2 are read as samples (as X-Y): no peak glitch capture.';
const OPS: { id: State['math']['op']; label: string }[] = [{ id: 'OFF', label: 'Off' }, { id: 'ADD', label: '+' }, { id: 'SUB', label: '−' }, { id: 'MUL', label: '×' }];

// V/div, or V²/div for ×: a plain number there, since a prefix on V² (mV²) reads like (mV)².
const scaleText = (m: State['math']) => (m.op === 'MUL' ? `${m.scale} V²` : fmtVolt(m.scale));
export const mathLabel = (m: State['math']) => (m.op === 'OFF' ? '' : `M ${OP_LABEL[m.op]} ${scaleText(m)}/div`);
export const mathUnit = (op: State['math']['op']) => (op === 'MUL' ? 'V²' : 'V');

const setMath = (p: Partial<State['math']>) => useDev.getState().set({ math: { ...useDev.getState().math, ...p } });

// A new operation starts on the step nearest CH1's V/div (CH1 × CH2's for ×), at the centre.
function choose(op: State['math']['op']) {
  const { scope, math } = useDev.getState();
  if (op === math.op) return;
  const [a, b] = scope.ch.map(vdiv);
  setMath({ op, offsetDiv: 0, scale: mathScaleNear(op === 'MUL' ? a * b : a) });
}

export function MathControls() {
  const op = useDev((st) => st.math.op);
  const why = useDev(mathBlocker);
  const one = MODELS[useDev((st) => st.model)].channels === 1; // ZT702S: no CH2, no MATH
  if (one) return null;
  return (
    <span className="flex items-center gap-1.5 text-xs text-muted" title={op === 'OFF' ? undefined : SAMPLES_HINT}>
      <Sigma size={13} aria-label="MATH" />
      <Seg size="xs" value={op} onChange={choose} options={OPS.map((o) => ({
        ...o,
        title: o.id === 'OFF' ? 'No MATH trace' : why ?? `${OP_LABEL[o.id]}. ${SAMPLES_HINT}`,
        disabled: o.id !== 'OFF' && o.id !== op && !!why,
      }))} />
      {op !== 'OFF' && why && <span className="text-amber">{why}</span>}
    </span>
  );
}

export function MathFold() {
  const m = useDev((st) => st.math);
  const xy = useDev((st) => st.xy);
  const fold = useFold('math');
  if (m.op === 'OFF' || xy) return null;
  return (
    <Fold title="MATH" color={MATH_COLOR} summary={`${OP_LABEL[m.op]} · ${scaleText(m)}/div · ${m.offsetDiv.toFixed(2)} div`} {...fold}>
      <div className="space-y-3">
        <Stepper label={m.op === 'MUL' ? 'V²/div' : 'Volts/div'} value={MATH_SCALES.indexOf(m.scale)} count={MATH_SCALES.length} display={scaleText(m)} color={MATH_COLOR} onChange={(k) => setMath({ scale: MATH_SCALES[k] })} />
        <Slider label="Position" value={m.offsetDiv} min={-4} max={4} step={0.05} show={`${m.offsetDiv.toFixed(2)} div`} color={MATH_COLOR} onChange={(offsetDiv) => setMath({ offsetDiv })} />
      </div>
    </Fold>
  );
}
