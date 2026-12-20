import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// In dev, forward /api to the Express server so the browser sees one origin (no CORS needed).
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': `http://localhost:${process.env.PORT ?? 3000}`,
    },
  },
})
