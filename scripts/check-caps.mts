// Self-check for the device capability record (src/caps/). Run: `npm run check`.
import { assert, passed } from './assert.mts';
import { nums, parseCaps, text, words } from '../src/caps/fields.ts';

// --- SYST:CAP? parser: the OpenOSC 0.23 line and hantek2xx2-fw's (its docs/scpi.md "Capabilities")
{
  const openosc = parseCaps('MODEL=ZT703S,FW=0.23.31,CHAN=2,REC=524288,GEN=DAC,DMM=25000,INTL=SEL,PAR=1,UPL=1,INST=1,DATA=WAVE;ENV;VIEW;MEAS;SPEC;BODE;DEC;CONT;MENU;LOOKS;BODECTL;TONE,CAL=ZERO;GAIN;INT');
  assert.equal(text(openosc, 'MODEL'), 'ZT703S');
  assert.deepEqual(nums(openosc, 'CHAN'), [2]);
  assert.deepEqual(words(openosc, 'DATA', ['TONE', 'FRAM', 'DEC'] as const), ['DEC', 'TONE'], 'DATA: the known kinds, in reply order');
  assert.deepEqual(words(openosc, 'CAL', ['ZERO', 'GAIN'] as const), ['ZERO', 'GAIN'], 'an unknown value (INT) dropped');
  assert.equal(openosc.TIMEBASE, undefined, 'absent field');

  const hantek = parseCaps('MODEL=2C72,FW=v0.1.0-12-g4a513f1,CHAN=2,GEN=PIN,DATA=WAVE;ENV;FRAM;MEAS,CODES=25,TIMEBASE=5e-9..500,VDIV=0.01;0.02;0.05;0.1;0.2;0.5;1;2;5;10,PROBE=1;10;100;1000,COUP=DC;AC;GND,BWL=20M,SLOPE=POS;NEG;RFAL,ROLL=MODE;0.1,REM=1,TRIGREC=FIXED');
  assert.equal(text(hantek, 'FW'), 'v0.1.0-12-g4a513f1');
  const tb = nums(hantek, 'TIMEBASE');
  assert.deepEqual([tb[0], tb[1], tb[2], tb.at(-2), tb.at(-1), tb.length], [5e-9, 1e-8, 2e-8, 200, 500, 34], `TIMEBASE 5 ns..500 s in 1-2-5 steps: ${tb}`);
  assert.deepEqual(nums(hantek, 'VDIV'), [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10]);
  assert.deepEqual(nums(hantek, 'PROBE'), [1, 10, 100, 1000]);
  assert.deepEqual(words(hantek, 'SLOPE', ['POS', 'NEG'] as const), ['POS', 'NEG'], 'RFAL dropped: not a slope this panel knows');
  assert.deepEqual([words(hantek, 'ROLL', ['MODE'] as const), nums(hantek, 'ROLL')], [['MODE'], [0.1]], 'ROLL: own mode, from 0.1 s/div');
  assert.deepEqual(text(hantek, 'TRIGREC'), 'FIXED');
  assert.deepEqual(nums(hantek, 'BWL'), [], '20M is no number');

  assert.deepEqual(parseCaps(''), {}, 'empty reply');
  assert.deepEqual(parseCaps('NAN'), {}, 'no fields');
  assert.deepEqual(parseCaps('MODEL=X,FUTURE=1;2,=3,CHAN=,VDIV=1;;2'), { MODEL: ['X'], VDIV: ['1', '2'] }, 'unknown key, no key, empty value, empty item dropped');
  assert.deepEqual(nums(parseCaps('TIMEBASE=2e-3..1e-3'), 'TIMEBASE'), [], 'a range backwards gives nothing');
  assert.deepEqual(nums(parseCaps('TIMEBASE=1e-3..1e-3'), 'TIMEBASE'), [1e-3], 'one step');
  assert.deepEqual(nums(parseCaps('VDIV=5;1;x;1'), 'VDIV'), [1, 5], 'sorted, unique, non-numbers dropped');
}

passed('check-caps');
