// Bundles services (apps/<name>/src/main.ts) and tools (scripts/<name>.ts) into
// dist/<name>/main.mjs with esbuild, workspace packages and node_modules included.
// Usage: node scripts/build-app.mjs <name> [<name> ...]
//        node scripts/build-app.mjs all     every service plus the AWS tools (one image runs them all)
import { existsSync, readdirSync } from 'node:fs';
import { build } from 'esbuild';
import { buildUi } from './build-ui.mjs';

/** Tools that run as one-off ECS tasks in AWS. The local-* scripts stay out of images. */
export const AWS_TOOLS = ['db-migrate', 'resume-account', 'replay-callbacks', 'report-now'];

const args = process.argv.slice(2);
if (!args.length) {
  console.error('Usage: node scripts/build-app.mjs <app-or-script-name> [...] | all');
  process.exit(1);
}
const names =
  args[0] === 'all'
    ? [...readdirSync('apps').filter((a) => existsSync(`apps/${a}/src/main.ts`)), ...AWS_TOOLS]
    : args;

for (const name of names) await bundle(name);

async function bundle(name) {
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
      // ssh2's optional native speed-ups; it falls back to pure JS when they're missing.
      'cpu-features',
      '*.node',
    ],
    // CommonJS dependencies call require() and read __dirname (ssh2 does at load time);
    // give the ESM bundle both.
    banner: {
      js: [
        "import { createRequire as __cr } from 'node:module';",
        "import { fileURLToPath as __fu } from 'node:url';",
        "import { dirname as __dn } from 'node:path';",
        'const require = __cr(import.meta.url);',
        'const __filename = __fu(import.meta.url);',
        'const __dirname = __dn(__filename);',
      ].join(' '),
    },
  });

  // A service with a browser UI (apps/<name>/ui) carries it next to main.mjs.
  if (await buildUi(name, `dist/${name}/ui`)) console.log(`UI bundled into dist/${name}/ui`);
}
