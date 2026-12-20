// Which serial port to open. OpenOSC has USB IDs of its own. Other firmware may not have settled on any
// (hantek2xx2-fw runs on a pid.codes test number), so with "Show all serial ports" the user picks the port, *IDN?
// says what it is (Link.identify), and the IDs of a port that answered are remembered, to find it without asking.
import { VID, matches } from '../link';

const KEY = 'openosc-panel.port';

const idsOf = (p: SerialPort) => {
  const { usbVendorId: vid, usbProductId: pid } = p.getInfo();
  return vid === undefined || pid === undefined ? null : `${vid}:${pid}`; // null: not a USB port
};

// The same kind of device: a port that comes back after a re-enumeration may be a new SerialPort object.
export const alike = (a: SerialPort, b: SerialPort | null) => a === b || (b !== null && idsOf(a) !== null && idsOf(a) === idsOf(b));

// Storage can be blocked: then the port is asked for every time.
export function rememberPort(p: SerialPort) {
  const ids = idsOf(p);
  try { if (ids) localStorage.setItem(KEY, ids); } catch { /* not remembered */ }
}

function remembered(): string | null {
  try { return localStorage.getItem(KEY); } catch { return null; }
}

// A port the user already granted that is worth opening without asking. Never any granted port: opening one
// can reset the board behind it.
export async function knownPort(all: boolean): Promise<SerialPort | undefined> {
  const ids = all ? remembered() : null;
  return (await navigator.serial!.getPorts()).find((p) => (all ? ids !== null && idsOf(p) === ids : matches(p)));
}

export const choosePort = (all: boolean) => navigator.serial!.requestPort(all ? {} : { filters: [{ usbVendorId: VID }] });

// How often to ask *IDN?: an OpenOSC meter may need its time after enumeration; on any other port the answer may
// never come, and each try takes ~1.4 s.
export const identifyTries = (p: SerialPort) => (matches(p) ? 10 : 4);
