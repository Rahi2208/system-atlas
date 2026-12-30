import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The production build of the web UI. What the tests pin: output in `dist/` (override with `--outDir`), no source maps, fonts are real files
// (nothing inlined), no `.woff` (the server's file table has no `woff`: the @font-face rules point at the woff2 files), and React + ReactDOM +
// scheduler live in one chunk called `vendor-<hash>.js` (React's own code legitimately mentions `dangerouslySetInnerHTML`; our chunks must not).
// M4.3b: zod goes there too: its code carries JSON-schema ids and an `http://[...]` URL pattern, which are library text, not requests (our own chunks hold no URL at all).
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: 'vendor', test: /node_modules[\\/](\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?(react|react-dom|scheduler|zod)[\\/]/ }],
        },
      },
    },
  },
  // dev convenience only (`pnpm --filter @system-atlas/web dev`): /api goes to a running local server; the CLI never uses this
  server: { proxy: { '/api': 'http://127.0.0.1:3000' } },
});
