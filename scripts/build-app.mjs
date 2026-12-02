// Bundles one service (apps/<name>/src/main.ts) or tool (scripts/<name>.ts) into
// dist/<name>/main.mjs with esbuild, workspace packages and node_modules included.
// Usage: node scripts/build-app.mjs <name>
import { existsSync } from 'node:fs';
import { build } from 'esbuild';

const name = process.argv[2];
if (!name) {
  console.error('Usage: node scripts/build-app.mjs <app-or-script-name>');
  process.exit(1);
}
const candidates = [`apps/${name}/src/main.ts`, `scripts/${name}.ts`];
const entry = candidates.find((p) => existsSync(p));
if (!entry) {
  console.error(`Nothing to build: none of ${candidates.join(', ')} exists`);
  process.exit(1);
}

await build({
  entryPoints: [entry],
  outfile: `dist/${name}/main.mjs`,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  logLevel: 'info',
  // Optional native or plugin modules that the drivers load only when configured.
  external: [
    'pg-native',
    'kerberos',
    '@mongodb-js/zstd',
    'snappy',
    'aws4',
    'mongodb-client-encryption',
    'socks',
    'gcp-metadata',
    '@aws-sdk/credential-providers',
    'pino-pretty',
  ],
  // Some CommonJS dependencies call require(); give the ESM bundle one.
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
});
