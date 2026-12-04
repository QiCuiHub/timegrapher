import { copyFileSync, mkdirSync } from 'node:fs';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  base: '/timegrapher/',
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'copy-debug-entry',
      apply: 'build',
      closeBundle() {
        mkdirSync('dist/debug', { recursive: true });
        copyFileSync('dist/index.html', 'dist/debug/index.html');
      },
    },
  ],
  preview: {
    port: 3000,
  },
  server: {
    port: 3000,
  },
});
