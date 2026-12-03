import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { resolve } from 'node:path';

export default defineConfig({
  root: resolve(__dirname, 'src/ui'),
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: resolve(__dirname, 'plugin/ui'),
    emptyOutDir: true,
    cssCodeSplit: false,
    assetsInlineLimit: 100_000_000,
    rollupOptions: {
      input: resolve(__dirname, 'src/ui/app.html'),
    },
  },
});
