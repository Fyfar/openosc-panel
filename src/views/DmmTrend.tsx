// The multimeter's trend chart: Line over the recording's time (window, zoom) or Histogram of its values.
import { clsx } from 'clsx';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import uPlot from 'uplot';
import { dmmBase, dmmLabel, dmmLimits, MODELS, type dmmScale, type DmmFunc } from '../device';
import { dmmRangeText, fmtStable } from '../format';
import type { TcType } from '../thermocouple';
import { fitTrendZoom, heldIdx, histogram, stepTrendZoom, spanAtLeast, windowExtent, type Span, type ZoomStep } from '../stats';
import { dmmRec, liveTrig, shownFunc } from '../dmmlog';
import { axis, legendIn, legendValue, Plot } from '../Plot';
import { decimate, type Trace } from '../recording';
import { useDev, type State } from '../store';
import { colors } from '../theme';
import { t } from '../i18n';
import { Btn, Panel, Seg, Toggle, useNow } from '../ui';

const WINDOWS = [{ id: 10, label: '10s' }, { id: 60, label: '1m' }, { id: 600, label: '10m' }, { id: 3600, label: '1h' }, { id: 0, label: 'all' }];
const KINDS = [{ id: 'line' as const, label: 'Line' }, { id: 'hist' as const, label: 'Histogram' }];
// A reading holds until the next one: the meter never shows the values a sloped segment would claim.
const STEPPED = uPlot.paths.stepped!({ align: 1 });
const BARS = uPlot.paths.bars!({ size: [0.92, 100] });
export const CLOCK = uPlot.fmtDate('{HH}:{mm}:{ss}');
// uPlot picks the tick step from these (whole seconds: readings come ~3/s) and formats with its
// template table: [min step, format, year, month, day, hour, min, sec, mode]; day shown on change.
const TIME_INCRS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];
const TIME_FMT: uPlot.Axis.Values = [
  [60, '{HH}:{mm}', null, null, '\n{D}.{MM}', null, null, null, 1],
  [1, '{HH}:{mm}:{ss}', null, null, '\n{D}.{MM}', null, null, null, 1],
];

export type Scale = ReturnType<typeof dmmScale>;

// Armed as the panel shows it: not for conditions of another function, cleared by its first reading.
export const shownArmed = (s: State) => s.armed && liveTrig(s) === s.trig;

export function Trend({ sc }: { sc: Scale }) {
  const recRev = useDev((s) => s.recRev);
  const dstats = useDev((s) => s.dstats);
  const center = useDev((s) => s.reading?.v ?? 0);
  const [kind, setKind] = useState<'line' | 'hist'>('line');
  const win = useDev((s) => s.trendWin);
  const [manual, setManual] = useManualY();
  const legend = useRef<HTMLDivElement>(null);
  const theme = useDev((s) => s.theme);
  const { end, live, x0: w0, x1: w1 } = useTimeWindow(win);
  const { zoomable, zoom, setZoom, x0, x1 } = useZoom(kind === 'line' && !live, w0, w1);
  // `recRev` is the recording's change signal: `dmmRec` itself keeps its identity.
  const trace = useMemo(() => decimate(dmmRec, x0, x1), [recRev, x0, x1]);
  const gaps = useRef(trace.gaps);
  gaps.current = trace.gaps;
  const width = dstats.lsd || sc.lsd;
  const bins = useMemo(() => (kind === 'hist' ? histogram(dstats.counts, width, center) : []), [kind, dstats, width, center]);
  const hdp = Math.max(0, Math.round(-Math.log10(width / sc.div)));

  // Rebuilt only when the axis format or the theme changes: `sc` is a new object on every reading.
  const opts = useMemo(
    () => ({ ...trendOpts(kind, sc, manual, hdp, zoomable), legend: legendIn(legend), ...(kind === 'line' ? { hooks: { draw: [gapTicks(gaps)], setSelect: [selectZoom(setZoom)] } } : {}) }),
    [kind, sc.unit, sc.div, sc.dp, sc.lsd, manual, hdp, theme, zoomable, setZoom],
  );
  const data = useMemo<uPlot.AlignedData>(
    () => (kind === 'hist'
      ? [bins.map((b) => b.value), bins.map((b) => (b.kind === 'in' ? b.count : null)), bins.map((b) => (b.kind === 'in' ? null : b.count))]
      // The last reading holds until now: a stepped line ends at its last point, so without this tail
      // HOLD or a slow function (large CAP) scrolls the trace out of a short window.
      : trace.v.at(-1) != null && end > trace.t.at(-1)! ? [[...trace.t, end], [...trace.v, trace.v.at(-1)!]] : [trace.t, trace.v]),
    [kind, bins, trace, end],
  );

  return (
    <Panel
      // The plot's 40 rem cap plus this panel's header and controls (~8 rem): at the cap the spare space goes below Statistics.
      className="@4xl/main:flex @4xl/main:max-h-192 @4xl/main:flex-1 @4xl/main:flex-col"
      title={kind === 'line' ? t('Trend') : t('Distribution')}
      right={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {/* One trace: clicking the legend must not hide it. */}
          <div ref={legend} className="head-legend dmm-legend pointer-events-none font-mono text-xs" />
          <Seg size="xs" value={kind} options={KINDS.map((k) => ({ ...k, label: t(k.label) }))} onChange={setKind} />
          {kind === 'line' && <Seg size="xs" value={win} options={WINDOWS.map((w) => ({ ...w, label: w.id === 0 ? t(w.label) : w.label }))} onChange={(trendWin) => { setZoom(null); useDev.getState().set({ trendWin }); }} />}
        </div>
      }
    >
      <div className="relative @4xl/main:flex @4xl/main:flex-1 @4xl/main:flex-col">
        {/* contain:size: uPlot's canvas (sized from this box) must not count as content, or nothing can shrink. */}
        <Plot opts={opts} data={data} x={kind === 'line' ? [x0, x1] : undefined} className="h-64 @4xl/main:h-auto @4xl/main:min-h-64 @4xl/main:max-h-160 @4xl/main:flex-1 @4xl/main:[contain:size]" />
        <ChartNotes manual={kind === 'line' ? manual : null} trace={trace} x0={x0} x1={x1} sc={sc} />
        {zoomable && <ZoomButtons view={[x0, x1]} zoomed={zoom !== null} k={(w1 - w0) / (x1 - x0)} onZoom={setZoom} />}
      </div>
      {kind === 'line' ? (
        <YControls manual={manual} setManual={setManual} sc={sc} shown={() => windowExtent(trace.t, trace.v, x0, x1)} />
      ) : (
        <p className="mt-3 text-[11px] text-muted">{bins.some((b) => b.kind !== 'in') ? t('{n} readings recorded, one bar per display count · amber: beyond ±100 counts.', { n: dstats.n.toLocaleString('en') }) : t('{n} readings recorded, one bar per display count.', { n: dstats.n.toLocaleString('en') })}</p>
      )}
    </Panel>
  );
}

type YRange = { lo: number; hi: number };

// Auto Y, or a manual Min / Max; turning Auto off starts from the range the window shows (`shown`).
function YControls({ manual, setManual, sc, shown }: { manual: YRange | null; setManual: (r: YRange | null) => void; sc: Scale; shown: () => [number, number] }) {
  // `x` is the value typed, `lo`/`hi` the range it makes.
  const setY = (x: number, lo: number, hi: number) => {
    const why = unreadable(x, chartFunc(useDev.getState()));
    if (why) return why;
    if (lo >= hi) return t('Min must be below Max');
    setManual({ lo, hi });
    return null;
  };
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
      <div className="w-36"><Toggle label={t("Auto Y")} on={!manual} onChange={(auto) => {
        if (auto) return setManual(null);
        const [lo, hi] = yAuto(...shown(), sc.lsd);
        setManual({ lo, hi });
      }} /></div>
      {manual && <YInput label={t("Min")} v={manual.lo} sc={sc} onCommit={(lo) => setY(lo, lo, manual.hi)} />}
      {manual && <YInput label={t("Max")} v={manual.hi} sc={sc} onCommit={(hi) => setY(hi, manual.lo, hi)} />}
    </div>
  );
}

// An amber tick at the bottom of the plot for each gap (OL, blank, pause): on a wide window a short one
// is narrower than a pixel, so the line's own break can't show it.
const gapTicks = (gaps: RefObject<number[]>) => (u: uPlot) => {
  const { ctx, bbox } = u, dpr = devicePixelRatio, bottom = bbox.top + bbox.height;
  ctx.save();
  ctx.strokeStyle = colors().amber;
  ctx.lineWidth = Math.max(1, dpr);
  ctx.beginPath();
  for (const t of gaps.current) {
    const x = Math.round(u.valToPos(t, 'x', true));
    if (x < bbox.left || x > bbox.left + bbox.width) continue;
    ctx.moveTo(x, bottom);
    ctx.lineTo(x, bottom - 6 * dpr);
  }
  ctx.stroke();
  ctx.restore();
};

// The line view's x window. A bounded one starts at the first reading while it fills (the trace grows
// rightward), then rolls with the clock while a session is live: logging (also when HOLD stops new readings)
// or armed (the wait between Repeat laps shows as a growing gap). Idle, it ends at the last point and an empty
// chart stands still.
function useTimeWindow(win: number) {
  const live = useDev((s) => s.logging || s.armed);
  useDev((s) => s.recRev); // re-read dmmRec when the recording changes
  const now = useNow(live);
  const { first, last } = dmmRec;
  const end = !live && last !== undefined ? last : Math.max(now, last ?? 0), t0 = first ?? end;
  const x0 = win ? Math.max(t0, end - win) : t0, x1 = win ? x0 + win : Math.max(end, t0 + 10);
  return { end, live, x0, x1 };
}

// Zoom of the stopped Line view: a span inside the recording, or null for the time window. It ends when the
// view can't zoom (logging, armed, Clear data, Histogram) and on a window pick.
function useZoom(stopped: boolean, w0: number, w1: number) {
  const zoomable = stopped && dmmRec.length > 0;
  const [zoom, setZoom] = useState<Span | null>(null);
  useEffect(() => { if (!zoomable) setZoom(null); }, [zoomable]);
  const [x0, x1] = (zoomable && zoom) || [w0, w1];
  return { zoomable, zoom: zoomable ? zoom : null, setZoom, x0, x1 };
}

// uPlot's drag selection (mouse only) as a zoom. `setScale: false` leaves the x scale to the `x` prop; a click
// (under 2 px) selects nothing.
const selectZoom = (setZoom: (z: Span) => void) => (u: uPlot) => {
  const { left, width } = u.select;
  if (width >= 2) setZoom(fitTrendZoom([u.posToVal(left, 'x'), u.posToVal(left + width, 'x')], dmmRec.first!, dmmRec.last!));
  u.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
};

// The zoom on a stopped recording without a mouse (iPad): from the zoom, or the time window shown.
function ZoomButtons({ view, zoomed, k, onZoom }: { view: Span; zoomed: boolean; k: number; onZoom: (z: Span | null) => void }) {
  const step = (s: ZoomStep) => onZoom(stepTrendZoom(view, s, dmmRec.first!, dmmRec.last!));
  return (
    <span className="absolute top-1 left-19 z-10 flex items-center gap-1">
      <Btn onClick={() => step('left')} title={t('Earlier in time')}><ChevronLeft size={13} /></Btn>
      <Btn onClick={() => step('right')} title={t('Later in time')}><ChevronRight size={13} /></Btn>
      <Btn onClick={() => step('out')} title={t('Zoom out')}>−</Btn>
      <Btn onClick={() => step('in')} title={t('Zoom in (or drag across the plot)')}>+</Btn>
      {zoomed && <Btn onClick={() => onZoom(null)} title={t('Back to the time window')}>{t('Reset')}</Btn>}
      {zoomed && <span className="font-mono text-[11px] text-muted">zoom ×{k >= 10 ? Math.round(k) : +k.toPrecision(2)}</span>}
    </span>
  );
}

// Text over the plot: how to fill an empty chart, and which side of a manual Y range cuts readings off.
function ChartNotes({ manual, trace, x0, x1, sc }: { manual: { lo: number; hi: number } | null; trace: Trace; x0: number; x1: number; sc: Scale }) {
  if (!dmmRec.length) return <EmptyNote sc={sc} />;
  if (!manual) return null;
  const [lo, hi] = windowExtent(trace.t, trace.v, x0, x1);
  const value = (x: number) => fmtIn(x, sc);
  const label = 'pointer-events-none absolute right-2 z-10 rounded border border-amber/50 bg-panel px-2 py-0.5 font-mono text-[11px] text-amber';
  return (
    <>
      {hi > manual.hi && <span className={clsx(label, 'top-1')}>{t('▲ above range: {value}', { value: value(hi) })}</span>}
      {lo < manual.lo && <span className={clsx(label, 'bottom-14')}>{t('▼ below range: {value}', { value: value(lo) })}</span>}
    </>
  );
}

const fmtIn = (x: number, sc: Scale) => Object.values(dmmRangeText(x, sc)).join(' '); // chart text: the axis's unit

// An empty chart names the start control as it reads now, or, armed, the condition it waits for.
function EmptyNote({ sc }: { sc: Scale }) {
  const logging = useDev((s) => s.logging);
  const armed = useDev(shownArmed);
  const start = useDev((s) => liveTrig(s).start);
  if (logging) return null;
  const text = armed && start
    ? (start.above ? t('Waiting for the start condition: above {value}', { value: fmtIn(start.v, sc) }) : t('Waiting for the start condition: below {value}', { value: fmtIn(start.v, sc) }))
    : start ? t('Press "Arm" to chart readings and collect statistics') : t('Press "Start logging" to chart readings and collect statistics');
  return (
    <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center pr-3 pb-6 pl-18">
      <p className="rounded-md border border-border bg-panel px-3 py-2 text-center text-sm text-muted">{text}</p>
    </div>
  );
}

// Null when the meter can read `x` in that function, else why not (dmmLimits). The top range is known
// only for the live function; a chart of another one is checked without it.
export function unreadable(x: number, { func, tc }: { func: DmmFunc; tc: TcType | null }): string | null {
  const s = useDev.getState(), live = shownFunc(s);
  const top = live.func === func && live.tc === tc && s.ranges.length ? Math.max(...s.ranges) : null;
  const [lo, hi] = dmmLimits(func, top, MODELS[s.model].counts, tc, s.fahrenheit, s.dmm.rel);
  if (x >= lo && x <= hi) return null;
  const unit = dmmBase(func, s.fahrenheit);
  const f = (v: number) => (unit.startsWith('°') ? `${Math.round(v)} ${unit}` : fmtStable(v, unit, 4).text);
  return s.dmm.rel ? t('{func} reads {lo} … {hi} (REL)', { func: dmmLabel(func, tc), lo: f(lo), hi: f(hi) }) : t('{func} reads {lo} … {hi}', { func: dmmLabel(func, tc), lo: f(lo), hi: f(hi) });
}

const chartFunc = (s: State) => (s.recorded ? { func: s.recorded.func, tc: s.recorded.tc ?? null } : shownFunc(s));

// The manual Y range is in one unit: a chart of another function or unit drops back to auto.
function useManualY() {
  const key = useDev((s) => {
    const { func, fahrenheit } = s.recorded ?? { func: s.dmm.func, fahrenheit: s.fahrenheit };
    return `${func} ${dmmBase(func, fahrenheit)}`;
  });
  const y = useDev((s) => s.trendY);
  return [y?.key === key ? y : null, (r: { lo: number; hi: number } | null) => useDev.getState().set({ trendY: r && { key, ...r } })] as const;
}

// Never narrower than ±20 counts.
const yAuto = (mn: number, mx: number, lsd: number) => uPlot.rangeNum(...spanAtLeast(mn, mx, 40 * lsd), 0.1, true) as [number, number];

// Line: time axis, x window set by Plot's `x`; Histogram: ordinal x over the bin values.
function trendOpts(kind: 'line' | 'hist', sc: Scale, manual: { lo: number; hi: number } | null, hdp: number, zoomable: boolean): Omit<uPlot.Options, 'width' | 'height'> {
  const cursor = { y: false, drag: { x: false } }, c = colors();
  // A histogram bin; the edge ones (series 2) hold everything beyond the window: ≤ / ≥ their value.
  const bin = (u: uPlot, v: number) => {
    const i = u.data[0].indexOf(v), edge = u.data[2][i] != null ? (i === 0 ? '≤' : '≥') : '';
    return edge + (v / sc.div).toFixed(hdp);
  };
  if (kind === 'hist') return {
    cursor,
    scales: { x: { time: false, distr: 2 }, y: { range: { min: { pad: 0, soft: 0, mode: 1 }, max: { pad: 0.1, soft: 0, mode: 3 } } } },
    axes: [
      { ...axis(), values: (u, t) => t.map((v) => bin(u, v)) },
      { ...axis(), size: 56 },
    ],
    series: [
      { label: t('Value'), value: (u, v) => (v == null ? '—' : `${bin(u, v)} ${sc.unit}`) },
      { label: t('Count'), value: legendValue(String), stroke: c.accent, fill: `${c.accent}99`, paths: BARS, points: { show: false } },
      { label: t('Beyond'), value: legendValue(String), stroke: c.amber, fill: `${c.amber}b3`, paths: BARS, points: { show: false } },
    ],
  };
  return {
    // The value under the cursor is the one the stepped line shows there, with that reading's time.
    cursor: { ...cursor, drag: { x: zoomable, setScale: false }, dataIdx: (u, _series, near, x) => heldIdx(u.data[0], near, x) },
    scales: {
      x: { time: true, auto: false },
      y: { range: manual ? [manual.lo, manual.hi] : (_u, mn, mx) => yAuto(mn, mx, sc.lsd) },
    },
    axes: [
      { ...axis(), space: 70, incrs: TIME_INCRS, values: TIME_FMT },
      { ...axis(), size: 70, values: (_u, t) => t.map((v) => (v == null ? '' : (v / sc.div).toFixed(sc.dp))) },
    ],
    series: [
      { label: t('Time'), value: legendValue((t) => CLOCK(new Date(t * 1000))) },
      { label: t('Value'), value: legendValue((v) => `${(v / sc.div).toFixed(sc.dp)} ${sc.unit}`), stroke: c.accent, width: 1.5, fill: `${c.accent}14`, paths: STEPPED, points: { show: false } },
    ],
  };
}


// Typed in the display unit; an unparseable value, or one onCommit refuses (returning why), snaps back
// to the current one with a note. The field shows rounded text, so left untouched it commits nothing.
export function YInput({ label, v, sc, onCommit, disabled }: { label: string; v: number; sc: Scale; onCommit: (x: number) => string | null; disabled?: boolean }) {
  const shown = (v / sc.div).toFixed(sc.dp);
  const [note, setNote] = useState<string | null>(null);
  return (
    <label className="flex items-center gap-2 text-xs">
      <span className="text-muted">{label}</span>
      <input
        key={shown}
        type="number"
        step={10 ** -sc.dp}
        defaultValue={shown}
        disabled={disabled}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
        onBlur={(e) => {
          const x = e.target.value.trim() === '' ? NaN : +e.target.value * sc.div;
          if (e.target.validity.badInput) setNote(t('Not a number'));
          else if (e.target.value !== shown && Number.isFinite(x)) setNote(onCommit(x));
          else setNote(null);
          e.target.value = shown;
        }}
        className="w-24 rounded border border-border bg-canvas px-2 py-1 text-right font-mono disabled:opacity-40"
      />
      <span className="text-muted">{sc.unit}</span>
      {note && <span role="alert" className="text-[11px] text-danger">{note}</span>}
    </label>
  );
}
