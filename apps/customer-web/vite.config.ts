import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: { '/api': `http://127.0.0.1:${process.env.API_PORT || 4300}` }
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    assetsInlineLimit: 0
  }
});
