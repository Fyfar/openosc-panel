// What the connected device can do, learned once on connect: the only device knowledge outside src/caps/.
import type { Shape, TrigType } from '../device';
import { t } from '../i18n';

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

// Once per connect and reconnect, after *IDN?, before the panel opens.
export const learnCaps = (link: Link, idn: { fw: string } | null) => learnOpenosc(link, idn?.fw);

// Trigger types beyond Edge (TRIG:MODE and its settings).
export const qualTrig = (c: Caps) => c.scope.trigTypes.length > 1;

// A reason or note, translated where it is shown (the language can change while connected).
export type Msg = { text: string; values?: Record<string, string | number> };
export const msgText = (m: Msg | undefined) => (m ? t(m.text, m.values) : undefined);

// The features a device may lack, each with the reason shown on its disabled control.
export type Feature = 'ch2' | 'bode' | 'files' | 'cal' | 'qualTrig' | 'xy' | 'math' | 'arb' | 'shapes' | 'decoderSetup';

export type Caps = {
  board: string; // label only, never branched on
  firmware: string; // label only
  firmwareAsk: { title: Msg; body: Msg } | null; // older than the panel supports, or unreadable: the user decides before anything polls
  channels: 1 | 2;
  scope: {
    timebases: number[]; // s/div
    xyMaxTb: number; // s/div: the slowest timebase X-Y and MATH take
    vdivMv: number[]; // at the input, 1X
    probes: number[];
    depths: number[]; // ACQ:MDEP choices, the whole budget (two channels share it)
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
  gen: {
    maxHz: Record<Shape, number>; // 0: the shape doesn't exist
    minHz: number;
    duty: { min: number; max: number; step: number };
    level: 'dac' | 'amp' | 'fixed';
    fixedLabel: Msg | null;
    fixedNote: Msg | null;
    ack: boolean; // each generator command waits for *OPC?
    settleS: number; // extra time per Bode point
    halvesScope: boolean; // output on the capture's bus: the scope's top rate halves while it plays (DAC shapes, AWG)
    sineByAmp: boolean; // the sine's top frequency falls with amplitude (ampLimit/sineMaxAt tables)
    arb: { minPts: number; maxPts: number; maxRate: number } | null;
    arbNote: Msg | null;
  };
  dmm: {
    counts: number;
    prefix: boolean; // DMM: in front of the meter's profile commands
    nativeTc: boolean; // SYST:DMM:TEMP:TYPE
    valueText: boolean; // R and C with each value's own prefix
    loop: boolean; // CONF:LOOP
    warn: boolean; // SYST:DMM:CONT? WARN*
  };
  session: {
    oneSession: boolean; // a mode switch keeps the USB port (no re-enumeration)
    par: boolean; // SYST:PAR?
  };
  decoder: { setup: boolean; protocols: string[]; irRc: boolean };
  signal: boolean; // SYST:WIRE:RSSI?
  buzzer: boolean; // SYST:WIRE:BUZZ
  tone: boolean; // WAV:TONE?
  why: Partial<Record<Feature, Msg>>;
};
