// Self-check for Hantek scopes on hantek2xx2-fw: the port chosen without known USB IDs (src/io/ports.ts), the
// identification, and SYST:MODE switching inside one serial session, against a fake that answers as its
// docs/scpi.md says. Run: `npm run check:hantek`.
import { assert, passed } from './assert.mts';
import { arbBlocker, bodeBlocker, fwHas, hantekModel, isIdn, isRolling, parseIdn, scopeLists, screenOf, shapeBlocker, workspaceBlocker } from '../src/device.ts';
import { sleep } from '../src/link.ts';
import { connect, disconnect, screenshot, setMode, setRemote } from '../src/io/index.ts';
import { keepRecord, scopeData } from '../src/io/scopeData.ts';
import { indexNear } from '../src/format.ts';
import { scopeDiff, SETTINGS_Q, settingsOf } from '../src/io/scopeSettings.ts';
import { screenWindow } from '../src/io/scopeZoom.ts';
import { timeWindow, type Frame } from '../src/frame.ts';
import { startDmmLog } from '../src/dmmlog.ts';
import { onDecoder, useDev } from '../src/store.ts';
import { type Answer, enc, fakePort, IDN, until } from './fake-device.mts';

const HANTEK = 'hantek2xx2-fw,2C72,CN2204001-70,v0.1.0-12-g4a513f1';
const st = useDev.getState;

// --- identification ---------------------------------------------------------------------------
{
  assert.deepEqual([IDN, HANTEK, 'hantek2xx2-gui,1', '1.234', undefined].map(isIdn), [true, true, false, false, false]);
  const id = parseIdn(HANTEK);
  assert.deepEqual([id.model, id.serial, id.build], ['2C72', 'CN2204001-70', 'v0.1.0-12-g4a513f1']);
  assert.equal(parseIdn(IDN).build, undefined, 'OpenOSC has no build of its own');
  assert.deepEqual((['min', 'desktop', 'qualTrig', 'v022', 'v023', 'mean'] as const).map((f) => fwHas(id.fw, f)), [true, true, false, false, false, false],
    'gates of the OpenOSC level it answers like, whatever its own version');
  // The generator, not the name: SYST:AWG:FORC ON makes a 2C a 2D. No SYST:CAP? answer: the model's letter.
  assert.deepEqual(['MODEL=2C72,GEN=PIN,DATA=WAVE', 'MODEL=2C72,GEN=AWG', ''].map((c) => hantekModel(id, c)), ['2Cx2', '2Dx2', '2Cx2']);
  assert.equal(hantekModel({ ...id, model: '2Dx2' }, ''), '2Dx2');
  assert.deepEqual(['SCOP', 'DMM', 'GEN', 'NAN', ''].map(screenOf), ['scope', 'dmm', 'gen', null, null]);
  for (const why of [bodeBlocker('2Dx2'), arbBlocker('2Dx2', id.fw), workspaceBlocker('decoder', '2Dx2', id.fw), shapeBlocker('2Cx2', 'SIN')]) assert.match(why ?? '', /Hantek/);
  assert.deepEqual([shapeBlocker('2Dx2', 'SIN'), workspaceBlocker('trace', '2Cx2', id.fw), bodeBlocker('ZT703S')], [null, null, null]);
  // The Decoder saved with another meter: the Trace is shown, and the loop reads it.
  const saved = { workspace: { scope: 'decoder' as const }, idn: id };
  assert.deepEqual([onDecoder({ ...saved, model: '2Cx2' }), onDecoder({ ...saved, model: 'ZT703S' })], [false, true]);
}

// --- the scope's own lists: every step read back is the step shown, and is sent back as the same value ---------
{
  const before = st();
  const idn = parseIdn(HANTEK), reply = Object.fromEntries(Object.keys(SETTINGS_Q).map((k) => [k, 'NAN'])) as Parameters<typeof settingsOf>[0];
  const read = (p: Partial<typeof reply>) => ({ ...st().scope, ...settingsOf({ ...reply, p1: '1', p2: '1', s1: '1', s2: '1', ...p }, null, []) });
  useDev.setState({ model: '2Cx2', idn });
  const lists = scopeLists(st());
  assert.deepEqual([lists.timebases.length, lists.timebases[0], lists.timebases.at(-1), lists.probes], [34, 5e-9, 500, [1, 10, 100, 1000]], '34 time bases (src/timebase.rs)');
  for (const tb of lists.timebases) {
    const s = read({ tb: tb.toExponential() });
    assert.equal(s.tb, tb);
    assert.deepEqual(scopeDiff({ ...s, tb: 0 }, s), [`TIM:SCAL ${tb}`]);
  }
  for (const mv of lists.vdivMv) for (const probe of lists.probes) assert.equal(read({ p1: `${probe}`, s1: ((mv * probe) / 1000).toExponential() }).ch[0].vdivMv, mv, `${mv} mV ×${probe}`);
  const s = read({ c1: 'GND', c2: 'AC', slope: 'RFAL', roll: '1', tb: '0.1' });
  assert.deepEqual([s.ch[0].coup, s.ch[1].coup, s.trig.slope, isRolling(s), isRolling({ ...s, sweep: 'NORM' }), isRolling({ ...s, tb: 0.05 })], ['GND', 'AC', 'RFAL', true, true, false]);
  // Its roll has time 0 at the newest sample, which goes to the right edge: 300 samples at 100 Sa/s, then 3072.
  const roll = { ...s, tb: 1 }, frame = (n: number) => ({ ch: 0, seq: 1, xinc: 0.01, xorig: -n * 0.01, volts: new Float32Array(n), win: { ...screenWindow(n, 0.01, -n * 0.01, roll), interval: 0.01 } }) as unknown as Frame;
  const short = timeWindow(roll, frame(300), null);
  assert.deepEqual([+short.t0.toFixed(6), short.span], [-10, 10]);
  assert.deepEqual(screenWindow(3072, 0.01, -30.72, roll), { first: 2072, end: 3072, start: 2072, len: 1000 });
  assert.equal(screenWindow(3072, 0.01, -15.36, { ...roll, roll: false }).first, 1036, 'without it around the trigger');
  assert.deepEqual(scopeDiff({ ...s, ch: [{ ...s.ch[0], coup: 'DC' }, s.ch[1]], trig: { ...s.trig, slope: 'POS' } }, s), ['CHAN1:COUP GND', 'TRIG:EDGE:SLOP RFAL']);
  // The trigger type the meter before it was left on: Edge is all this firmware has.
  useDev.getState().patch('scope', { trig: { ...st().scope.trig, type: 'RUNT' } });
  assert.equal(read({}).trig.type, 'EDGE');
  // A capture of 100 ms/div and slower comes in growing parts, each with its own number: one record of the history.
  const part = (n: number) => { scopeData.record = { samples: n, interval: 0.01, origin0: 0, seq: n }; keepRecord([frame(n)], true); return scopeData.history.length; };
  useDev.getState().patch('scope', { ...read({ tb: '1', mdep: '3072' }), sweep: 'NORM' });
  keepRecord([], false); // the history of these settings begins
  assert.deepEqual([400, 1500, 1500, 3072, 3072, 300, 900, 200].map(part), [1, 1, 1, 1, 1, 2, 2, 3], 'a part with fewer samples begins the next capture');
  assert.equal(scopeData.history[0][0].volts.length, 3072, 'the whole capture is the one kept');
  // X-Y ends at 100 ms/div: from a slower time base, set on the scope's keys, a step goes to its last entry.
  assert.deepEqual([indexNear([1, 2, 5], 2), indexNear([1, 2, 5], 10), indexNear([1, 2, 5], 0.5)], [1, 3, -1]);
  useDev.setState({ model: 'ZT703S', idn: parseIdn(IDN) });
  assert.deepEqual([2000, 3072, 4096].map(part), [4, 5, 6], 'OpenOSC: every record is one');
  const z = read({ c1: 'GND', slope: 'RFAL', roll: '1', tb: '0.1' });
  assert.deepEqual([read({ tb: '2e-7' }).tb, read({ s1: '0.01' }).ch[0].vdivMv, z.ch[0].coup, z.trig.slope, isRolling(z)], [250e-9, 20, 'DC', 'POS', false], 'OpenOSC keeps its own');
  useDev.setState({ model: before.model, idn: before.idn });
}

// --- a scope in one serial session: the screen is state of the scope, unknown queries answer NAN ----------
// `wave`: it captures, CH1 only: 3072 points at 1 MSa/s and 100 us/div, so 1000 of them are the screen. Every WAV:FRAM?
// is a new capture whose trigger is a few points off the last one's, and no capture is kept between two queries.
type Wave = { star: number; stop: number; poin: number; seq: number; trig: number };
type Scope = { screen: 'SCOP' | 'DMM' | 'GEN'; sent: string[]; seq: number; rem: boolean; caps: string; wave: Wave | null; func: [number, string] };
const CAPTURING: Record<string, string> = {
  'TIM:SCAL?': '1e-4', 'ACQ:SRAT?': '1e6', 'ACQ:MDEP?': '3072', 'TRIG:POS?': '50', 'TRIG:STAT?': 'TD', 'TRIG:SWE?': 'AUTO', 'TRIG:EDGE:SOUR?': 'CHAN1',
  'CHAN1:DISP?': '1', 'CHAN2:DISP?': '0', 'CHAN1:PROB?': '1', 'CHAN1:SCAL?': '1', 'CHAN1:OFFS?': '0',
};
const JITTER = [0, 2, -1, 3, -2];
const block = (payload: Uint8Array) => Uint8Array.from([...enc.encode(`#9${String(payload.length).padStart(9, '0')}`), ...payload, 10]);
function capture(w: Wave, c: string): Answer | undefined {
  const [head, arg] = c.split(' ');
  if (head === 'WAV:STAR') w.star = +arg;
  else if (head === 'WAV:STOP') w.stop = +arg;
  else if (head === 'WAV:POIN') w.poin = +arg;
  else if (!head.startsWith('WAV:') || !c.endsWith('?') || c.startsWith('WAV:MEAS?')) return CAPTURING[c];
  else {
    w.trig = 1536 + JITTER[++w.seq % JITTER.length]; // the capture of this query
    const n = w.stop - w.star + 1, bytes = new Uint8Array(n).fill(140);
    if (w.poin && n > w.poin) return 'NAN'; // buckets: not asked for here
    if (c === 'WAV:SEQ?') return String(w.seq);
    if (c === 'WAV:PRE?') return `0,0,3072,1,1e-6,${-1e-6 * w.trig},0,0.01,0,128`;
    if (c === 'WAV:DATA?') return block(bytes);
    if (c === 'WAV:FRAM?') return block(Uint8Array.from([...enc.encode(`${w.seq},1\nCHAN1,0,0,${n},1,1e-6,${1e-6 * (w.star - 1 - w.trig)},0,0.01,0,128\n`), ...bytes]));
  }
  return c.endsWith('?') ? 'NAN' : null;
}
const FIXED: Record<string, string> = {
  '*IDN?': HANTEK, 'SYST:ERR?': '0,"No error"', 'SYST:CAP?': 'MODEL=2C72,FW=v0.1.0,CHAN=2,GEN=PIN,DATA=WAVE;ENV;FRAM;MEAS;SPEC', 'SYST:REM?': '0',
  'SOUR:FUNC?': 'SQU', 'SOUR:FREQ?': '1000', 'TRIG:STAT?': 'STOP',
};
function scope(screen: Scope['screen'], ids: SerialPortInfo = { usbVendorId: 0x1209, usbProductId: 1 }) {
  const m: Scope = { screen, sent: [], seq: 0, rem: false, caps: FIXED['SYST:CAP?'], wave: null, func: [0, 'NAN'] };
  const dev = fakePort((c): Answer => {
    m.sent.push(c);
    if (c === 'SYST:MODE?') return m.screen;
    if (c === 'SYST:CAP?') return m.caps;
    if (c === 'SYST:REM?') return m.rem ? '1' : '0';
    if (c.startsWith('SYST:REM ')) { m.rem = c.endsWith('ON'); return null; }
    if (c === 'DISP:DATA?') return new TextEncoder().encode(m.rem ? '#17message\n' : '#16traces\n');
    if (c.startsWith('SYST:MODE ')) { m.screen = c.endsWith('DMM') ? 'DMM' : 'SCOP'; return null; }
    if (c === 'SYST:DMM:RES?') return m.screen === 'DMM' ? `${m.func[0]},1.5,0,NAN,0,0,1,0,0,${++m.seq},0` : `${m.func[0]},NAN,1,NAN,0,0,-1,0,0,${m.seq},0`;
    if (c === 'FUNC?') return m.func[1];
    const wave = m.wave && capture(m.wave, c);
    if (wave !== undefined && wave !== null || (m.wave && c.startsWith('WAV:') && !c.includes('?'))) return wave ?? null;
    return c.includes('?') ? FIXED[c] ?? 'NAN' : null;
  });
  dev.port.getInfo = () => ids;
  return { m, dev };
}
// navigator.serial that records what the chooser was asked for. `granted`: what getPorts lists; `pick`: the user's choice.
const asked: unknown[] = [];
let granted: SerialPort[] = [], pick: SerialPort;
Object.defineProperty(navigator, 'serial', { configurable: true, value: {
  getPorts: async () => [...granted],
  requestPort: async (o: unknown) => { asked.push(o); if (!granted.includes(pick)) granted.push(pick); return pick; },
} });
const saved = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v) } });
const open = (mode: 'scope' | 'dmm' | 'gen' | 'bode') => { useDev.setState({ link: 'disconnected', mode, error: null, fwWarn: null }); return connect(); };
const modes = (m: Scope) => m.sent.filter((c) => c.startsWith('SYST:MODE '));

// --- which port: OpenOSC's without the checkbox; with it any, then the one that answered, without asking ------
{
  const other = fakePort(() => null); // a board that is no instrument, granted to this page earlier
  other.port.getInfo = () => ({ usbVendorId: 0x2341, usbProductId: 0x43 });
  const a = scope('SCOP');
  granted = [other.port];
  pick = a.dev.port;

  useDev.setState({ allPorts: true });
  await open('scope');
  assert.deepEqual([st().link, st().error, st().model, st().par], ['connected', null, '2Cx2', true]);
  assert.deepEqual(asked, [{}], 'every port is offered');
  assert.equal(other.written.length, 0, 'a port nobody identified is never opened unasked');
  await disconnect();
  granted = [other.port, scope('SCOP').dev.port]; // plugged in again: a new SerialPort (a fake opens once)
  await open('scope');
  assert.equal(st().link, 'connected');
  assert.equal(asked.length, 1, 'the port that answered is found again without the chooser');
  await disconnect();

  // Other USB IDs after a firmware update: not found, so the user is asked once more.
  const b = scope('SCOP', { usbVendorId: 0x1209, usbProductId: 0x7777 });
  granted = [other.port];
  pick = b.dev.port;
  await open('scope');
  assert.deepEqual([st().link, asked.length, other.written.length], ['connected', 2, 0]);
  await disconnect();

  // Without the checkbox the remembered port is left alone and the chooser lists OpenOSC's vendor only.
  useDev.setState({ allPorts: false });
  const unused = scope('SCOP', { usbVendorId: 0x1209, usbProductId: 0x7777 });
  granted = [unused.dev.port];
  pick = scope('SCOP').dev.port;
  await open('scope');
  assert.equal(unused.m.sent.length, 0);
  assert.deepEqual(asked.at(-1), { filters: [{ usbVendorId: 0x0483 }] });
  await disconnect();
}

// --- the screen at connect, the panel's own switches, and the scope's keys ----------------------------------
{
  useDev.setState({ allPorts: true });
  const links: string[] = [];
  const attach = (screen: Scope['screen']) => { const s = scope(screen); granted = []; pick = s.dev.port; return s; };
  const unsub = useDev.subscribe((s, p) => { if (s.link !== p.link) links.push(s.link); });

  const { m } = attach('DMM');
  await open('scope'); // the scope was left on its multimeter: the view follows it
  assert.deepEqual([st().mode, st().profile], ['dmm', 'XDM1041']);
  await until(() => st().reading?.v === 1.5, 'readings');
  links.length = 0;

  await setMode('scope');
  assert.deepEqual([m.screen, st().mode, st().profile], ['SCOP', 'scope', 'DS1052']);
  await setMode('gen'); // keeps the screen, so the scope goes on measuring
  assert.equal(m.screen, 'SCOP');
  await setMode('dmm');
  assert.deepEqual([m.screen, st().mode], ['DMM', 'dmm']);
  assert.deepEqual(modes(m), ['SYST:MODE SCOPe', 'SYST:MODE DMM']);
  await sleep(1800); // a poll of the screen passes: nothing to follow
  assert.equal(st().mode, 'dmm', 'the panel does not undo its own switch');

  startDmmLog();
  m.sent.length = 0;
  m.screen = 'SCOP'; // the Scope key
  await until(() => st().mode === 'scope', 'the view follows the key', 4000);
  assert.deepEqual([st().logging, st().profile, modes(m)], [false, 'DS1052', []], 'the log ends; the scope is told nothing');
  m.screen = 'GEN'; // the AWG key
  await until(() => st().mode === 'gen', 'and to the generator', 4000);
  m.screen = 'DMM';
  await until(() => st().profile === 'XDM1041', 'seen in the Generator view', 4000);
  assert.equal(st().mode, 'gen', 'which works over every screen and stays');
  assert.deepEqual(links, [], 'one session: never a reconnect');
  for (const c of ['SYST:PAR?', 'SYST:SET? "display.swap_channels"', 'ACQ:STAT?', 'WAV:VIEW? 1024', 'SOUR:ARB:SRAT?']) assert.ok(!m.sent.includes(c), `${c} is not for this firmware`);
  await disconnect();

  attach('GEN');
  await open('scope');
  assert.equal(st().mode, 'gen', 'left on the generator');
  await disconnect();
  attach('SCOP');
  await open('bode');
  assert.equal(st().mode, 'scope', 'no Bode here');
  await disconnect();
  unsub();
}

// --- SYST:REM for more frames: on with the scope view, off elsewhere; the header's button is the user's choice -------
{
  useDev.setState({ allPorts: true, fastScope: true });
  const attach = (caps: string) => { const s = scope('SCOP'); s.m.caps += caps; granted = []; pick = s.dev.port; return s.m; };
  const rems = (m: Scope) => m.sent.filter((c) => c.startsWith('SYST:REM '));

  const m = attach(',REM=1,TRIGREC=FIXED');
  await open('scope');
  assert.deepEqual([st().link, m.rem, st().remote], ['connected', true, true]);
  assert.equal(await (await screenshot())!.text(), 'traces', 'Remote is off for the picture');
  await until(() => m.rem, 'and on again');
  await setMode('dmm');
  assert.deepEqual([m.rem, st().remote], [false, false], 'the keys work in the other views');
  await Promise.all([setMode('scope'), setMode('dmm')]); // a second click while SYST:REM ON is on its way
  assert.deepEqual([m.rem, st().remote, st().mode], [false, false, 'dmm'], 'and after two quick clicks');
  await setRemote(true); // the user's own lock there
  await setMode('scope');
  await setMode('gen');
  assert.deepEqual([m.rem, st().fastScope], [true, true], 'stays, and is no choice for the scope');
  await setRemote(false);
  await setMode('scope');
  assert.equal(m.rem, true);
  await setRemote(false);
  await setMode('gen');
  await setMode('scope');
  assert.deepEqual([m.rem, st().fastScope], [false, false], 'turned off on the scope: not turned on again');
  await disconnect();
  const again = attach(',REM=1');
  await open('scope');
  assert.deepEqual(rems(again), [], 'nor after a new connection');
  await disconnect();

  useDev.setState({ fastScope: true });
  const old = attach('');
  await open('scope');
  assert.deepEqual(rems(old), [], 'a firmware that does not report it');
  await disconnect();
}

// --- captures: each drawn by its own x origin, the spectrum from a frame of its own, nothing held or let go --------
{
  useDev.setState({ allPorts: true, fastScope: false, fft: false, workspace: { scope: 'decoder' } }); // the Decoder: saved with another meter
  const { m, dev } = scope('SCOP');
  m.wave = { star: 1, stop: 3072, poin: 0, seq: 0, trig: 1536 };
  granted = [];
  pick = dev.port;
  const sent = m.sent, count = (c: string) => sent.filter((x) => x === c).length;
  await open('scope');
  await until(() => count('WAV:FRAM?') >= 8 && scopeData.frames.length === 1, 'frames, though the Decoder was the workspace saved');
  const shown = () => scopeData.frames[0], at = (f: Frame) => Math.round(-f.xorig / f.xinc) + f.win!.first; // the trigger's point in its capture
  const f = shown();
  assert.equal(count('WAV:DATA?'), 1, 'a trigger a few points off is no reason for a second read: only the first pass reads WAV:DATA?');
  assert.ok(JITTER.some((j) => at(f) === 1536 + j), 'the frame keeps its own x origin');
  const t = timeWindow(st().scope, f, null);
  assert.deepEqual([+(t.t0 * 1e6).toFixed(3), +(t.span * 1e6).toFixed(3)], [-500, 1000], 'and its trigger is in the middle of the screen');
  const seqs = new Set<number>();
  const unsub = setInterval(() => seqs.add(shown().seq), 1);
  await until(() => seqs.size >= 5, 'every capture is drawn');
  clearInterval(unsub);

  useDev.setState({ fft: true });
  await until(() => scopeData.fft !== null, 'a spectrum while the scope runs');
  const fft = scopeData.fft! as Frame & { clipped: boolean };
  assert.deepEqual([fft.volts.length, fft.clipped, +fft.volts[0].toFixed(2)], [f.win!.end - f.win!.first, false, 0.12]);
  assert.equal(count('WAV:DATA?'), 1, 'from one WAV:FRAM?: a WAV:DATA? after it would be of a later capture');
  await setMode('gen');
  assert.ok(!sent.includes('WAV:SNAP'), 'no WAV:SNAP: the next query would wait for a capture, 30 s at 1 s/div');
  await disconnect();
  useDev.setState({ fft: false, workspace: {} });
}

// --- the multimeter's function, as this firmware names it ---------------------------------------------------
{
  const { m, dev } = scope('DMM');
  m.func = [1, 'VOLT:AC']; // left on AC voltage
  granted = [];
  pick = dev.port;
  await open('dmm');
  await until(() => st().dmm.func === 'VAC' && st().reading?.v === 1.5, 'a reading of the function the scope is on');
  m.func = [8, 'MVOL:DC']; // its Mode key
  await until(() => st().dmm.func === 'MVDC' && st().reading?.v === 1.5, 'and of the one chosen on its keys', 4000);
  await disconnect();
}

// --- the cable: the scope is found again by its own IDs ------------------------------------------------------
{
  const a = scope('SCOP'), back = scope('SCOP');
  granted = [];
  pick = a.dev.port;
  await open('gen');
  granted = [];
  a.dev.drop();
  setTimeout(() => granted.push(back.dev.port), 200);
  await until(() => st().link === 'reconnecting', 'reconnecting');
  await until(() => st().link === 'connected', 'reconnected', 5000);
  assert.ok(back.m.sent.includes('*IDN?'));
  await disconnect();
}

passed('check-hantek');
