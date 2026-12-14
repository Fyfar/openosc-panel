import { clsx } from 'clsx';
import { AudioWaveform, ChevronDown, ChevronFirst, ChevronLast, ChevronLeft, ChevronRight, Crosshair, Eraser, FileUp, Info, Download, FileSpreadsheet, History, ImageDown, Keyboard, ListChecks, RotateCcw, Snowflake, Sparkles, Waves, Zap, ZoomIn, type LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { genHalvesScope, HALVED_NOTE, interleaveBlockers, isRolling, MODELS, ONE_INPUT, oneInput, probesFor, TIMEBASES, vdiv, VDIV_MV } from '../device';
import { approxFreq, timeWindow, type Interp, type Refs } from '../dsp';
import { clamp, fmtStable, fmtTime, fmtVolt } from '../format';
import * as io from '../io';
import { N_, t } from '../i18n';
import { mathShown, useDev, type Channel, type CursorMode, type State } from '../store';
import { colors } from '../theme';
import { Btn, CH_COLOR, Columns, M, Panel, Row, Seg, SegOrSelect, Select, Slider, Stepper, Toggle, SIDE, SPLIT, useChangedDraw } from '../ui';
import { CaptureButtons, ChannelSwitch, Coupling, Fold, HorizontalFold, KEYS_HELP, TriggerFold, useFold, useScopeKeys } from './ScopeCapture';
import { fftPngText, FONT, SpectrumPanel, SpectrumReadout, wrap } from './ScopeFft';
import { trigText } from './ScopeTrigger';
import { MeasPicker, MeasTable, useFrameTick } from './ScopeMeas';
import { OFFSET_STEP, offsetRange } from './plotHandles';
import { MATH_COLOR, MathControls, MathFold, mathLabel } from './ScopeMath';
import { ScopeHandles } from './ScopeHandles';
import { ScopeOverview } from './ScopeOverview';
import { PersistChip, persistPngText, PersistSection } from './ScopePersist';
import { useShown, useXyGuard, useXyPointer, XyBelow, XyControls, xyLabels, xyReadout, type XyPointer } from './ScopeXy';
import { draw, hasT, hasV, type Cur, type CurLine } from './scopeCanvas';

const CURSOR_OPTS: { id: CursorMode; label: string }[] = [{ id: 'OFF', label: N_('Off') }, { id: 'T', label: N_('Time') }, { id: 'V', label: N_('Level') }, { id: 'TV', label: N_('Both') }];
// touch-*: a finger drag the plot uses must not scroll the page. Horizontal-only ones leave vertical swipes to it.
const SIDEWAYS = 'touch-pan-y touch-pinch-zoom';
const CURSOR_CLASS: Record<CursorMode, string | false> = { OFF: false, T: `cursor-ew-resize ${SIDEWAYS}`, V: 'cursor-ns-resize touch-none', TV: 'cursor-crosshair touch-none' };

function nearestLine(c: Cur, mode: CursorMode, x: number, y: number, w: number, h: number): CurLine {
  const lines: [CurLine, number][] = [];
  if (hasT(mode)) lines.push(['a', Math.abs(x - c.a) * w], ['b', Math.abs(x - c.b) * w]);
  if (hasV(mode)) lines.push(['ya', Math.abs(y - c.ya) * h], ['yb', Math.abs(y - c.yb) * h]);
  return lines.reduce((m, l) => (l[1] < m[1] ? l : m))[0];
}

export function Scope() {
  const s = useDev((st) => st.scope);
  // Not the whole scopeStatus: it is a new object every status poll (500 ms), and this is the whole view.
  const stat = useDev((st) => st.scopeStatus.stat);
  const srate = useDev((st) => st.scopeStatus.srate);
  const halved = genHalvesScope(useDev((st) => st.model), useDev((st) => st.gen));
  const patch = useDev((st) => st.patch);
  const { xy, cursors: shownCursors, fft: showFft } = useShown();
  const [toast, setToast] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [refs, setRefs] = useState(io.scopeData.refs); // the labels' and menu's copy; HistoryMenu sets both
  const canvas = useRef<HTMLCanvasElement>(null);
  const cur = useRef<Cur>({ a: 0.3, b: 0.7, ya: 0.3, yb: 0.55, drag: null });
  const fftCanvas = useRef<HTMLCanvasElement>(null);
  const onDrag = useRef(() => {}); // the cursor readouts follow a drag (set by Measurements)
  const panX = useRef<number | null>(null); // a pan drag's last pointer x
  const xyp = useXyPointer(xy);
  const pans = stat === 'STOP' && !xy && shownCursors === 'OFF';

  const set = (p: Partial<typeof s>) => patch('scope', p);
  const setCh = (i: 0 | 1, p: Partial<Channel>) => {
    const ch = [...s.ch] as [Channel, Channel];
    ch[i] = { ...ch[i], ...p };
    set({ ch });
  };
  const say = (m: string, ms = 3000) => { setToast(m); setTimeout(() => setToast((prev) => (prev === m ? null : prev)), ms); };
  const auto = async () => { setToast(t('Auto setup… (frame reads paused)')); say(await io.scopeAuto(), 4000); };
  const closePicker = useCallback(() => setPicking(false), []);
  const save = async (fmt: ExportFmt) => {
    if (fmt === 'png') return savePng(canvas.current!, showFft ? fftCanvas.current : null, cur.current, shownCursors);
    setToast('Fetching full record…');
    await io.exportScope(fmt);
    setToast(null);
  };

  useDrawLoop(canvas, cur, xyp.at, xyp.line);
  useWheelZoom(canvas);
  useXyGuard();
  useScopeKeys(say, true);

  // The browser took the gesture for a scroll: no pointerup follows.
  const endDrag = () => { cur.current.drag = null; panX.current = null; };

  const onPointer = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (xyp.handle(e)) return;
    if (shownCursors === 'OFF') return pans && panDrag(e, panX);
    const r = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    const c = cur.current;
    if (e.type === 'pointerdown') {
      c.drag = nearestLine(c, shownCursors, x, y, r.width, r.height);
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    if (e.type === 'pointerup') c.drag = null;
    if (c.drag) {
      c[c.drag] = clamp(c.drag.startsWith('y') ? y : x, 0, 1);
      onDrag.current();
    }
  };

  return (
    <div className={`${SPLIT} @[77rem]/main:grid-cols-[1fr_340px]`}>
      <div className="min-w-0 space-y-3">
        {/* One row down to an iPad mini in portrait: labels give way by this row's own width. */}
        <div className="@container/bar">
          <div className="flex flex-wrap items-center gap-2 @max-[46rem]/bar:gap-1">
            <CaptureButtons>
              <Btn onClick={() => void io.scopeForce()} disabled={stat !== 'WAIT'} title={t('Force a trigger (TFORce)')}><Zap size={13} /> <span className="@max-6xl/bar:sr-only">{t('Force')}</span></Btn>
              <Btn onClick={() => void auto()} title={t('Auto setup')}><Sparkles size={13} /> <span className="@max-6xl/bar:sr-only">{t('Auto')}</span></Btn>
            </CaptureButtons>
            <PlotTools onExport={(fmt) => void save(fmt)} refs={refs} onRefs={() => setRefs(io.scopeData.refs)} say={say} />
          </div>
        </div>

        <div className="relative overflow-hidden rounded-lg border border-border bg-plot">
          <PlotHeader s={s} srate={srate} halved={halved} />
          <canvas
            ref={canvas}
            onPointerDown={onPointer}
            onPointerMove={onPointer}
            onPointerUp={onPointer}
            onPointerCancel={endDrag}
            onPointerLeave={xyp.leave}
            className={clsx(canvasClass(showFft, shownCursors, xy), pans && `cursor-grab active:cursor-grabbing ${SIDEWAYS}`)}
          />
          <ChannelLabels s={s} xy={xy} refs={refs} />
          <PlotOverlay toast={toast} xy={xy} />
          {picking && <MeasPicker onClose={closePicker} />}
        </div>
        <XyBelow line={xyp.line} />
        <ScopeOverview />

        {showFft && <SpectrumPanel canvas={fftCanvas} />}

        <Measurements cur={cur} onDrag={onDrag} onPick={() => setPicking(true)} />
      </div>

      <Sidebar s={s} set={set} setCh={setCh} say={say} />
    </div>
  );
}


// Zoomed: the window's time/div and how far in from the normal screen (Fit may be wider than it: × below 1).
function zoomText(st: State): string | null {
  const z = io.heldZoom(st), r = io.scopeData.record;
  if (!z || !r) return null;
  const k = io.screenWindow(r.samples, r.interval, r.origin0, st.scope).len / z.len;
  return `${fmtTime((z.len * r.interval) / 10)}/div · zoom ×${k >= 10 ? Math.round(k) : +k.toPrecision(2)}`;
}
const tdivText = (st: State) => zoomText(st) ?? `${fmtTime(TIMEBASES[st.scope.tb])}/div`;

function PlotHeader({ s, srate, halved }: { s: State['scope']; srate: number; halved: boolean }) {
  const tdiv = useDev(tdivText), zoomed = useDev((st) => io.heldZoom(st) !== null), back = useDev((st) => st.scopeHistory);
  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-between px-3 py-1.5 font-mono text-[11px] text-muted">
      <span>
        <span className={clsx(zoomed && 'text-accent')}>{tdiv}</span> · {fmtSps(srate)}{halved && <span className="text-amber" title={t(HALVED_NOTE)}> {t('(GEN: max /2)')}</span>} · {t('{n}K pts', { n: (s.mdepth / 1024).toFixed(0) })}
        {!back && !isRolling(s) && s.mdepth / srate > 1 && <CaptureAge />}
        {back > 0 && <span className="text-accent"> · {t('history −{n}', { n: back })}</span>}
      </span>
      <span>T {trigText(s.trig)}</span>
    </div>
  );
}

const canvasClass = (short: boolean, cursors: CursorMode, xy: boolean) => clsx(
  'block', short ? 'h-[clamp(240px,40vh,460px)]' : 'h-[clamp(320px,58vh,680px)]', CURSOR_CLASS[cursors],
  xy ? 'mx-auto aspect-5/4 max-w-full' : 'w-full', // X-Y: square divisions, so a circle stays round
);

function ChannelLabels({ s, xy, refs }: { s: State['scope']; xy: boolean; refs: Refs }) {
  const m = useDev((st) => st.math), shown = useDev(mathShown), math = shown ? m : null;
  const r = useDev((st) => st.mathR), axes = useDev((st) => st.xyAxes);
  const labels = xy ? xyLabels({ scope: s, xyAxes: axes, math: m, mathR: r }, shown) : null;
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 flex gap-4 px-3 py-1.5 font-mono text-[11px]">
      {labels?.map((l) => <span key={l.ch} style={{ color: l.ch === 'math' ? MATH_COLOR : CH_COLOR[l.ch] }}>{l.text}</span>)}
      {!xy && s.ch.map((c, i) => c.on && (
        <span key={i} style={{ color: CH_COLOR[i] }}>CH{i + 1} {fmtVolt(vdiv(c))}/div {c.coup} ×{c.probe}</span>
      ))}
      {!xy && math && <span style={{ color: MATH_COLOR }}>{mathLabel(math, r)}</span>}
      {!xy && refs.map((r, i) => r && <span key={`r${i}`} className="opacity-60" style={{ color: CH_COLOR[i] }} title={t("Reference on CH{n}'s scale", { n: i + 1 })}>R{i + 1}</span>)}
      {!xy && <PersistChip />}
    </div>
  );
}

// The view tools: Y-T/XY first; cursors, FFT and references only in Y-T.
function PlotTools({ onExport, refs, onRefs, say }: { onExport: (fmt: ExportFmt) => void; refs: Refs; onRefs: () => void; say: (m: string) => void }) {
  const cursors = useDev((st) => st.cursors);
  const fft = useDev((st) => st.fft);
  const xy = useDev((st) => st.xy);
  const setView = useDev((st) => st.set);
  return (
    <div className="ml-auto flex flex-wrap items-center gap-2 @max-[46rem]/bar:gap-1">
      <XyControls />
      <MathControls />
      {!xy && <>
        <span className="flex items-center gap-1.5 text-xs text-muted" title={t('Cursors')}><Crosshair size={13} /><SegOrSelect label={t('Cursors')} value={cursors} options={CURSOR_OPTS.map((o) => ({ ...o, label: t(o.label) }))} onChange={(c) => setView({ cursors: c })} /></span>
        <Btn active={fft} onClick={() => setView({ fft: !fft })}><Waves size={13} /> FFT</Btn>
        <HistoryMenu refs={refs} onChange={onRefs} say={say} />
      </>}
      <span role="img" aria-label={KEYS_HELP} title={KEYS_HELP} className="text-muted pointer-coarse:hidden"><Keyboard size={15} /></span>
      <ExportMenu onExport={onExport} />
    </div>
  );
}

// Over the plot, not in the toolbar: neither a message nor Stop may rewrap it.
function PlotOverlay({ toast, xy }: { toast: string | null; xy: boolean }) {
  return (
    <>
      {toast && <span className="pointer-events-none absolute top-7 left-1/2 z-10 -translate-x-1/2 w-max max-w-9/10 rounded border border-border bg-panel px-2 py-0.5 text-center text-xs text-muted">{toast}</span>}
      <ScopeHandles xy={xy} />
      {!xy && <ZoomButtons />}
      {!xy && <HistoryButtons />}
    </>
  );
}

// Zoom of a stopped record (also the wheel, a drag with cursors Off, Esc). Shown only while stopped.
function ZoomButtons() {
  const stopped = useDev((st) => st.scopeStatus.stat === 'STOP'), zoomed = useDev((st) => io.heldZoom(st) !== null);
  if (!stopped) return null;
  const step = (dir: 1 | -1) => io.zoomScope({ step: dir, at: 0.5 });
  return (
    <span className="absolute right-12 bottom-7 z-10 flex items-center gap-1">
      <ZoomIn size={13} className="text-muted" />
      <Btn onClick={() => step(1)} title={t("Zoom out (wheel)")}>−</Btn>
      <Btn onClick={() => step(-1)} title={t("Zoom in (wheel over the plot)")}>+</Btn>
      <Btn onClick={() => io.zoomScope({ fit: true })} title={t("The whole record")}>{t('Fit')}</Btn>
      <Btn onClick={io.resetZoom} disabled={!zoomed} title={zoomed ? t('The normal 10-division screen (Esc)') : undefined}>{t('Reset')}</Btn>
    </span>
  );
}

// Frame history of a stopped record (also , . Home End): mirrors the zoom buttons, shown only while it can step.
function HistoryButtons() {
  useFrameTick(); // the history's length lives in io
  const on = useDev(io.historyOn), back = useDev((st) => st.scopeHistory);
  if (!on) return null;
  const n = io.scopeData.history.length, oldest = back >= n - 1;
  return (
    <span className="absolute bottom-7 left-12 z-10 flex items-center gap-1" title={t('The frames the panel fetched, not every capture of the meter')}>
      <Btn onClick={() => io.showHistory(Infinity)} disabled={oldest} title={t('The oldest frame kept (Home)')}><ChevronFirst size={13} /></Btn>
      <Btn onClick={() => io.stepHistory(1)} disabled={oldest} title={t('An older frame (,)')}><ChevronLeft size={13} /></Btn>
      <span className={clsx('min-w-[7ch] text-center font-mono text-[11px]', back ? 'text-accent' : 'text-muted')}>{back ? `−${back}` : 0} / {n}</span>
      <Btn onClick={() => io.stepHistory(-1)} disabled={!back} title={t('A newer frame (.)')}><ChevronRight size={13} /></Btn>
      <Btn onClick={() => io.showHistory(0)} disabled={!back} title={t('The held record (End)')}><ChevronLast size={13} /></Btn>
    </span>
  );
}

type ExportFmt = 'csv' | 'png' | 'sr';
const EXPORTS: { fmt: ExportFmt; Icon: LucideIcon; label: string; hint: string }[] = [
  { fmt: 'csv', Icon: FileSpreadsheet, label: 'CSV', hint: N_('Full record, for a spreadsheet') },
  { fmt: 'png', Icon: ImageDown, label: 'PNG', hint: N_('Plot image, as shown') },
  { fmt: 'sr', Icon: AudioWaveform, label: 'PulseView (.sr)', hint: N_('Full record, for PulseView or sigrok-cli') },
];

// A native popover like the theme menu: Escape or a click outside closes it, and so does a pick.
function ExportMenu({ onExport }: { onExport: (fmt: ExportFmt) => void }) {
  const menu = useRef<HTMLDivElement>(null), onHistory = useDev(io.onHistory);
  return (
    <>
      <Btn popoverTarget="scope-export" title={t("Save the full record or the plot")} className="[anchor-name:--export]">
        <Download size={13} /> <span className="@max-6xl/bar:sr-only">{t('Export')}</span> <ChevronDown size={12} className="@max-6xl/bar:hidden" />
      </Btn>
      <div ref={menu} id="scope-export" popover="auto" className="inset-auto mt-1 mr-0 w-64 rounded-md border border-border bg-panel p-1 text-xs text-fg shadow-xl [position-anchor:--export] [position-area:bottom_span-left]">
        {EXPORTS.map(({ fmt, Icon, label, hint }) => (
          <button key={fmt} onClick={() => { menu.current?.hidePopover(); onExport(fmt); }} className="flex w-full items-center gap-2.5 rounded px-2 py-1.5 text-left hover:bg-surface">
            <Icon size={15} className="shrink-0 text-muted" />
            <span className="flex flex-col">
              <span className="font-semibold">{label}</span>
              <span className="text-[11px] text-muted">{onHistory && fmt !== 'png' ? 'The held record in full, not the history frame shown' : hint}</span>
            </span>
          </button>
        ))}
      </div>
    </>
  );
}

const MENU_ITEM = 'flex w-full items-center gap-2.5 rounded px-2 py-1.5 text-left hover:bg-surface disabled:opacity-40 disabled:hover:bg-transparent';

// History, the meter's name for the group: persistence above the reference waveforms R1/R2 (io.scopeData.refs: the
// trace on screen held, or this app's CSV export loaded back).
function HistoryMenu({ refs, onChange, say }: { refs: Refs; onChange: () => void; say: (m: string) => void }) {
  const ch = useDev((st) => st.scope.ch);
  const chans = oneInput(useDev((st) => st.model)) ? [0 as const] : [0, 1] as const;
  const menu = useRef<HTMLDivElement>(null), file = useRef<HTMLInputElement>(null);
  const pick = (act: () => string | null | void) => {
    menu.current?.hidePopover();
    const msg = act();
    onChange();
    if (msg) say(msg);
  };
  const load = async (f: File) => {
    const r = io.loadRefCsv(await f.text());
    onChange();
    say('error' in r ? `${f.name}: ${r.error}` : r.skipped ? t('{name} loaded (CH2 skipped: {why})', { name: f.name, why: t(ONE_INPUT) }) : t('{name} loaded', { name: f.name }));
  };
  const items: { Icon: LucideIcon; label: string; hint: string; off: boolean; act: () => void }[] = [
    ...chans.map((i) => ({
      Icon: Snowflake, label: t('Freeze CH{n} as R{n}', { n: i + 1 }), hint: t('The CH{n} trace on screen', { n: i + 1 }), off: !ch[i].on,
      act: () => pick(() => (io.freezeRef(i) ? null : t('No CH{n} trace to freeze yet', { n: i + 1 }))),
    })),
    { Icon: FileUp, label: t('Load CSV…'), hint: t('A CSV exported here: {list}', { list: chans.map((i) => `CH${i + 1} → R${i + 1}`).join(', ') }), off: false, act: () => { menu.current?.hidePopover(); file.current?.click(); } },
    ...chans.map((i) => ({ Icon: Eraser, label: t('Clear R{n}', { n: i + 1 }), hint: '', off: !refs[i], act: () => pick(() => io.clearRef(i)) })),
  ];
  return (
    <>
      <Btn popoverTarget="scope-refs" title={t('Persistence and reference waveforms')} className="[anchor-name:--refs]">
        <History size={13} /> <span className="@max-6xl/bar:sr-only">{t('History')}</span> <ChevronDown size={12} className="@max-6xl/bar:hidden" />
      </Btn>
      <div ref={menu} id="scope-refs" popover="auto" className="inset-auto mt-1 mr-0 w-72 rounded-md border border-border bg-panel p-1 text-xs text-fg shadow-xl [position-anchor:--refs] [position-area:bottom_span-left]">
        <PersistSection />
        <div className="mx-2 my-1 border-t border-border" />
        <button onClick={() => pick(() => { io.clearHistory(); return t('Frame history cleared'); })} className={MENU_ITEM}>
          <Eraser size={15} className="shrink-0 text-muted" />
          <span className="flex flex-col">
            <span className="font-semibold">{t('Clear frame history')}</span>
            <span className="text-[11px] text-muted">{t('The frames kept to step back through when stopped: those the panel fetched, not every capture')}</span>
          </span>
        </button>
        <div className="mx-2 my-1 border-t border-border" />
        <div className="px-2 pt-1 font-semibold">{t('References')}</div>
        {items.map(({ Icon, label, hint, off, act }) => (
          <button key={label} disabled={off} onClick={act} className={MENU_ITEM}>
            <Icon size={15} className="shrink-0 text-muted" />
            <span className="flex flex-col">
              <span className="font-semibold">{label}</span>
              {hint && <span className="text-[11px] text-muted">{hint}</span>}
            </span>
          </button>
        ))}
      </div>
      <input ref={file} type="file" accept=".csv,text/csv" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void load(f); }} />
    </>
  );
}

function CaptureAge() {
  const capture = useDev((st) => st.scopeStatus.capture);
  const waiting = useDev((st) => st.scopeStatus.stat === 'WAIT');
  if (!capture.active) return null;
  return <span className="text-amber"> · {waiting ? t('waiting {n} s', { n: Math.round((performance.now() - capture.since) / 1000) }) : t('capturing {n} s', { n: Math.round((performance.now() - capture.since) / 1000) })}</span>;
}

function InterleaveState({ requested, state }: { requested: State['scope']['interleave']; state: State['scopeStatus']['interleave'] }) {
  if (requested === 'OFF' || !state) return null;
  if (state.active) return <p className="text-[11px] text-success">{t('Interleave in force')}</p>;
  const why = interleaveBlockers(state.blockers);
  return <p className="text-[11px] text-amber">{why.length ? t('Not in force: {why}', { why: why.join(', ') }) : t('Not in force')}</p>;
}

function ChannelBody({ i, c, onChange }: { i: 0 | 1; c: Channel; onChange: (p: Partial<Channel>) => void }) {
  const color = CH_COLOR[i], probes = useDev((s) => probesFor(s.idn?.fw));
  return (
    <div className={clsx('space-y-3', !c.on && 'pointer-events-none opacity-40')}>
      <Stepper label={t("Volts/div")} value={VDIV_MV.indexOf(c.vdivMv)} count={VDIV_MV.length} display={fmtVolt(vdiv(c))} color={color} onChange={(k) => onChange({ vdivMv: VDIV_MV[k] })} />
      {/* Screen position; the meter takes ±4 div of analog offset around its own view shift (shiftDiv). */}
      <Slider label={c.shiftDiv ? t('Position (meter view {shift})', { shift: `${c.shiftDiv > 0 ? '+' : ''}${c.shiftDiv.toFixed(2)}` }) : t('Position')} value={c.offsetDiv}
        {...offsetRange(c)} step={OFFSET_STEP} reset={c.shiftDiv} show={`${c.offsetDiv.toFixed(2)} div`} color={color} onChange={(offsetDiv) => onChange({ offsetDiv })} />
      <Row label={t("Probe")}>
        <Select label={t('CH{n} probe', { n: i + 1 })} value={c.probe} options={probes.map((p) => ({ id: p, label: `×${p}` }))} onChange={(probe) => onChange({ probe })} />
      </Row>
    </div>
  );
}

function Sidebar({ s, set, setCh, say }: {
  s: State['scope']; set: (p: Partial<State['scope']>) => void; setCh: (i: 0 | 1, p: Partial<Channel>) => void; say: (m: string) => void;
}) {
  const folds = [useFold('ch0'), useFold('ch1')];
  const acq = useFold('acq');
  const srate = useDev((st) => st.scopeStatus.srate);
  const interp = useDev((st) => st.scopeInterp);
  return (
    <aside className={`space-y-2 ${SIDE}`}>
      {([0, 1] as const).map((i) => {
        const c = s.ch[i];
        const summary = c.on ? `${fmtVolt(vdiv(c))}/div · ${c.coup} · ×${c.probe} · ${c.offsetDiv.toFixed(2)} div` : t('off');
        return (
          <Fold key={i} title={`CH${i + 1}`} color={CH_COLOR[i]} lead={<ChannelSwitch i={i} />} tail={<Coupling i={i} />} summary={summary} {...folds[i]}>
            <ChannelBody i={i} c={c} onChange={(p) => setCh(i, p)} />
          </Fold>
        );
      })}
      <MathFold />
      <HorizontalFold />
      <TriggerFold say={say} />
      <Fold title={t("Acquisition")} summary={`${(s.mdepth / 1024).toFixed(0)}K · ${fmtSps(srate)}${s.roll ? ' · ' + t('roll') : ''}${interp === 'sinc' ? '' : ` · ${t(INTERP_LABEL[interp])}`}`} {...acq}>
        <AcquisitionBody s={s} set={set} />
      </Fold>
    </aside>
  );
}

function AcquisitionBody({ s, set }: { s: State['scope']; set: (p: Partial<State['scope']>) => void }) {
  const status = useDev((st) => st.scopeStatus);
  const model = useDev((st) => st.model);
  const halved = genHalvesScope(model, useDev((st) => st.gen));
  const { depths: memory, interleave } = MODELS[model];
  const depths = memory.map((d) => (s.ch[0].on && s.ch[1].on ? d / 2 : d));
  const why = interleave ? undefined : t(ONE_INPUT); // INTL=NONE
  return (
    <div className="space-y-3">
      <Row label={t('Points / channel')}>
        <Select label={t('Memory depth')} value={depths.reduce((b, d) => (Math.abs(d - s.mdepth) < Math.abs(b - s.mdepth) ? d : b))} options={depths.map((d) => ({ id: d, label: `${d / 1024}K` }))} onChange={(mdepth) => set({ mdepth })} />
      </Row>
      <Row label={t('Sample rate')}><span className="font-mono">{fmtSps(status.srate)}</span></Row>
      {halved && <p className="flex gap-1.5 text-[11px] text-amber"><Info size={13} className="shrink-0" /> {t(HALVED_NOTE)}</p>}
      <Toggle label={t("Roll mode (slow timebases)")} on={s.roll} onChange={(roll) => set({ roll })} />
      <Interpolation />
      <Row label={t("CH1 interleave")}>
        <Seg
          size="xs" value={interleave ? s.interleave : 'OFF'} onChange={(interleave) => set({ interleave })}
          options={[{ id: 'OFF', label: t('Off'), disabled: !interleave, title: why }, { id: 'ON', label: t('On'), disabled: !interleave || s.ch[1].on, title: why }, { id: 'AUTO', label: t('Auto'), disabled: !interleave, title: why }]}
        />
      </Row>
      {interleave ? <>
        <InterleaveState requested={s.interleave} state={status.interleave} />
        <p className="text-[11px] text-muted">{model === 'ZT703S' ? t('On: CH1 at 200 MSa/s with CH2 off (experimental on the ZT703S). Auto: CH1 alone at 10 or 25 ns/div.') : t('On: CH1 at 200 MSa/s with CH2 off. Auto: CH1 alone at 10 or 25 ns/div.')}</p>
      </> : <p className="text-[11px] text-muted">{t('{why}: no interleave.', { why: t(ONE_INPUT) })}</p>}
    </div>
  );
}

const INTERP_OPTS: { id: Interp; label: string }[] = [{ id: 'linear', label: N_('Linear') }, { id: 'sinc', label: N_('Sinc') }, { id: 'spline', label: N_('Spline') }];
const INTERP_LABEL = { linear: N_('Linear'), sinc: N_('Sinc'), spline: N_('Spline') };

// App-only (never sent): the meter's own choice has no SCPI.
function Interpolation() {
  const interp = useDev((st) => st.scopeInterp);
  return <>
    <Row label={t('Interpolation')}><Seg size="xs" value={interp} options={INTERP_OPTS.map((o) => ({ ...o, label: t(o.label) }))} onChange={(scopeInterp) => useDev.getState().set({ scopeInterp })} /></Row>
    <p className="text-[11px] text-muted">{t('Between samples on fast timebases or zoomed in. Meter default: Sinc.')}</p>
  </>;
}

// The cursor readouts (panel and PNG): ΔT and 1/ΔT, ΔV per channel on.
function cursorCells(mode: CursorMode, c: Cur, s: State['scope'], zoom: State['zoom']) {
  const dt = Math.abs((c.b - c.a) * timeWindow(s, io.scopeData.frames[0], zoom).span);
  const cells: { key: string; l: string; v: number; unit: string }[] = [];
  if (hasT(mode)) cells.push({ key: 'dt', l: 'ΔT', v: dt, unit: 's' }, { key: '1dt', l: '1/ΔT', v: dt ? 1 / dt : NaN, unit: 'Hz' });
  if (hasV(mode)) s.ch.forEach((ch, i) => ch.on && cells.push({ key: `dv${i}`, l: `ΔV CH${i + 1}`, v: Math.abs(c.yb - c.ya) * 8 * vdiv(ch), unit: 'V' }));
  return cells;
}

// A cursor drag re-renders only this panel, not the whole Scope view.
function Measurements({ cur, onDrag, onPick }: { cur: React.RefObject<Cur>; onDrag: React.RefObject<() => void>; onPick: () => void }) {
  const s = useDev((st) => st.scope);
  const zoom = useDev(io.heldZoom);
  const { cursors, fft } = useShown();
  useFrameTick(); // ΔT follows the frame's span
  const [, setDragTick] = useState(0);
  useEffect(() => { onDrag.current = () => setDragTick((n) => n + 1); }, [onDrag]);
  const exps = useRef(new Map<string, number>()); // sticky SI prefix per readout (fmtStable)
  const fmt = (key: string, v: number, unit: string, digits: number) => {
    const r = fmtStable(v, unit, digits, exps.current.get(key));
    exps.current.set(key, r.exp);
    return r.text;
  };
  return (
    <Panel>
      <div className="grid gap-y-2.5 font-mono text-xs">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1"><MeasTable /></div>
          <Btn onClick={onPick} title={t('Choose the readouts shown here (all of them, with their current values)')}><ListChecks size={13} /> {t('Measure')}</Btn>
          <Btn onClick={io.resetMeasStats} title={t('Restart min, max, mean, σ and n (a setting change does it too)')}><RotateCcw size={13} /> {t('Reset')}</Btn>
        </div>
        {fft && <SpectrumReadout />}
        {cursors !== 'OFF' && (
          <Columns className="border-t border-border pt-1.5 text-accent" head={<span className="font-bold" title={t("drag the lines on the plot")}>{t('CUR')}</span>}>
            {cursorCells(cursors, cur.current, s, zoom).map((m) => <M key={m.key} l={m.l} v={fmt(m.key, m.v, m.unit, 4)} />)}
          </Columns>
        )}
      </div>
    </Panel>
  );
}

// Cursors Off on a stopped record: a drag pans it, by the screen fractions the pointer moves.
function panDrag(e: React.PointerEvent<HTMLCanvasElement>, last: React.RefObject<number | null>) {
  if (e.type === 'pointerdown') { last.current = e.clientX; e.currentTarget.setPointerCapture(e.pointerId); }
  else if (e.type === 'pointerup') last.current = null;
  else if (last.current !== null) {
    io.zoomScope({ pan: -(e.clientX - last.current) / e.currentTarget.clientWidth });
    last.current = e.clientX;
  }
}

// The wheel (and trackpad pinch, ctrl+wheel) zooms a stopped record around the pointer, one 1-2-5 step per notch.
// React's wheel listener is passive: this one isn't, so the page never scrolls under the Y-T plot. It listens on the
// plot's box to catch the drag handles over the canvas too.
const WHEEL_STEP = 50; // px of wheel delta a step (a mouse notch is ~100)
function useWheelZoom(ref: React.RefObject<HTMLCanvasElement | null>) {
  useEffect(() => {
    const c = ref.current!, box = c.parentElement!;
    let acc = 0;
    const onWheel = (e: WheelEvent) => {
      const st = useDev.getState(), on = e.target as Element;
      if (st.xy || (on !== c && !on.closest('[data-handle]'))) return;
      e.preventDefault();
      acc += (e.deltaMode ? 40 * e.deltaY : e.deltaY) * (e.ctrlKey ? 4 : 1); // lines → px; a pinch sends small deltas
      if (st.scopeStatus.stat !== 'STOP' || Math.abs(acc) < WHEEL_STEP) return;
      io.zoomScope({ step: acc > 0 ? 1 : -1, at: (e.clientX - c.getBoundingClientRect().left) / c.clientWidth });
      acc = 0;
    };
    box.addEventListener('wheel', onWheel, { passive: false });
    return () => box.removeEventListener('wheel', onWheel);
  }, [ref]);
}

// rAF loop reads io.scopeData and the store directly: frames never go through React state. It draws
// only when something drawn changed: a new frame array, the settings, the cursors, the canvas size.
// Zoomed: hidden and kept (its grid is of the normal screen). Roll (entered by a sweep change, which doesn't clear
// it): nothing added, so nothing shown.
const persistShown = (st: State) => st.persist !== 0 && !io.heldZoom(st) && !isRolling(st.scope);

function useDrawLoop(ref: React.RefObject<HTMLCanvasElement | null>, cur: React.RefObject<Cur>, xyAt: React.RefObject<XyPointer>, xyLine: React.RefObject<HTMLParagraphElement | null>) {
  useChangedDraw(() => {
    const st = useDev.getState(), c = ref.current!, k = cur.current;
    const math = mathShown(st), zoom = io.heldZoom(st);
    const persist = persistShown(st) ? io.scopeData.persist : null;
    const hist = io.scopeData.hist;
    return {
      key: [io.scopeData.frames, hist, io.scopeData.refs, io.scopeData.math, math, st.math, st.mathR, st.scope, zoom, st.cursors, st.xy, st.xyStyle, st.xyAxes, xyAt.current, st.scopeInterp, st.theme, persist, io.scopeData.persist.version, k.a, k.b, k.ya, k.yb, c.clientWidth, c.clientHeight, devicePixelRatio],
      draw: () => {
        draw(c, st.scope, io.scopeData.frames, io.scopeData.refs, math ? { frame: hist ? hist.math : io.scopeData.math, ...st.math } : null, k, st.cursors, st.xy ? { style: st.xyStyle, axes: st.xyAxes, math: math ? st.math : null, r: st.mathR, pointer: xyAt.current } : null, zoom, st.scopeInterp, io.scopeData.record?.samples ?? 0, persist, hist?.frames ?? null);
        if (xyLine.current) xyLine.current.textContent = xyReadout();
      },
    };
  }, [ref, cur, xyAt, xyLine]);
}

function fmtSps(r: number) {
  if (!Number.isFinite(r)) return '— Sa/s';
  return r >= 1e6 ? `${+(r / 1e6).toPrecision(3)} MSa/s` : r >= 1e3 ? `${+(r / 1e3).toPrecision(3)} kSa/s` : `${+r.toPrecision(3)} Sa/s`;
}

// The plot as on screen (FFT too when shown) on the plot's background, with the settings, basic
// readouts per channel and the notes for readings known to be off written below.
function savePng(trace: HTMLCanvasElement, spectrum: HTMLCanvasElement | null, cur: Cur, cursors: CursorMode) {
  const dpr = devicePixelRatio || 1, pad = 8 * dpr, row = 16 * dpr, W = trace.width;
  const out = document.createElement('canvas'), g = out.getContext('2d')!;
  g.font = FONT(dpr);
  const lines = pngLines(g, W - 2 * pad, spectrum !== null, cur, cursors);
  const top = trace.height + (spectrum?.height ?? 0);
  out.width = W; // resizing resets the context
  out.height = top + lines.length * row + 2 * pad;
  g.fillStyle = colors().plot;
  g.fillRect(0, 0, out.width, out.height);
  g.drawImage(trace, 0, 0);
  if (spectrum) g.drawImage(spectrum, 0, trace.height);
  g.font = FONT(dpr);
  lines.forEach(({ text, color }, i) => { g.fillStyle = color; g.fillText(text, pad, top + pad + row * (i + 0.75)); });
  out.toBlob((b) => b && io.download(`scope-${Date.now()}.png`, b), 'image/png');
}

function pngLines(g: CanvasRenderingContext2D, width: number, withFft: boolean, cur: Cur, cursors: CursorMode) {
  const { scope: s, scopeStatus, xy } = useDev.getState();
  const lines: { text: string; color: string }[] = [], notes: string[] = [];
  const add = (parts: string[], sep: string, color: string) => { for (const text of wrap(g, parts, sep, width)) lines.push({ text, color }); };
  add([
    tdivText(useDev.getState()), fmtSps(scopeStatus.srate), t('{n}K pts', { n: (s.mdepth / 1024).toFixed(0) }),
    t('trigger {trig}', { trig: trigText(s.trig) }),
  ], ' · ', colors().muted);
  const st = useDev.getState(), xyText = xy ? xyLabels(st, mathShown(st)) : [];
  s.ch.forEach((c, i) => {
    if (!c.on) return;
    const m = io.shownMeas()[i];
    const parts = [xyText.find((l) => l.ch === i)?.text ?? `CH${i + 1} ${fmtVolt(vdiv(c))}/div ${c.coup} ×${c.probe}`];
    if (m) {
      parts.push(t('Freq {value}', { value: `${approxFreq(m.src) ? '≈ ' : ''}${fmtStable(m.freq, 'Hz', 5).text}` }), t('Vpp {value}', { value: fmtStable(m.vpp, 'V', 4).text }));
      if (m.clipped) notes.push(t('CH{n} clipped: Vpp reads low. Raise volts/div or move the trace.', { n: i + 1 }));
    }
    add(parts, '   ', colors().ch[i]);
  });
  const mathText = xy ? xyText.find((l) => l.ch === 'math')?.text : mathShown(st) && mathLabel(st.math, st.mathR);
  if (mathText) add([mathText], ' ', colors().math);
  if (!xy) io.scopeData.refs.forEach((r, i) => r && add([t("R{n} (dashed): reference on CH{n}'s scale", { n: i + 1 })], ' ', colors().ch[i]));
  if (st.scopeHistory) add([t('history −{back} / {n}: an earlier frame the panel fetched, readouts from its points', { back: st.scopeHistory, n: io.scopeData.history.length })], ' ', colors().accent);
  const persist = !xy && persistShown(st) ? persistPngText() : null;
  if (persist) add([persist], ' ', colors().muted);
  const cells = cursorCells(cursors, cur, s, io.heldZoom(st));
  if (cells.length) add(['CUR', ...cells.map((m) => `${m.l} ${fmtStable(m.v, m.unit, 4).text}`)], '   ', colors().accent);
  if (withFft) {
    const fft = fftPngText();
    add(fft.cells, '   ', colors().fft);
    notes.push(...fft.notes);
  }
  for (const note of notes) add(note.split(' '), ' ', colors().amber);
  return lines;
}
