/**
 * pnpm local:env [--force] [--clock HH:MM]
 * Creates .env.local from .env.local.example (the same on every OS). Keeps an existing file
 * unless --force, which saves the old one as .env.local.bak first. --clock sets CLOCK_NOW to
 * today (IST) at that time, so you can test outside 9 AM to 9 PM; --clock off removes it.
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const target = join(root, '.env.local');
const force = process.argv.includes('--force');
const clockAt = process.argv.indexOf('--clock');
const clock = clockAt >= 0 ? process.argv[clockAt + 1] : undefined;

if (!existsSync(target) || force) {
  if (existsSync(target)) {
    copyFileSync(target, `${target}.bak`);
    console.log('Saved the old .env.local as .env.local.bak');
  }
  copyFileSync(join(root, '.env.local.example'), target);
  console.log('Created .env.local from .env.local.example');
} else {
  console.log('.env.local already exists (use --force to start again from the example)');
}

if (clock) {
  const lines = readFileSync(target, 'utf8')
    .split(/\r?\n/)
    .filter((l) => !/^\s*CLOCK_NOW\s*=/.test(l));
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (clock !== 'off') {
    if (!/^\d{2}:\d{2}$/.test(clock)) throw new Error('--clock takes HH:MM (IST), e.g. 10:00, or off');
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    lines.push(`CLOCK_NOW=${today}T${clock}:00+05:30`);
    console.log(`CLOCK_NOW=${today}T${clock}:00+05:30 (restart the services to use it)`);
  } else {
    console.log('CLOCK_NOW removed: services use the real time after a restart');
  }
  writeFileSync(target, `${lines.join('\n')}\n`);
}
