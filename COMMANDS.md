# OpenOSC Panel device commands

What a device's firmware must answer to work with [OpenOSC Panel](https://fyfar.github.io/openosc-panel/).
Only [Core](#core) is required. Each other block is optional, switched on by its `SYST:CAP?` field: implement the
blocks you want, nothing else is sent to your device.

**Draft.** Fields, commands and formats may still change. Questions and proposals:
[Discussions #107](https://github.com/Fyfar/openosc-panel/discussions/107). Changes are listed [at the end](#changes).

| Block | `SYST:CAP?` field |
|---|---|
| [Core](#core) | required |
| [Oscilloscope](#oscilloscope) | `CHAN` |
| [Multimeter](#multimeter) | `DMMF` |
| [Signal generator](#signal-generator) | `GENF` |
| [Remote mode](#remote-mode) | `REM` |
| [Protocol decoders](#protocol-decoders) | not in this version |

## Conventions

- **Transport:** USB CDC serial or WebSocket. The panel doesn't use DTR or RTS. Every line, both ways, ends with
  LF and contains no CR.
- **Commands:** the panel sends one command or query per line, in exactly the forms written here. The device must
  accept those forms; accepting other forms (case, short and long names) is up to you.
- **Replies:** only a query (a line with `?`) gets a reply, one line or one block, in the order the queries
  came. The device must accept 4 further lines while a reply is pending.
- **Values:** numbers in any decimal or `E` notation (`1`, `0.5`, `2.0e+00`). On/off queries answer `1` or `0`.
- **Unknown or failed:** a query the device doesn't know or can't answer replies `NAN`. A command that fails
  changes nothing. Either way, an error goes in the queue that `SYST:ERR?` reads.
- **Blocks:** `#<d><length><bytes>` then one LF: `<d>` is the number of digits of `<length>` (1 to 9), and
  `<length>` counts `<bytes>` only.
- **Values outside the lists:** a setting changed on the device's own keys may answer a value this file doesn't
  list (another slope or shape). The panel shows it as the device sends it and never sends it back.
- **Timing:** a query replies within 1 s, except where a block below gives a longer time.

## Core

| Command | Reply |
|---|---|
| `*IDN?` | `<maker>,<model>,<serial>,<version>` |
| `*ESE <n>` | stores `n`, 1 to 255 |
| `*ESE?` | `n`, the stored number |
| `*CLS` | clears the error queue |
| `SYST:ERR?` | the oldest error and removes it: `<code>,"<text>"`, with `<code>` negative, or `0,"No error"` |
| `SYST:CAP?` | the capability line below |

`*ESE` must work at any time: after a timeout, the panel sends `*ESE <n>` and `*ESE?`, and drops every reply
until `n` comes back.

**Example:** `*IDN?` answers `ACME,SC2,1234,1.0.3`.

### `SYST:CAP?`

`KEY=value` fields separated by `,`. A list has `;` between its items. `a..b` in a list of time bases or V/div
means the 1-2-5 steps from `a` to `b`, inclusive. Unknown keys and values are ignored, so you may report more.

```
MODEL=SC2,CHAN=2,TIMEBASE=5e-9..50,VDIV=0.01..10,PROBE=1;10;100,COUP=DC;AC,DATA=WIN;MEAS,
DMMF=VDC;VAC;RES;CONT;DIOD,DMMX=HOLD;REL,GENF=SQU:1..1e6,DUTY=1..99:1
```

`MODEL` is the name shown in the panel (default: the `*IDN?` model). The other fields belong to their block below.

## Oscilloscope

On when `CHAN` is present. `CHAN`, `TIMEBASE` and `VDIV` are then required.

| Field | Value | Turns on |
|---|---|---|
| `CHAN` | `1` or `2` | the inputs |
| `TIMEBASE` | list, s/div | time/div choices |
| `VDIV` | list, V/div with a 1X probe | V/div choices |
| `PROBE` | list of ratios | probe choices; without it, 1X only and `CHAN<n>:PROB` is never sent |
| `COUP` | list of `DC`, `AC`, `GND` | coupling choices; without it, DC only and `CHAN<n>:COUP` is never sent |
| `DEPTH` | list of samples per record | memory depth |
| `ROLL` | s/div | Roll at that time base and slower |
| `SLOPE` | list of `POS`, `NEG`, `RFAL` | slope choices; without it, `POS` and `NEG` |
| `TRIG` | list of `NREJ`, `FORCE`, `PULS`, `RUNT`, `SLOP` | trigger extras |
| `DATA` | list of `WIN`, `MEAS`, `SHOT` | capture extras |
| `SCOPE` | list of `AUTO`, `HPOS`, `HOFF`, `FCNT` | other extras |

### Settings

Each setting has a command and the same header with `?` that answers the value.

| Command | Value |
|---|---|
| `CHAN<n>:DISP ON` / `OFF` | input on or off |
| `CHAN<n>:SCAL <V>` | V/div at the probe tip: a `VDIV` value × the probe ratio |
| `CHAN<n>:OFFS <V>` | added to the signal on screen, at the probe tip; positive moves the trace up |
| `TIM:SCAL <s>` | s/div, a `TIMEBASE` value |
| `TRIG:EDGE:SOUR CHAN<n>` | trigger source |
| `TRIG:EDGE:SLOP POS` / `NEG` | trigger slope; `RFAL` (both edges) when `SLOPE` lists it |
| `TRIG:EDGE:LEV <V>` | trigger level, at the probe tip |
| `TRIG:SWE AUTO` / `NORM` | sweep; the query may also answer `SING` |
| `CHAN<n>:PROB <ratio>` | with `PROBE` |
| `CHAN<n>:COUP DC` / `AC` / `GND` | with `COUP` |

| Command | |
|---|---|
| `RUN` | run |
| `STOP` | stop and keep the last capture |
| `SING` | one capture, then stop |
| `TRIG:STAT?` | `RUN` running, `WAIT` waiting for a trigger, `TD` triggered, `AUTO` running without a trigger, `STOP` stopped |

The panel reads the settings about twice a second, so a change made on the device's keys shows up in the panel.

### Capture: `WAV:FRAM?`

Answers a block with every input that is on, all from one capture:

```
<sequence>,<inputs>LF
CHAN<n>,<preamble>LF          one line per input that is on, CHAN1 first
<points of the first input><points of the next input>
```

`<preamble>` is `0,<type>,<points>,0,<xinc>,<xorigin>,0,<yinc>,<yorigin>,<yref>`:

| Field | |
|---|---|
| `type` | `0`: one unsigned byte per point. `1`: two unsigned bytes per point, the minimum then the maximum of the samples it covers |
| `points` | points of this input, up to 65536 |
| `xinc` | seconds between points |
| `xorigin` | seconds from the trigger to the first point: negative before it, `0` when not triggered (Auto without a trigger, Roll) |
| `yinc`, `yorigin`, `yref` | a byte `b` is `(b − yref − yorigin) × yinc` volts at the probe tip |

- `<sequence>` is an integer that increases by 1 with each new capture and is the same for every input in one
  reply. It doesn't change while the device is stopped.
- A capture may be sent while it is still being taken (Roll, slow time bases). Each part keeps the capture's
  sequence and has more points than the one before; a new sequence starts a new capture.
- While running, each `WAV:FRAM?` answers a capture not sent before, or more points of the one being taken. It may
  wait up to the capture's duration plus 1 s for it; with none by then, it answers `NAN`.
- While stopped, it answers the last capture again.
- With no input on, it answers `NAN`.

**Example:** two inputs, 4 points each, triggered at the second point, 1 µs apart, 25 codes a division at 1 V/div:

```
#289
17,2
CHAN1,0,0,4,0,1e-6,-1e-6,0,0.04,0,128
CHAN2,0,0,4,0,1e-6,-1e-6,0,0.04,0,128
<4 bytes><4 bytes>
```

### Capture extras (`DATA`)

**`WIN`: window and points.** The panel sets all four before each `WAV:FRAM?`:

| Command | |
|---|---|
| `WAV:STAR <n>` | first sample of the window, from 1 |
| `WAV:STOP <n>` | last sample, inclusive; beyond the record it ends at the record's end |
| `WAV:POIN <n>` | `0`: every sample, type 0. Otherwise buckets of `ceil(samples / n)` samples, the last one shorter |
| `WAV:POIN:MODE STR` / `PEAK` | `STR`: the first sample of each bucket, type 0. `PEAK`: each bucket's minimum and maximum, type 1 |

`xinc` is then the time of one bucket and `xorigin` the time of the window's first sample. Without `WIN`,
`WAV:FRAM?` answers the device's own choice of points.

**`MEAS`: device readouts.** `WAV:SOUR CHAN<n>`, then `WAV:MEAS? SCR` answers 17 fields for that input, `NAN` for
one not measured:

```
<Hz>,<Vpp>,<V rms>,<period s>,<V mean>,<V min>,<V max>,<V ac rms>,<duty %>,<rising edges>,<unused>,
<counter Hz>,<V amplitude>,<V top>,<V base>,<clipped 0|1>,<frequency source>
```

**`SHOT`: screenshot.** `DISP:DATA?` answers a block holding a BMP image of the screen, within 10 s.

### Other extras

| Field | Word | Commands |
|---|---|---|
| `DEPTH` | | `ACQ:MDEP <n>`, `ACQ:MDEP?`: samples per record, one of the list |
| `ROLL` | | `ACQ:ROLL ON` / `OFF`, `ACQ:ROLL?` |
| `TRIG` | `NREJ` | `TRIG:EDGE:NREJ ON` / `OFF`, `TRIG:EDGE:NREJ?`: trigger noise reject |
| | `FORCE` | `TFORce`: trigger now |
| | `PULS`, `RUNT`, `SLOP` | `TRIG:MODE EDGE` / `PULS` / `RUNT` / `SLOP` and `TRIG:WHEN`, `TRIG:TIME:LOW`, `TRIG:TIME:UPP`, `TRIG:LEV:LOW`, `TRIG:LEV:HIGH`, each with its query |
| `SCOPE` | `AUTO` | `AUToscale`, then `*OPC?` answers `1` when done, within 60 s |
| | `HPOS` | `TRIG:POS <percent>`, `TRIG:POS?`: where the trigger sits in the record, 0 to 100 |
| | `HOFF` | `TIM:OFFS <s>`, `TIM:OFFS?`: the time at the screen centre from the trigger; positive moves the trigger left |
| | `FCNT` | `CHAN<n>:FCNT?`: the input's frequency in Hz |

## Multimeter

On when `DMMF` is present.

| Field | Value |
|---|---|
| `DMMF` | list of functions below |
| `DMMX` | list of `RANG`, `HOLD`, `REL` |

| Function | Command | Code |
|---|---|---|
| `VDC` | `CONF:VOLT:DC` | 0 |
| `VAC` | `CONF:VOLT:AC` | 1 |
| `RES` | `CONF:RES` | 2 |
| `CONT` | `CONF:CONT` | 3 |
| `DIOD` | `CONF:DIOD` | 4 |
| `CAP` | `CONF:CAP` | 5 |
| `ADC` | `CONF:CURR:DC` | 6 |
| `AAC` | `CONF:CURR:AC` | 7 |
| `MVDC` | `CONF:MVOL:DC` | 8 |
| `MVAC` | `CONF:MVOL:AC` | 9 |
| `MADC` | `CONF:MCUR:DC` | 10 |
| `MAAC` | `CONF:MCUR:AC` | 11 |
| `TEMP` | `CONF:TEMP` | 12 |

`SYST:DMM:RES?` answers the latest reading:

```
<code>,<value>,<status>,<unused>,<unused>,<range>,<auto>,<hold>,<rel>,<sequence>
```

| Field | |
|---|---|
| `code` | the function, from the table; `13` unknown |
| `value` | in V, A, Ω, F or °C |
| `status` | `0` valid, `6` overload |
| `range` | the range's place in `SYST:DMM:RANG:LIST?`, from 1; `0` unknown |
| `auto` | `1` auto range, `0` manual, `-1` unknown |
| `hold`, `rel` | `1` or `0` |
| `sequence` | integer, increases with each new reading |

More fields after these are ignored.

**Example:** `0,1.2345,0,0,0,2,1,0,0,812` is 1.2345 V DC, auto range, the second range.

| Word in `DMMX` | Commands |
|---|---|
| `RANG` | `SYST:DMM:RANG:LIST?` answers `<count>,<top of range 1>,<top of range 2>,…` in the function's unit; `AUTO ON` / `OFF`, `AUTO?`; `RANGe <n>`, from 1 |
| `HOLD` | `SYST:DMM:HOLD ON` / `OFF`, `SYST:DMM:HOLD?` |
| `REL` | `SYST:DMM:REL ON` / `OFF`, `SYST:DMM:REL?` |

After `CONF:`, `AUTO` or `RANGe`, the next reply may take up to 10 s while the meter switches.

If the device answers the multimeter and the oscilloscope only one at a time, report `MODE=1`. The panel then
sends `SYST:MODE DMM` or `SYST:MODE SCOP` when the user opens that instrument in the panel. `SYST:MODE?` answers
`DMM`, `SCOP`, or another word when the device shows something else (`GEN`): the panel shows that and doesn't switch
back by itself.

## Signal generator

On when `GENF` is present. Its commands must work whichever instrument is shown.

| Field | Value |
|---|---|
| `GENF` | list of `<shape>:<min Hz>..<max Hz>`, shapes `SIN`, `SQU`, `TRI`, `RAMP` |
| `DUTY` | `<min>..<max>:<step>` %, the square's duty cycle |
| `GENLEV` | `<min>..<max>:<step>` V peak-to-peak; without it the level is fixed |
| `GENOFF` | `<min>..<max>:<step>` V DC offset; without it no offset |

| Command | |
|---|---|
| `SOUR:FUNC SINusoid` / `SQUare` / `TRIangle` / `RAMP` | the shape; the query answers `SIN`, `SQU`, `TRI` or `RAMP` |
| `SOUR:FREQ <Hz>` | within the shape's range |
| `OUTP ON` / `OFF` | the output |
| `SOUR:PULS:DCYC <%>` | with `DUTY` |
| `SOUR:VOLT <V>` | with `GENLEV`: peak to peak |
| `SOUR:VOLT:OFFS <V>` | with `GENOFF` |

Each has its query. `GENF=SQU:1..1e6,DUTY=0..100:1` is a square from 1 Hz to 1 MHz with whole-percent duty.

## Remote mode

On when `REM=1`.

| Command | |
|---|---|
| `SYST:REM ON` / `OFF` | locks or unlocks the device's keys |
| `SYST:REM?` | `1` or `0` |

While it is on, the device may stop drawing traces on its own screen. A key the device keeps for ending it may turn
it off; the panel reads `SYST:REM?` with the settings and shows it, without turning it back on. Closing the port
doesn't have to end it: the panel turns it off itself.

## Protocol decoders

Not in this version.

## Changes

- **2026-12-20:** a capture may grow under one sequence; `xorigin` `0` also in Roll and Auto without a trigger;
  values outside the lists allowed; 10 s after a multimeter `CONF:`, `AUTO`, `RANGe`; `SYST:MODE?` may answer
  another word; new `SLOPE`, `HOFF`, `GENOFF`, `REM`.
- **2026-12-19:** first draft.
