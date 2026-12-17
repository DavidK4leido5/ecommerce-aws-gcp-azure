import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// base './' keeps every emitted asset reference relative so the same build works at /
// behind the gateway, under /ops/, and under the GitHub Pages project subpath.
export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
