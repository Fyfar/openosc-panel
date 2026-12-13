// Where a language's dictionary comes from (src/i18n/lang/<id>.json, built to lang/<id>.json):
// - GitHub Pages and the installed app: fetched from the app's own address, kept for offline use by the service worker.
// - The Wireless Module's page has no room for the files: it fetches the chosen one from GitHub Pages once and keeps
//   it in localStorage, so it works offline afterwards. Without both it stays English.
// - The single HTML file has them all inside (loader-inline.ts, reached only in that build).
import type { Dictionary, Language } from '.';

declare const __PANEL_REMOTE__: boolean | undefined;
const PAGES = 'https://fyfar.github.io/openosc-panel/lang/';
const remote = typeof __PANEL_REMOTE__ !== 'undefined' && __PANEL_REMOTE__;
const CACHE_KEY = 'openosc-panel.lang.';

async function fetchJson(url: string): Promise<Dictionary | null> {
  try {
    const res = await fetch(url, { cache: remote ? 'no-cache' : 'default' });
    return res.ok ? ((await res.json()) as Dictionary) : null;
  } catch { return null; }
}

function cached(id: Language): Dictionary | null {
  try { return JSON.parse(localStorage.getItem(CACHE_KEY + id) ?? 'null') as Dictionary | null; } catch { return null; }
}

// `refreshed` is called when the module page got a newer file than the cached copy it already showed.
export async function loadDictionary(id: Exclude<Language, 'en'>, refreshed: (d: Dictionary) => void): Promise<Dictionary | null> {
  if (import.meta.env.MODE === 'single') return (await import('./loader-inline')).inlineDictionary(id); // a constant: other builds drop the branch
  if (!remote) return fetchJson(new URL(`lang/${id}.json`, document.baseURI).href);
  const have = cached(id);
  const update = fetchJson(PAGES + id + '.json').then((fresh) => {
    if (!fresh) return null;
    try { localStorage.setItem(CACHE_KEY + id, JSON.stringify(fresh)); } catch { /* full or blocked: next visit fetches again */ }
    if (have && JSON.stringify(have) !== JSON.stringify(fresh)) refreshed(fresh);
    return fresh;
  });
  return have ?? update;
}
