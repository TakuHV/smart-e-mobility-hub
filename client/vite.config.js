import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The client calls the Express API directly at http://localhost:4000/api (see client/src/api.js).
export default defineConfig({
  plugins: [react()],
});
