// dist/ → dist/openosc-panel.html: one file that runs from a double-click (file://). Chrome blocks
// module scripts, stylesheets and fonts loaded from other files there, so everything goes inline.
import { readFileSync, writeFileSync } from 'node:fs';

const dist = new URL('../dist/', import.meta.url);
const read = (path, enc) => readFileSync(new URL(path, dist), enc);
const MIME = { woff2: 'font/woff2', woff: 'font/woff', svg: 'image/svg+xml', png: 'image/png' };

function replaceOnce(text, re, fn, what) {
  let n = 0;
  const out = text.replace(re, (...m) => (n++, fn(...m)));
  if (n !== 1) throw new Error(`single-file: expected 1 ${what}, found ${n} (Vite output changed?)`);
  return out;
}

const inlineUrls = (css) =>
  css.replace(/url\(\.\/([^)]+\.(\w+))\)/g, (_, file, ext) =>
    `url(data:${MIME[ext]};base64,${read(`assets/${file}`).toString('base64')})`);

let html = read('index.html', 'utf8');
html = replaceOnce(html, /<link rel="stylesheet" crossorigin href="\.\/(assets\/[^"]+\.css)">/,
  (_, f) => `<style>${inlineUrls(read(f, 'utf8'))}</style>`, 'stylesheet');
html = replaceOnce(html, /<script type="module" crossorigin src="\.\/(assets\/[^"]+\.js)"><\/script>/,
  (_, f) => `<script type="module">${read(f, 'utf8').replaceAll('</script', '<\\/script')}</script>`, 'entry script');
// file:// can't load a manifest; the file itself is the "installed" copy.
html = replaceOnce(html, /<link rel="manifest"[^>]*>\s*/, () => '', 'manifest link');

const left = html.match(/(?:src|href)="\.\/[^"]*"|url\(\.\/[^)]*\)/g);
if (left) throw new Error(`single-file: still references files: ${left.join(', ')}`);
writeFileSync(new URL('openosc-panel.html', dist), html);
console.log(`dist/openosc-panel.html ${(html.length / 1e6).toFixed(2)} MB`);
