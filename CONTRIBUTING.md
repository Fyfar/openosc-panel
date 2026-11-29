# Contributing

Issues and pull requests are welcome. Reports from ZT706S owners help most: development
happens on a ZT703S.

## Reporting

Use the issue forms. The device model, OpenOSC version and panel version matter most: the
panel talks SCPI to the firmware, and behaviour changes between firmware releases. Device
bugs that happen without the panel connected belong to
[OpenOSC](https://github.com/bve/OpenOSC/issues).

## Code

Needs Node 22.18+.

```sh
npm install
npm run dev        # http://localhost:5173
npm run build      # typecheck + production build
npm run check      # self-checks against a simulated device, no hardware needed
npx fallow         # dead code, duplication, layer boundaries
```

CI runs all of them on every pull request. Before you open one:

- Keep it to one topic, and open an issue first for anything large.
- Say what you tested on a real device and with which firmware, or that you had none.
- Leave `VERSION` alone; it is bumped at release.

By contributing you agree that your work is released under the [MIT License](LICENSE).
