import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      // Otherwise ignore OAuth state, session, token, and env files so writes never trigger reloads.
      watch:
        process.env.DISABLE_HMR === 'true'
          ? null
          : {
              ignored: [
                '**/.mailguard_oauth_states.json',
                '**/mailguard_oauth_states.json',
                '**/.mailguard_*.json',
                '**/.env',
                '**/.env.*',
                path.resolve(__dirname, 'data'),
                '**/*.sqlite*',
                '**/*.pem',
                '**/*.key',
                /[\\/]\.mailguard_[^\\/]*$/i,
                /[\\/]mailguard_oauth_states\.json(\.tmp.*)?$/i,
                /[\\/]\.env(\..+)?$/i,
              ],
            },
      fs: {
        deny: [
          '.env',
          '.env.*',
          '*.{crt,pem,key}',
          '.mailguard_oauth_states.json',
          'mailguard_oauth_states.json',
          '**/.mailguard_*',
          '**/mailguard_oauth_states.json*',
          `${path.resolve(__dirname, 'data').replace(/\\/g, '/')}/**`,
        ],
      },
    },
  };
});
