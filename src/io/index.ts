// Device I/O entry point for the views: connection + profile-switch state machine, the store →
// SCPI sync subscription, and system commands. Instruments live in ./dmm ./scope ./gen ./bode,
// shared plumbing (link, ctl, remote, loop control) in ./core. Timings measured on a real ZT703S
// are cited inline.
import { fwHas, PROFILE_OF, RECONNECT_MS, type Mode, type Profile } from '../device';
import { matches, sleep, VID, wsTransport } from '../link';
import { useDev, type State } from '../store';
import { applying, ctl, current, errText, fail, get, type Key, lastSent, link, localAt, now, on, runLoop, set, stopLoop } from './core';
import { dmmLoop, flushDmm, stopDmmLog } from './dmm';
import { filesIdle } from './files';
import { flushGen, readGen } from './gen';
import { flushScope, forgetWav, scopeLoop } from './scope';

export { download } from './core';
export { atLimit, clearDmmData, dmmRec, exportDmmLog, liveReading, liveTrig, logMatches, setDmmFunc, setThermocouple, setTrig, shownFunc, startDmmLog, stopDmmLog } from './dmm';
export { discardSaved, restoreSaved } from './saved';
export { exportScopeCsv, scopeAuto, scopeData, scopeForce, scopeRun, scopeSingle, scopeStop } from './scope';
export { bodeStop, bodeSweep } from './bode';
export { downloadFile, FOLDERS, listFolder, type DeviceFile, type Folder } from './files';

// ---------------------------------------------------------------- sync: store edits → SCPI
const timers: Partial<Record<Key, ReturnType<typeof setTimeout>>> = {};
const FLUSH: { [K in Key]: (a: State[K], b: State[K]) => Promise<void> } = { scope: flushScope, dmm: flushDmm, gen: flushGen };

useDev.subscribe((s, prev) => {
  if (applying || s.link !== 'connected') return;
  for (const k of ['scope', 'dmm', 'gen'] as const) {
    if (s[k] === prev[k]) continue;
    localAt[k] = now();
    timers[k] ??= setTimeout(() => void flush(k), 60); // coalesce slider drags
  }
});

// Diffs against what was last sent (read at flush time, so edits within 60 ms collapse). One flush per
// slice at a time: edits made while it waits behind a frame read go out together afterwards, rather than
// one queued batch per 60 ms, each restarting the device's capture.
const flushing: Partial<Record<Key, boolean>> = {};
const again: Partial<Record<Key, boolean>> = {};
async function flush<K extends Key>(k: K) {
  timers[k] = undefined;
  if (flushing[k]) { again[k] = true; return; }
  flushing[k] = true;
  try {
    do {
      again[k] = false;
      const cur = get()[k];
      const prev = (lastSent[k] ?? cur) as State[K];
      lastSent[k] = cur as never;
      await FLUSH[k](prev, cur);
    } while (again[k]);
  } finally {
    flushing[k] = false;
  }
}

// Nothing reads the meter once the link leaves 'connected' (profile switch, disconnect, lost cable):
// a log stops there and keeps its data. The Files dialog exists only while connected: left set, it would
// keep the next session's loop from starting (startLoop).
useDev.subscribe((s, prev) => {
  if (s.files && s.link !== 'connected') set({ files: false });
  if (prev.link === 'connected' && s.link !== 'connected') stopDmmLog();
});

// ---------------------------------------------------------------- connection + profile switch
let switching = false;
let expectClose = false;
// Bumped by Disconnect. A reconnect or profile switch in progress checks it after each wait and gives up
// quietly: the panel never brings back a device the user disconnected.
let session = 0;
let skipGranted = false;

// probe: a profile switch keeps the board, so it skips the board probe.
async function openPort(port: SerialPort, probe = true) {
  await openWith(() => link.open(port), probe);
}

async function openWith(open: () => Promise<void>, probe = true) {
  link.onClose = null;
  await open();
  const idn = await link.identify();
  if (!idn) { await link.close(); throw new Error('No OpenOSC reply to *IDN?'); }
  link.onClose = onLinkClosed;
  const [, model, serial, fw] = idn.split(',');
  set({ idn: { model, serial, fw }, profile: model === 'XDM1041' ? 'XDM1041' : 'DS1052' });
  if (probe) await probeBoard();
}

// *IDN? names only the emulated instrument. SOUR:VOLT (module amplitude) exists on the ZT706S
// only; the ZT703S answers -241 "Hardware missing". Generator commands work in both profiles.
async function probeBoard() {
  const [, err] = await link.texts(['*CLS', 'SOUR:VOLT?', 'SYST:ERR?']).catch(() => ['', '-241']); // one reply per query
  set({ model: err.startsWith('-241') ? 'ZT703S' : 'ZT706S' });
}

// Below FW.min or an unreadable version: the user decides before anything polls the meter.
let fwAnswer: ((ok: boolean) => void) | null = null;
function askFw(fw: string | undefined): Promise<boolean> {
  if (fwHas(fw, 'min')) return Promise.resolve(true);
  set({ fwWarn: fw ?? '' });
  return new Promise((resolve) => { fwAnswer = resolve; });
}

export function answerFw(ok: boolean) {
  const resolve = fwAnswer;
  fwAnswer = null;
  set({ fwWarn: null });
  resolve?.(ok);
}

function onLinkClosed() {
  answerFw(false); // a cable pulled while the firmware dialog is open: that connect never starts
  if (switching) return;
  if (!expectClose && get().link === 'connected' && link.kind === 'usb') return void reconnect();
  void stopLoop();
  set({ link: 'disconnected' });
  if (!expectClose) fail('Device disconnected (cable, hub or reboot).');
  expectClose = false;
}

// A remembered port that opens but stays silent takes ~15 s to give up on. By then the click's
// user activation (~5 s) is gone and requestPort() would throw, so ask for a second click.
async function pickPort() {
  const granted = skipGranted ? undefined : (await navigator.serial!.getPorts()).find(matches);
  if (granted) {
    try { await openPort(granted); return; } catch (e) {
      if (navigator.userActivation && !navigator.userActivation.isActive) {
        skipGranted = true;
        throw new Error(`the remembered port did not answer (${errText(e)}). Click Connect again to pick a port`, { cause: e });
      }
    }
  }
  await openPort(await navigator.serial!.requestPort({ filters: [{ usbVendorId: VID }] }));
}

// The Wireless Module's SCPI WebSocket. Served over http (from the module itself) the default is the page's
// host; an https page may only open wss://, through a TLS proxy in front of the module. VITE_WIFI_SCPI_URL
// sets the default at build time; the URL typed on the connect screen is remembered.
const WIFI_KEY = 'openosc.wifiUrl';
export function wifiUrl() {
  let saved: string | null = null;
  try { saved = localStorage.getItem(WIFI_KEY); } catch { /* default */ }
  return saved || import.meta.env.VITE_WIFI_SCPI_URL || (location.protocol === 'http:' ? `ws://${location.hostname}:5026/scpi` : '');
}

export async function connect(kind: 'usb' | 'wifi' = 'usb', url?: string) {
  if (kind === 'usb' && !navigator.serial) return fail('Web Serial is not available in this browser. Use Chrome, Edge or Firefox 151+.');
  set({ link: 'connecting', error: null });
  try {
    if (kind === 'wifi') {
      const to = url || wifiUrl();
      try { localStorage.setItem(WIFI_KEY, to); } catch { /* not remembered */ }
      await openWith(async () => link.openTransport(await wsTransport(to)));
    } else await pickPort();
    skipGranted = false;
    if (!(await askFw(get().idn?.fw))) return await closeUnused();
    await afterOpen();
  } catch (e) {
    if (kind === 'wifi') { link.onClose = null; await link.close(); }
    set({ link: 'disconnected' });
    const m = errText(e);
    if (/No port selected/i.test(m)) return;
    if (kind === 'wifi') return fail(`Connect failed: ${m}.`);
    fail(skipGranted ? `Connect failed: ${m}.` : `Connect failed: ${m}. On Linux add yourself to the dialout group; check Settings → Files & USB on the device.`);
  }
}

// The port answered *IDN?: connect() and a reconnect go on alike. The view follows the profile unless it
// works in both (Generator).
async function afterOpen() {
  const remoteOn = on(await link.q('SYST:REM?').catch(() => '0'));
  const { profile, mode } = get();
  const fits = PROFILE_OF[mode] === null || PROFILE_OF[mode] === profile;
  set({ remote: remoteOn, link: 'connected', mode: fits ? mode : profile === 'XDM1041' ? 'dmm' : 'scope' });
  // After the loop's first batch, where the scope holds a frame: its 9 queries took 4 ms there, ~380 ms
  // before it (ZT703S, 0.21.19). The view shows the defaults meanwhile.
  startLoop();
  void readGen(true);
}

// Closed by the device while connected (a mode switch on its keys, a reboot): wait for the same device
// (same serial) to come back. Another granted meter is never taken over.
async function reconnect() {
  const mine = session, gone = () => session !== mine;
  switching = true; // closes on the way are this function's to handle
  set({ link: 'reconnecting' });
  const old = link.port, serial = get().idn?.serial;
  try {
    await stopLoop();
    await link.close();
    await reopen(old, RECONNECT_MS, true, gone, () => get().idn?.serial === serial);
    if (gone()) return await link.close();
    // A reboot may bring other firmware: the same check as connect(), its dialog on the connect screen.
    if (!fwHas(get().idn?.fw, 'min')) {
      set({ link: 'connecting' });
      if (!(await askFw(get().idn?.fw)) || gone()) {
        await link.close();
        set({ link: 'disconnected' });
        return;
      }
    }
    await afterOpen();
  } catch {
    if (gone()) return;
    set({ link: 'disconnected' });
    fail('Device disconnected (cable, hub or reboot).');
  } finally {
    switching = false;
  }
}

// A profile change re-enumerates USB: the old port goes and the device returns as a new SerialPort.
// `fits`: the opened port is the device wanted; one that isn't is closed and skipped.
async function reopen(old: SerialPort | null, ms: number, probe: boolean, gone: () => boolean, fits = () => true) {
  const skip = new Set([old]);
  for (const end = now() + ms; now() < end && !gone();) {
    const p = (await navigator.serial!.getPorts()).find((x) => !skip.has(x) && matches(x));
    if (!p) { await sleep(30); continue; }
    skip.add(p);
    if (!(await openRetrying(p, probe, ms, gone))) continue;
    if (fits()) return;
    await link.close();
  }
  throw new Error(gone() ? 'disconnected' : 'device did not come back');
}

// A port that has just appeared can refuse to open for a moment: retry it until `ms` has passed.
async function openRetrying(p: SerialPort, probe: boolean, ms: number, gone: () => boolean) {
  for (const end = now() + ms; !gone();) {
    try {
      await openPort(p, probe);
      return true;
    } catch {
      if (now() > end) return false;
      await sleep(50);
    }
  }
  return false;
}

// Declined at the firmware dialog. A lost cable already closed the link (and toasted): setting
// expectClose then would swallow the next real disconnect's toast.
async function closeUnused() {
  if (!link.closed) { expectClose = true; await link.close(); }
  set({ link: 'disconnected' });
}

export async function disconnect() {
  session++;
  await stopLoop();
  expectClose = true;
  await link.close();
  // Its onLinkClosed has run by now (close waits for the read loop); during a switch or reconnect it
  // returned early, so this flag would swallow the next real cable pull's toast.
  expectClose = false;
  set({ link: 'disconnected' });
}

async function switchProfile(want: Profile) {
  const mine = session, gone = () => session !== mine;
  switching = true;
  set({ link: 'switching' });
  const old = link.port;
  try {
    // The reply is lost: the port drops ~0.12 s later and returns as a new SerialPort ~0.6 s after.
    await link.run([`SYST:MODE ${want === 'DS1052' ? 'SCOPe' : 'DMM'}`]);
    if (link.kind === 'wifi') {
      await waitProfile(want, gone);
      if (gone()) return await link.close();
      set({ link: 'connected' });
      return;
    }
    for (const end = now() + 5000; !link.closed && now() < end && !gone();) await sleep(10);
    await link.close();
    await reopen(old, 10000, false, gone);
    if (gone()) return await link.close();
    set({ link: 'connected' });
  } catch (e) {
    if (gone()) return;
    if (!link.closed) await link.close(); // Wi-Fi: the session is still open
    set({ link: 'disconnected' });
    fail(`Mode switch failed: ${errText(e)}. Reconnect.`);
  } finally {
    switching = false;
  }
}

// Over Wi-Fi the session outlives the instrument's USB re-enumeration: wait for *IDN? to name the new profile.
async function waitProfile(want: Profile, gone: () => boolean) {
  for (const end = now() + 10000; !link.closed && !gone() && now() < end; await sleep(80)) {
    const [, model, serial, fw] = (await link.identify(1))?.split(',') ?? [];
    if (model === want) { set({ idn: { model, serial, fw }, profile: want }); return; }
  }
  if (!gone()) throw new Error(link.closed ? 'wireless connection dropped' : 'instrument did not switch profile');
}

export async function setMode(m: Mode) {
  if (get().link === 'switching' || get().link === 'reconnecting' || get().bode.running) return;
  set({ mode: m });
  const id = await stopLoop(); // the scope loop releases its held frame on exit
  if (get().link !== 'connected' || !current(id)) return;
  const want = PROFILE_OF[m];
  if (want && want !== get().profile) await switchProfile(want);
  if (current(id) && get().link === 'connected') {
    if (m === 'gen') await readGen(true);
    startLoop();
  }
}

// One loop at a time, chosen by mode + profile; the generator view runs one only for a DMM log or an
// armed trigger (it keeps the meter profile if opened from it), the Bode view none.
function startLoop() {
  const { mode, profile, logging, armed, files } = get();
  if (files) return; // the Files dialog owns the link until closeFiles()
  if ((mode === 'dmm' || (mode === 'gen' && (logging || armed))) && profile === 'XDM1041') runLoop('dmm', dmmLoop);
  else if (mode === 'scope' && profile === 'DS1052') runLoop('scope', scopeLoop);
  else set({ stats: `${link.via} · ${profile} profile · idle` });
}

// ---------------------------------------------------------------- system
// The Files dialog: no live updates while it is open (owner's choice), so file reads never meet a
// frame stream holding the transfer stage (MMEM:DATA? -200).
export async function openFiles() {
  set({ files: true });
  await stopLoop(); // the scope loop releases its held frame on exit
}

// A listing pages on after Close: the loop waits for every file read before it uses the link again.
export async function closeFiles() {
  set({ files: false });
  await filesIdle();
  if (get().link === 'connected' && !get().files) startLoop();
}

export async function setRemote(v: boolean) {
  if (!(await ctl([`SYST:REM ${v ? 'ON' : 'OFF'}`]))) return;
  const r = await link.q('SYST:REM?').catch(() => null);
  if (r !== null) set({ remote: on(r) });
}

export async function screenshot(): Promise<Blob | null> {
  try {
    const [r] = await link.run(['DISP:DATA?'], 10000);
    if (!r.bin) { fail(`Screenshot: ${r.text}`); return null; }
    return new Blob([r.bin as BlobPart], { type: 'image/bmp' });
  } catch (e) {
    fail(`Screenshot failed: ${errText(e)}`);
    return null;
  }
}

const clog = (...l: string[]) => set({ consoleLog: [...get().consoleLog, ...l].slice(-500) });

export async function consoleSend(cmd: string) {
  clog(`> ${cmd}`);
  // It may move WAV:SOUR/STAR/STOP/POIN under the frame reads: forgotten before the next batch runs.
  const run = (lines: string[], timeout?: number) => link.tx(async (r) => {
    try { return await r(lines, timeout); } finally { forgetWav(); }
  });
  try {
    if (cmd.includes('?')) {
      const [r] = await run([cmd], 10000);
      clog(r.text ?? `<${r.bin!.length}-byte block>`);
    } else {
      const [e] = await run([cmd, 'SYST:ERR?']);
      if (!e.text?.startsWith('0,')) clog(e.text ?? '');
    }
  } catch (e) {
    clog(`<${errText(e)}>`);
  }
}

export async function deviceInfo() {
  set({ console: true });
  for (const c of ['*IDN?', 'SYST:MODE?', 'SYST:REM?', 'SYST:CLOC:MODE?', 'SYST:PERF?', 'SYST:MEM?', 'SYST:CAL:FACT?', 'SYST:ERR?']) await consoleSend(c);
}
