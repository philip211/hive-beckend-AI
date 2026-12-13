import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  // The build's date, shown small in the settings like a serial number on a device.
  define: { __BUILD_DATE__: JSON.stringify(new Date().toISOString().slice(0, 10).replaceAll('-', '')) },
})
