import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    outDir: '../dist',
    // Keep the published data and textures shared by this source and the website.
    emptyOutDir: false,
    chunkSizeWarningLimit: 5600,
  },
})
