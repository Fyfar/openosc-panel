// The Multimeter's Test workspace: parts judged against a reference and tolerance (src/dmmtest.ts), one row
// per part, a batch summary and CSV. Resistance, diode and capacitance only; it sends nothing to the meter.
import { clsx } from 'clsx';
import { Download, Trash2 } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { dmmFormatter, dmmLabel, dmmScale, type DmmFunc } from '../device';
import {
  clearBatch, fmtEntry, isTestFunc, judge, parseEntry, refMax, setSound, setTestRef, summarize, TEST_FUNCS, TEST_UNIT,
  type TestFunc, type TestRef, type TolMode,
} from '../dmmtest';
import { fmtStable } from '../format';
import * as io from '../io';
import { useDev } from '../store';
import { Btn, Panel, Seg } from '../ui';
import { Warnings } from './Dmm';
import { tone, unlockTone } from './tone';

const NO_REF: TestRef = { ref: '', tol: '1', mode: 'percent' };
const SHOWN_ROWS = 50;

export function DmmTest() {
  const func = useDev((s) => io.shownFunc(s).func);
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <Warnings />
      {isTestFunc(func) ? <Tester key={func} func={func} /> : <Unsupported func={func} />}
    </div>
  );
}

function Unsupported({ func }: { func: DmmFunc }) {
  return (
    <Panel title="Test">
      <p className="text-sm">
        Pass/Fail judges resistance, diode and capacitance parts. {dmmLabel(func)} isn't offered: voltage and current read 0
        both without a signal and without anything connected, so a part can't be told from open probes.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {TEST_FUNCS.map((f) => <Btn key={f} onClick={() => io.setDmmFunc(f)}>{dmmLabel(f)}</Btn>)}
      </div>
    </Panel>
  );
}

function Tester({ func }: { func: TestFunc }) {
  const e = useDev((s) => s.test.refs[func]) ?? NO_REF;
  const max = useDev((s) => refMax(func, s.ranges));
  const entry = parseEntry(e, TEST_UNIT[func], max);
  useSound();
  return (
    <>
      <Verdict func={func} entry={entry} />
      <Reference func={func} e={e} entry={entry} max={max} />
      <Batch func={func} />
    </>
  );
}

// Text, not only colour: the verdict word is always there.
type Entry = ReturnType<typeof parseEntry>;

function Verdict({ func, entry: { ref, band } }: { func: TestFunc; entry: Entry }) {
  const reading = useDev(io.liveReading);
  const phase = useDev((s) => s.test.phase);
  const rangeMax = useDev((s) => s.ranges[s.dmm.range]);
  const format = useDev((s) => dmmFormatter(s.idn?.fw, func));
  const v = reading?.v ?? null;
  const judged = phase === 'stable' ? judgedOf(v, ref, band) : null;
  const shown = v === null ? null : format(v, dmmScale(func, rangeMax));
  return (
    <Panel title={dmmLabel(func)}>
      <div className="flex flex-col items-center gap-2 py-4">
        <span role="status" className={clsx('font-mono text-5xl font-bold', VERDICT_COLOR[judged?.verdict ?? 'none'])}>
          {judged?.verdict ?? waitWord(phase, band)}
        </span>
        <span className="font-mono text-2xl tabular-nums">{shown ? `${shown.text} ${shown.unit}` : '—'}</span>
        {judged && <span className="font-mono text-sm text-muted">deviation {fmtSigned(judged.dev, TEST_UNIT[func])}</span>}
        {band === null && <span className="text-sm text-muted">Enter a reference and tolerance below.</span>}
      </div>
    </Panel>
  );
}

const judgedOf = (v: number | null, ref: number | null, band: number | null) =>
  v !== null && ref !== null && band !== null ? { verdict: judge(v, ref, band), dev: v - ref } : null;
const VERDICT_COLOR = { PASS: 'text-success', FAIL: 'text-danger', none: 'text-muted' };
const waitWord = (phase: string, band: number | null) => (phase === 'none' ? 'PLACE PART' : band === null ? 'NO REFERENCE' : 'MEASURING');

const fmtSigned = (d: number, unit: string) => (d > 0 ? '+' : '') + fmtStable(d, unit, 4).text;

function Reference({ func, e, entry: { ref, tol, refOk, tolOk }, max }: { func: TestFunc; e: TestRef; entry: Entry; max: number }) {
  const unit = TEST_UNIT[func];
  const put = (p: Partial<TestRef>) => setTestRef(func, { ...e, ...p });
  const sound = useDev((s) => s.test.sound);
  const tolMax = e.mode === 'percent' ? '100 %' : refOk && ref !== null ? fmtEntry(ref, unit) : null;
  return (
    <Panel title="Reference" right={<label className="flex items-center gap-1.5 text-xs"><input type="checkbox" checked={sound} onChange={(ev) => { if (ev.target.checked) unlockTone(); setSound(ev.target.checked); }} /> Sound</label>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <EntryField label={`Reference (${unit})`} text={e.ref} onCommit={(r) => put({ ref: r })}
          note={fieldNote(e.ref, ref, refOk, ref !== null ? fmtEntry(ref, unit) : '', Number.isFinite(max) ? `up to ${fmtEntry(max, unit)}` : null) ?? { bad: false, text: 'e.g. 4k7, 100n, 0.65' }} />
        <div>
          <EntryField label="Tolerance" text={e.tol} onCommit={(t) => put({ tol: t })}
            note={fieldNote(e.tol, tol, tolOk, tol === null ? '' : e.mode === 'percent' ? `± ${tol} %` : `± ${fmtEntry(tol, unit)}`, tolMax && `under ${tolMax}`) ?? { bad: false, text: '' }} />
          <div role="group" aria-label="Tolerance in" className="mt-1.5">
            <Seg<TolMode> size="xs" value={e.mode} onChange={(mode) => put({ mode })}
              options={[{ id: 'percent', label: '%' }, { id: 'absolute', label: unit }]} />
          </div>
        </div>
      </div>
    </Panel>
  );
}

// Under a field: nothing typed → null (the caller's hint), unreadable, outside its limits (above 0, `upper`), or the echo.
function fieldNote(text: string, value: number | null, ok: boolean, echo: string, upper: string | null) {
  if (!text.trim()) return null;
  if (value === null) return { bad: true, text: 'not a value' };
  return ok ? { bad: false, text: echo } : { bad: true, text: `allowed: above 0${upper ? `, ${upper}` : ''}` };
}

// Committed on blur, Enter, or after a pause in typing, so the field isn't marked invalid mid-word.
function EntryField({ label, text, note: { bad, text: note }, onCommit }: { label: string; text: string; note: { bad: boolean; text: string }; onCommit: (t: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const commit = (t: string) => { clearTimeout(timer.current); setDraft(null); if (t !== text) onCommit(t); };
  const noteId = useId();
  return (
    <div>
      <label className="block text-xs text-muted">
        {label}
        <input
          value={draft ?? text}
          aria-invalid={bad}
          aria-describedby={noteId}
          onChange={(ev) => { const t = ev.target.value; setDraft(t); clearTimeout(timer.current); timer.current = setTimeout(() => commit(t), 800); }}
          onBlur={(ev) => commit(ev.target.value)}
          onKeyDown={(ev) => ev.key === 'Enter' && ev.currentTarget.blur()}
          className={clsx('mt-1 block w-full rounded-md border bg-canvas px-2 py-1 font-mono text-sm text-fg', bad ? 'border-danger' : 'border-border')}
        />
      </label>
      <span id={noteId} className={clsx('mt-1 block font-mono text-xs', bad ? 'text-danger' : 'text-muted')}>{note}</span>
    </div>
  );
}

// A tone per captured row, PASS or FAIL, while Sound is on (`captured` only grows, the cap doesn't stop it).
function useSound() {
  const captured = useDev((s) => s.test.captured);
  const seen = useRef(captured);
  useEffect(() => {
    if (captured === seen.current) return;
    seen.current = captured;
    const { sound, rows } = useDev.getState().test;
    if (sound && rows.length) tone(rows[rows.length - 1].verdict);
  }, [captured]);
}

function Batch({ func }: { func: TestFunc }) {
  const rows = useDev((s) => s.test.rows);
  const dropped = useDev((s) => s.test.dropped);
  const sum = useMemo(() => summarize(rows, func), [rows, func]);
  const latest = useMemo(() => rows.slice(-SHOWN_ROWS).reverse(), [rows]);
  const unit = TEST_UNIT[func], f = (v: number) => fmtStable(v, unit, 5).text;
  return (
    <Panel
      title="Batch"
      right={<div className="flex items-center gap-2">
        {dropped > 0 && <span className="text-xs text-amber">{dropped.toLocaleString('en')} oldest rows dropped (limit 10 000)</span>}
        <Btn onClick={clearBatch} disabled={!rows.length} title="Empty the table and summary (nothing is sent to the meter)"><Trash2 size={13} /> Clear batch</Btn>
        <Btn onClick={io.exportTestCsv} disabled={!rows.length} title="Download the batch as CSV"><Download size={13} /> CSV</Btn>
      </div>}
    >
      {!sum ? <p className="text-sm text-muted">No parts yet. Each settled part adds one row; lift the probes between parts.</p> : (
        <>
          <p className="font-mono text-sm">
            <span className="text-success">{sum.passed} pass</span> · <span className="text-danger">{sum.failed} fail</span> · yield {sum.yieldPct.toFixed(1)} %
            {sum.n > 0 && <span className="text-muted"> · mean {f(sum.mean)} · σ {f(sum.sd)} · min {f(sum.min)} · max {f(sum.max)} ({sum.n} {dmmLabel(func).toLowerCase()})</span>}
          </p>
          <div className="mt-3 max-h-96 overflow-auto">
            <table className="w-full font-mono text-xs">
              <thead className="sticky top-0 bg-panel text-left text-muted">
                <tr><th className="pr-3 font-normal">Time</th><th className="pr-3 font-normal">Measured</th><th className="pr-3 font-normal">Reference</th><th className="pr-3 font-normal">Deviation</th><th className="font-normal">Verdict</th></tr>
              </thead>
              <tbody>
                {latest.map((r) => (
                  <tr key={`${r.t}-${r.v}`} className="border-t border-border/50">
                    <td className="pr-3 text-muted">{new Date(r.t).toLocaleTimeString()}</td>
                    <td className="pr-3">{fmtStable(r.v, TEST_UNIT[r.func], 5).text}</td>
                    <td className="pr-3">{fmtEntry(r.ref, TEST_UNIT[r.func])} ± {r.tol}</td>
                    <td className="pr-3">{fmtSigned(r.dev, TEST_UNIT[r.func])}</td>
                    <td className={r.verdict === 'PASS' ? 'text-success' : 'text-danger'}>{r.verdict}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Panel>
  );
}
