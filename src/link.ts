// SCPI over Web Serial, ported from openosc-probe (verified on ZT703S / OpenOSC 0.21.4).
// The firmware answers one command at a time from a 256-byte reply buffer, so everything
// goes through one FIFO chain. Replies are text lines or IEEE 488.2 `#<n><len>` blocks.

const enc = new TextEncoder();
const dec = new TextDecoder();
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const IN_FLIGHT = 4; // the firmware parser's queue (scpi/parser.cpp)

export const VID = 0x0483;
const PID = 0x572a;

// The panel never touches firmware (owner rule): nothing reaches MMEMory:UPLoad (image upload) or
// SYSTem:RECovery (restart into Recovery, install). Headers resolve as the firmware parser builds them
// (scpi/parser.cpp decode): after `;`, a header without a leading ':' continues the previous one's path.
const BLOCKED = [['MMEMory', 'UPLoad'], ['SYSTem', 'RECovery']];

// One SCPI word (scpi/header.cpp): any length from the short form (the capitals) to the long one, any case.
function isWord(actual: string, pattern: string) {
  const short = pattern.replace(/[a-z]+$/, '').length;
  return actual.length >= short && actual.length <= pattern.length && pattern.toUpperCase().startsWith(actual.toUpperCase());
}

// ponytail: an unterminated quote splits as if closed, so it can only over-block, never let one through.
const commandsOf = (line: string) => line.match(/(?:"[^"]*"|'[^']*'|[^;"'])+/g) ?? [];

// The parser drops every \r outside quotes (scpi/parser.cpp feed): `SYST:\rREC` runs SYST:REC.
export function blockedHeader(line: string): boolean {
  for (const text of line.replace(/\r/g, '').split('\n')) {
    let path = '';
    for (const part of commandsOf(text)) {
      const command = part.trim();
      const root = command.startsWith(':');
      const own = command.slice(root ? 1 : 0).split(/[ \t]/, 1)[0].replace(/\?$/, '');
      if (own.startsWith('*')) continue; // common commands neither use nor set the path
      const header = (root ? '' : path) + own;
      path = header.slice(0, header.lastIndexOf(':') + 1);
      const [a = '', b = ''] = header.split(':');
      if (BLOCKED.some(([p, q]) => isWord(a, p) && isWord(b, q))) return true;
    }
  }
  return false;
}

type Reply = { text?: string; bin?: Uint8Array };

// A byte pipe to the instrument: the USB serial port, or the Wireless Module's WebSocket.
type Transport = {
  kind: 'usb' | 'wifi';
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close: () => Promise<void> | void;
};
export type Run = (lines: string[], timeout?: number) => Promise<Reply[]>;

export class Link {
  port: SerialPort | null = null;
  transport: Transport | null = null;
  closed = true;
  private buf = new Uint8Array(1 << 20);
  private head = 0;
  private tail = 0;
  private waiter: (() => void) | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  onClose: (() => void) | null = null;
  private pumpDone: Promise<void> = Promise.resolve();

  get kind() { return this.transport?.kind ?? 'usb'; }
  get via() { return this.kind === 'wifi' ? 'Wi-Fi' : 'CDC'; } // the status bar's transport label

  async open(port: SerialPort) {
    // Baud is ignored by the device. Never touch DTR: a DTR change resets the SCPI session.
    await port.open({ baudRate: 115200, bufferSize: 65536 });
    this.port = port;
    this.attach({ kind: 'usb', readable: port.readable!, writable: port.writable!, close: () => port.close() });
  }

  openTransport(t: Transport) {
    this.port = null;
    this.attach(t);
  }

  private attach(t: Transport) {
    this.transport = t;
    this.writer = t.writable.getWriter();
    this.head = this.tail = 0;
    this.closed = false;
    this.pumpDone = this.pump(t.readable);
  }

  private async pump(readable: ReadableStream<Uint8Array>) {
    const r = (this.reader = readable.getReader());
    try {
      for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        this.push(value);
      }
    } catch {
      /* device lost (mode switch, unplug): handled by onClose */
    } finally {
      this.closed = true;
      try { r.releaseLock(); } catch { /* already released */ }
      this.waiter?.();
      this.onClose?.();
    }
  }

  push(chunk: Uint8Array) {
    if (this.tail + chunk.length > this.buf.length) {
      this.buf.copyWithin(0, this.head, this.tail);
      this.tail -= this.head;
      this.head = 0;
      if (this.tail + chunk.length > this.buf.length) {
        const b = new Uint8Array(Math.max(this.buf.length * 2, this.tail + chunk.length));
        b.set(this.buf.subarray(0, this.tail));
        this.buf = b;
      }
    }
    this.buf.set(chunk, this.tail);
    this.tail += chunk.length;
    this.waiter?.();
  }

  take(): Reply | null {
    const b = this.buf, h = this.head, n = this.tail - h;
    if (n <= 0) return null;
    if (b[h] === 0x23) {
      if (n < 2) return null;
      const d = b[h + 1] - 48;
      if (n < 2 + d) return null;
      const len = +dec.decode(b.subarray(h + 2, h + 2 + d)), end = h + 2 + d + len;
      if (this.tail < end + 1) return null;
      this.head = end + 1;
      return { bin: b.slice(h + 2 + d, end) };
    }
    const i = b.subarray(h, this.tail).indexOf(0x0a);
    if (i < 0) return null;
    this.head = h + i + 1;
    return { text: dec.decode(b.subarray(h, h + i)).replace(/\r$/, '') };
  }

  private next(timeout: number) {
    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => { this.waiter = null; reject(new Error('timeout')); }, timeout);
      this.waiter = () => {
        const r = this.take();
        if (r) { clearTimeout(timer); this.waiter = null; resolve(r); }
        else if (this.closed) { clearTimeout(timer); this.waiter = null; reject(new Error('disconnected')); }
      };
      this.waiter();
    });
  }

  private async send(lines: string[]) {
    if (lines.length) await this.writer!.write(enc.encode(lines.map((l) => l + '\n').join('')));
  }

  // Holds the FIFO chain for the whole of `fn`, so a multi-batch exchange (preamble, then data)
  // can't be interleaved by another caller. Inside `fn` use the `run` it is given: calling
  // link.run/q/texts there would wait for `fn` itself and deadlock.
  tx<T>(fn: (run: Run) => Promise<T>): Promise<T> {
    const job = this.chain.then(() => {
      if (this.closed) throw new Error('not connected');
      return fn((lines, timeout) => this.batch(lines, timeout));
    });
    this.chain = job.catch(() => {});
    return job;
  }

  // Every line containing '?' gets one reply, in order.
  run(lines: string[], timeout = 3000): Promise<Reply[]> {
    return this.tx((run) => run(lines, timeout));
  }

  // Queries don't wait for the previous reply: the firmware dispatches one command a main-loop pass and
  // only once the last reply has gone out, so answers stay in order (scpi/engine.cpp poll). At most
  // IN_FLIGHT lines go out past the last answered query: they all fit its 4-command parser queue, so no
  // line is ever left half-received behind a blocking command (3 s of that resets the parser: -102).
  private async batch(lines: string[], timeout = 3000): Promise<Reply[]> {
    if (lines.some(blockedHeader)) throw new Error('blocked: firmware commands are disabled in this panel');
    const out: Reply[] = [], queries: number[] = [];
    let answered = -1, chunk: string[] = [];
    const answer = async () => {
      const at = queries.shift()!;
      out.push(await this.next(timeout));
      answered = at;
    };
    try {
      for (let i = 0; i < lines.length; i++) {
        if (i - answered > IN_FLIGHT && queries.length) {
          await this.send(chunk);
          chunk = [];
          while (i - answered > IN_FLIGHT && queries.length) await answer();
        }
        chunk.push(lines[i]);
        if (lines[i].includes('?')) queries.push(i);
      }
      await this.send(chunk);
      while (queries.length) await answer();
    } catch (e) {
      if (!this.closed) await this.sync(3);
      throw e;
    }
    return out;
  }

  // A reply that arrives after its query timed out would answer the next query, and every later
  // one, shifted by one. So: ask *IDN? and skip whatever comes first until the OpenOSC answer.
  // Returns that answer, or null when it never came.
  private async sync(tries: number): Promise<string | null> {
    for (let i = 0; i < tries && !this.closed; i++) {
      try {
        await this.send(['*IDN?']);
        for (const end = performance.now() + 1000; ;) {
          const r = await this.next(Math.max(1, end - performance.now()));
          if (r.text?.startsWith('OpenOSC')) return r.text;
        }
      } catch {
        await sleep(400); // let a late reply land, then drop it and any half-received block
        this.head = this.tail = 0;
      }
    }
    return null;
  }

  // Handshake after open: the first query after enumeration may be lost, and after a page reload
  // the device can still be answering the previous session.
  identify(tries = 10) {
    return this.tx(() => this.sync(tries));
  }

  async q(cmd: string, timeout?: number) {
    const [r] = await this.run([cmd], timeout);
    return r.text ?? '';
  }

  async texts(lines: string[], timeout?: number) {
    return (await this.run(lines, timeout)).map((r) => r.text ?? '');
  }

  async close() {
    this.closed = true;
    try { await this.reader?.cancel(); } catch { /* gone */ }
    await this.pumpDone; // port.close() fails while the read loop still holds the stream lock
    try { this.writer?.releaseLock(); } catch { /* gone */ }
    try { await this.transport?.close(); } catch (e) { console.warn('[openosc] transport close failed', e); }
  }
}

// The Wireless Module's SCPI over WebSocket (ESP32-C3 add-on, port 5026, path /scpi). Replies arrive as
// binary frames; commands go out in frames of at most 1 KiB. An https page may only open wss://, so the
// module has to sit behind a TLS proxy there.
export async function wsTransport(url: string): Promise<Transport> {
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
  const end = () => { try { ctrl?.close(); } catch { /* closed */ } ctrl = undefined; };
  const readable = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; }, cancel() { ctrl = undefined; } });
  ws.addEventListener('message', (e) => ctrl?.enqueue(typeof e.data === 'string' ? enc.encode(e.data) : new Uint8Array(e.data as ArrayBuffer)));
  ws.addEventListener('close', end);
  await new Promise<void>((resolve, reject) => {
    const fail = () => {
      clearTimeout(timer);
      ws.close();
      end();
      reject(new Error(`cannot open ${url}. Enable Wi-Fi SCPI in Wireless Module and close any other wireless or USB session`));
    };
    const timer = setTimeout(fail, 4000);
    ws.addEventListener('open', () => { clearTimeout(timer); ws.removeEventListener('close', fail); ws.removeEventListener('error', fail); resolve(); }, { once: true });
    ws.addEventListener('close', fail, { once: true });
    ws.addEventListener('error', fail, { once: true });
  });
  const writable = new WritableStream<Uint8Array>({
    write(b) {
      if (ws.readyState !== WebSocket.OPEN) throw new Error('Wi-Fi SCPI disconnected');
      for (let i = 0; i < b.length; i += 1024) ws.send(b.slice(i, i + 1024));
    },
  });
  return { kind: 'wifi', readable, writable, close: () => { ws.close(); end(); } };
}

export const matches = (p: SerialPort) => {
  const i = p.getInfo();
  return i.usbVendorId === VID && i.usbProductId === PID;
};
