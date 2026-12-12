import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const WATCH_IGNORED = ['**/.*.tmpdir/**', '**/*.tmp', '**/*.tmpdir/**', '**/.~*', '**/src-tauri/**']

export default defineConfig({
  root: resolve(__dirname, 'src/renderer'),
  base: './',
  clearScreen: false,
  plugins: [react()],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src/renderer/src'),
      '@shared': resolve(__dirname, 'src/shared'),
      '@desktop': resolve(__dirname, 'src/desktop'),
      '@services': resolve(__dirname, 'src/main/services')
    }
  },
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: WATCH_IGNORED }
  },
  build: {
    outDir: resolve(__dirname, 'dist-pc'),
    emptyOutDir: true,
    target: ['es2022', 'chrome105'],
    rollupOptions: {
      input: { index: resolve(__dirname, 'src/renderer/index.html') },
      output: {
        manualChunks: {
          'vendor-react': ['react', 'react-dom', 'react-router-dom', 'zustand'],
          artplayer: ['artplayer'],
          hls: ['hls.js']
        }
      }
    }
  }
})
