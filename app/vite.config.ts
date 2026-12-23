import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// `npm run dev` sends API calls to the Docker stack.
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': 'http://localhost', '/socket.io': { target: 'http://localhost', ws: true } } },
});
