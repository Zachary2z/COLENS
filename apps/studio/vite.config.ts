import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  envDir: false,
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    // Keep server data, SDK work directories and local credentials outside the dev server.
    fs: { allow: ['.', '../../packages/core', '../../node_modules'] },

    proxy: { '/api': { target: 'http://127.0.0.1:8787', changeOrigin: true } },
  },
})
