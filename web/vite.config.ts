import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function readRootVersion(): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
    ) as { version?: unknown };
    if (typeof pkg.version === 'string' && /^\d+\.\d+\.\d+/.test(pkg.version.trim())) {
      return pkg.version.trim().replace(/^[vV]/, '');
    }
  } catch {
    // 读取失败时回退 1.0.4
  }
  return '1.0.4';
}

function createBuildId(version: string, isBuild: boolean): string {
  if (!isBuild) return 'dev';
  const fromEnv = process.env.LUOBI_BUILD_ID?.trim();
  if (fromEnv) return fromEnv;
  const now = new Date();
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
    String(now.getUTCHours()).padStart(2, '0'),
    String(now.getUTCMinutes()).padStart(2, '0'),
    String(now.getUTCSeconds()).padStart(2, '0'),
  ].join('');
  const suffix = crypto.randomBytes(2).toString('hex');
  return `${version}-${stamp}-${suffix}`;
}

function emitVersionManifestPlugin(manifest: {
  version: string;
  buildId: string;
  builtAt: string;
  minCompatibleVersion: string;
  releaseNotes: string;
}): Plugin {
  return {
    name: 'luobi-version-manifest',
    apply: 'build',
    writeBundle(options) {
      const outDir = options.dir ? path.resolve(options.dir) : path.resolve(__dirname, 'dist');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(
        path.join(outDir, 'version.json'),
        JSON.stringify(manifest, null, 2) + '\n',
        'utf8',
      );
    },
  };
}

export default defineConfig(({ command }) => {
  const isBuild = command === 'build';
  const appVersion = readRootVersion();
  const buildId = createBuildId(appVersion, isBuild);
  const builtAt = new Date().toISOString();
  const minCompatibleVersion = (
    process.env.LUOBI_MIN_COMPATIBLE_VERSION?.trim() || '1.0.0'
  ).replace(/^[vV]/, '');
  const releaseNotes = (process.env.LUOBI_RELEASE_NOTES?.trim() || '').slice(0, 240);

  return {
    plugins: [
      react(),
      tailwindcss(),
      emitVersionManifestPlugin({
        version: appVersion,
        buildId,
        builtAt,
        minCompatibleVersion,
        releaseNotes,
      }),
    ],
    define: {
      __LUOBI_APP_VERSION__: JSON.stringify(appVersion),
      __LUOBI_BUILD_ID__: JSON.stringify(buildId),
    },
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: 'http://127.0.0.1:3080',
          changeOrigin: true,
        },
      },
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (id.includes('@tiptap') || id.includes('prosemirror')) return 'vendor-tiptap';
            if (id.includes('/node_modules/diff/')) return 'vendor-diff';
            if (id.includes('lucide-react')) return 'vendor-icons';
            if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/')) {
              return 'vendor-react';
            }
            return undefined;
          },
        },
      },
    },
  };
});
