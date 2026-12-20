// Features made of other capabilities: each is on when its parts are, else off with the reason naming the missing
// part (the adapter's own text for that part when it has one).
import { N_ } from '../i18n';
import type { Mode } from '../device';
import type { Caps, Msg } from '.';

type Derived = 'xy' | 'math' | 'bode';

export const twoInputs = (c: Caps): Msg | null => (c.channels === 2 ? null : c.why.ch2 ?? { text: N_('Needs two inputs') });
// Both channels from one capture (WAV:FRAM?): X-Y and MATH pair samples taken at the same instant.
const oneCapture = (c: Caps, own: Msg | undefined): Msg | null =>
  c.scope.frames ? null : own ?? { text: N_('Needs both channels from one capture (WAV:FRAM?)') };

// An instrument is there when its part is: why its tab is off, or null.
export function modeOff(c: Caps, m: Mode): Msg | null {
  if (m === 'dmm') return c.dmm ? null : { text: N_('This device has no multimeter') };
  if (m === 'gen') return c.gen ? null : { text: N_('This device has no signal generator') };
  if (m === 'scope') return c.hasScope ? null : { text: N_('This device has no oscilloscope') };
  return derivedOff(c).bode;
}

export function derivedOff(c: Caps): Record<Derived, Msg | null> {
  const sine = !!c.gen?.maxHz.SIN;
  return {
    xy: twoInputs(c) ?? oneCapture(c, c.why.xy),
    math: twoInputs(c) ?? oneCapture(c, c.why.math),
    bode: bodeOff(c, sine),
  };
}

// Bode reads the record a point was taken in again and again (WAV:DATA?, WAV:TONE?): the device has to keep it.
function bodeOff(c: Caps, sine: boolean): Msg | null {
  if (!c.hasScope || !c.scope.held) return { text: N_('Bode is not available on this device') };
  return c.channels === 2 && sine ? null : c.why.bode ?? { text: !sine ? N_('Bode needs a sine generator') : N_('Bode needs two inputs') };
}
