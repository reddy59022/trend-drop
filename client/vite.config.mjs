import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

// Replaces react-scripts. The build still lands in `build/` (Capacitor's
// webDir and the Express static root), and CRA's runtime `process.env` shim
// is reproduced so `process.env.REACT_APP_*` keeps working in source.
export default defineConfig(({ mode }) => {
  const reactAppEnv = loadEnv(mode, process.cwd(), 'REACT_APP_');
  const processEnv = { NODE_ENV: mode, ...reactAppEnv };

  return {
    plugins: [react()],
    define: {
      'process.env': JSON.stringify(processEnv),
    },
    build: {
      outDir: 'build',
      sourcemap: false,
      chunkSizeWarningLimit: 4096,
    },
    server: {
      host: '127.0.0.1',
      port: 3000,
      proxy: {
        '/api': { target: 'http://127.0.0.1:5001', changeOrigin: true },
        '/socket.io': { target: 'http://127.0.0.1:5001', ws: true },
        '/health': { target: 'http://127.0.0.1:5001', changeOrigin: true },
      },
    },
    preview: {
      host: '127.0.0.1',
      port: 3000,
    },
  };
});
