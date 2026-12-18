// Features made of other capabilities: each is on when its parts are, else off with the reason naming the missing
// part (the adapter's own text for that part when it has one).
import { N_ } from '../i18n';
import type { Caps, Msg } from '.';

type Derived = 'xy' | 'math' | 'bode' | 'servo';
const SERVO_HZ = 50, SERVO_DUTY_STEP = 0.5; // %: 100 µs of a 20 ms period, 11 positions over 1–2 ms

const twoInputs = (c: Caps): Msg | null => (c.channels === 2 ? null : c.why.ch2 ?? { text: N_('Needs two inputs') });
// Both channels from one capture (WAV:FRAM?): X-Y and MATH pair samples taken at the same instant.
const oneCapture = (c: Caps, own: Msg | undefined): Msg | null =>
  c.scope.frames ? null : own ?? { text: N_('Needs both channels from one capture (WAV:FRAM?)') };

export function derivedOff(c: Caps): Record<Derived, Msg | null> {
  const sine = c.gen.maxHz.SIN > 0, square = c.gen.maxHz.SQU >= SERVO_HZ && c.gen.minHz <= SERVO_HZ;
  return {
    xy: twoInputs(c) ?? oneCapture(c, c.why.xy),
    math: twoInputs(c) ?? oneCapture(c, c.why.math),
    bode: c.channels === 2 && sine ? null : c.why.bode ?? { text: !sine ? N_('Bode needs a sine generator') : N_('Bode needs two inputs') },
    servo: square && c.gen.duty.step <= SERVO_DUTY_STEP ? null : { text: N_('The servo tester needs a 50 Hz square with duty steps of 0.5 % or finer') },
  };
}
