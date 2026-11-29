import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// Relative asset URLs: the same build works at / (dev, preview) and at /openosc-panel/ on GitHub Pages.
// `--mode single`: everything inlined into dist/single/index.html, which runs from file:// (no PWA files).
export default defineConfig(({ mode }) => ({
  base: './',
  plugins: [react(), tailwindcss(), mode === 'single' && viteSingleFile()],
  build: mode === 'single' ? { outDir: 'dist/single', copyPublicDir: false } : {},
}));
