// What the connected device can do, learned once on connect: the only device knowledge outside src/caps/.
import type { DmmFunc, Shape, TrigType } from '../device';
import { t } from '../i18n';

import { learnContract } from './contract';
import { learnOpenosc, OPENOSC_CONNECT, openoscCaps } from './openosc';

// Before any connect: the views show what a ZT703S on unknown firmware offers.
export const noDevice = () => openoscCaps('ZT703S', undefined);

// The connect screen's title and its firmware line.
export const connectTexts = OPENOSC_CONNECT;

// The link as the adapters use it (io's Link), so src/caps/ needs nothing from src/io/.
export type Link = {
  q(cmd: string): Promise<string>;
  texts(cmds: string[]): Promise<string[]>;
  identify(tries?: number): Promise<unknown>;
};

// Once per connect and reconnect, after *IDN?, before the panel opens. OpenOSC has its adapter; any other firmware
// is read by its SYST:CAP? line alone (COMMANDS.md).
export type Idn = { maker: string; model: string; serial: string; fw: string };
export const learnCaps = (link: Link, idn: Idn | null) =>
  (!idn || idn.maker.startsWith('OpenOSC') ? learnOpenosc(link, idn?.fw) : learnContract(link, idn));

export type Coupling = 'DC' | 'AC' | 'GND';
export type Slope = 'POS' | 'NEG' | 'RFAL'; // RFAL: both edges
type Span = { min: number; max: number; step: number };

// Trigger types beyond Edge (TRIG:MODE and its settings).
export const qualTrig = (c: Caps) => c.scope.trigTypes.length > 1;

// A reason or note, translated where it is shown (the language can change while connected).
export type Msg = { text: string; values?: Record<string, string | number> };
export const msgText = (m: Msg | undefined) => (m ? t(m.text, m.values) : undefined);

// The features a device may lack, each with the reason shown on its disabled control.
export type Feature = 'ch2' | 'bode' | 'files' | 'cal' | 'qualTrig' | 'xy' | 'math' | 'arb' | 'shapes' | 'decoderSetup';

// A part the caller only reaches once the device has it (its instrument is on): a missing one is a bug, not a limit.
export function need<K extends 'gen' | 'dmm' | 'decoder'>(c: Caps, k: K): NonNullable<Caps[K]> {
  const part = c[k];
  if (!part) throw new Error(`The device has no ${k}`);
  return part as NonNullable<Caps[K]>;
}

export type GenCaps = NonNullable<Caps['gen']>;

// A value by bands of an input: the first band's value whose bound holds, else `rest`.
export type Steps = { bands: [number, number][]; rest: number };

export type Caps = {
  board: string; // label only, never branched on
  firmware: string; // label only
  firmwareAsk: { title: Msg; body: Msg } | null; // older than the panel supports, or unreadable: the user decides before anything polls
  channels: 1 | 2;
  hasScope: boolean; // false: no oscilloscope, its tab is off
  scope: {
    timebases: number[]; // s/div
    xyMaxTb: number; // s/div: the slowest timebase X-Y and MATH take
    rollTb: number; // s/div: Roll (ACQ:ROLL on) from here; Infinity: the device has no Roll
    rollAnySweep: boolean; // Roll runs in every sweep; false: with Auto sweep and the Edge trigger only
    vdivMv: number[]; // at the input, 1X
    probes: number[]; // one entry: CHAN<n>:PROB is neither sent nor read
    coups: Coupling[]; // one entry: CHAN<n>:COUP is neither sent nor read
    slopes: Slope[];
    depths: number[]; // ACQ:MDEP choices, the whole budget (two channels share it); none: the device's own depth
    nrej: boolean; // TRIG:EDGE:NREJ
    force: boolean; // TFORce
    autoset: boolean; // AUToscale, then *OPC?
    hpos: boolean; // TRIG:POS: where the trigger sits in the record
    hoff: boolean; // TIM:OFFS
    fcnt: boolean; // CHAN<n>:FCNT?
    // The device keeps the record it sent for more reads of it: WAV:PRE?, WAV:DATA?, WAV:SEQ?, WAV:SNAP, WAV:ENV?,
    // with ACQ:SRAT?, ACQ:PROG? and ACQ:INT. false: WAV:FRAM? alone, each reply described by its own preamble.
    held: boolean;
    window: boolean; // WAV:STAR, WAV:STOP, WAV:POIN and WAV:POIN:MODE choose the points of WAV:FRAM?
    devMeas: boolean; // WAV:MEAS? SCR
    trigTypes: Exclude<TrigType, 'VID'>[];
    interleave: boolean;
    interleaveNote: Msg;
    frames: boolean; // WAV:FRAM? both channels from one capture, WAV:POIN:MODE PEAK, WAV:MEAS?, MMEM
    preview: boolean; // WAV:VIEW?
    grouped: boolean; // ACQ:STAT? / ACQ:SETT?
    mean: boolean; // WAV:POIN:MODE MEAN, DISP:CONT REDUCTION
    view: boolean; // DISP:CONT? POSITION<n>
    swap: boolean; // SYST:SET? "display.swap_channels"
    calibration: boolean;
  };
  // null: the device has no such part; its instrument is off and nothing about it is sent or checked.
  gen: {
    maxHz: Record<Shape, number>; // 0: the shape doesn't exist
    minHz: number;
    minHzOf: Partial<Record<Shape, number>> | null; // a shape's own lowest frequency, where it isn't `minHz`
    duty: Span | null; // null: the duty cycle can't be set
    // dac: DAC level profiles and codes. amp: SOUR:VOLT in volts, capped by shape and frequency (ampMax).
    // vpp: SOUR:VOLT in volts peak to peak within `vpp`. fixed: none.
    level: 'dac' | 'amp' | 'vpp' | 'fixed';
    vpp: Span | null;
    offset: Span | null; // SOUR:VOLT:OFFS
    startup: boolean; // OUTP:STAR
    fixedLabel: Msg | null;
    fixedNote: Msg | null;
    ack: boolean; // each generator command waits for *OPC?
    settleS: number; // extra time per Bode point
    halvesScope: boolean; // output on the capture's bus: the scope's top rate halves while it plays (DAC shapes, AWG)
    sineByAmp: Steps | null; // the sine's top Hz by amplitude: [V, Hz] at or under that V
    ampMax: { shapes: Partial<Record<string, Steps>>; rest: number } | null; // 'amp' level: the top V, [Hz, V] under that Hz
    dacTopV: number | null; // 'dac' level: the output at code 4095, unloaded
    arb: { minPts: number; maxPts: number; maxRate: number } | null;
    arbNote: Msg | null;
  } | null;
  dmm: {
    funcs: DmmFunc[]; // the functions offered
    counts: number;
    ranges: boolean; // SYST:DMM:RANG:LIST?, AUTO, RANGe
    hold: boolean; // SYST:DMM:HOLD
    rel: boolean; // SYST:DMM:REL
    // The meter's settings beyond those: FUNC?, FUNC2, SYST:DMM:HOLD:MODE, SYST:DMM:TEMP:*. false: the function is
    // the reading's (SYST:DMM:RES? field 0) and nothing else is asked.
    setup: boolean;
    prefix: boolean; // DMM: in front of the meter's profile commands
    nativeTc: boolean; // SYST:DMM:TEMP:TYPE
    valueText: boolean; // R and C with each value's own prefix
    loop: boolean; // CONF:LOOP
    warn: boolean; // SYST:DMM:CONT? WARN*
  } | null;
  session: {
    oneSession: boolean; // a mode switch keeps the USB port (no re-enumeration)
    par: boolean; // SYST:PAR?
    // How the session reaches the scope and the multimeter. profiles: *IDN? names the one served (DS1052, XDM1041).
    // modes: SYST:MODE selects it and SYST:MODE? names it. both: served at once, nothing to select.
    instruments: 'profiles' | 'modes' | 'both';
  };
  // SYST:REM. keys: it locks the device's keys, the user's choice. scope: the panel also turns it on while it shows
  // the scope and off elsewhere. null: none.
  remote: 'keys' | 'scope' | null;
  screenshot: boolean; // DISP:DATA?
  generic: boolean; // read from SYST:CAP? alone: no OpenOSC texts on screen
  decoder: { setup: boolean; protocols: string[]; irRc: boolean } | null;
  files: boolean; // MMEM: the meter's own files
  signal: boolean; // SYST:WIRE:RSSI?
  buzzer: boolean; // SYST:WIRE:BUZZ
  tone: boolean; // WAV:TONE?
  why: Partial<Record<Feature, Msg>>;
};
