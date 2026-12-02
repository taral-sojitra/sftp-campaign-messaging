// Builds an app's browser UI (apps/<name>/ui/main.tsx and index.html) into a folder of
// static files: app.js, app.css, fonts and index.html. The service serves that folder.
// Usage: node scripts/build-ui.mjs <name> [outdir]   (default outdir: apps/<name>/ui-dist)
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Returns false when the app has no UI. */
export async function buildUi(name, outdir = join(root, 'apps', name, 'ui-dist')) {
  const src = join(root, 'apps', name, 'ui');
  if (!existsSync(join(src, 'main.tsx'))) return false;
  rmSync(outdir, { recursive: true, force: true });
  mkdirSync(outdir, { recursive: true });
  await build({
    entryPoints: { app: join(src, 'main.tsx') },
    outdir,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022', 'chrome110', 'safari16', 'firefox110'],
    jsx: 'automatic',
    minify: true,
    sourcemap: false,
    legalComments: 'none',
    loader: { '.woff2': 'file', '.woff': 'file' },
    assetNames: 'fonts/[name]-[hash]',
    // The fonts' CSS carries Vietnamese and Latin Extended subsets; browsers fetch only
    // the ones a page uses.
    define: { 'process.env.NODE_ENV': '"production"' },
    absWorkingDir: root,
    logLevel: 'warning',
  });
  copyFileSync(join(src, 'index.html'), join(outdir, 'index.html'));
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [name, out] = process.argv.slice(2);
  if (!name) {
    console.error('Usage: node scripts/build-ui.mjs <app-name> [outdir]');
    process.exit(1);
  }
  const built = await buildUi(name, out ? resolve(out) : undefined);
  console.log(built ? `UI built for ${name}` : `${name} has no UI`);
}
