import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

export function loadDotEnv() {
  for (const file of ['.env', '../.env', '../../.env']) {
    const p = resolve(process.cwd(), file);
    if (!existsSync(p) || !statSync(p).isFile()) continue;
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const i = t.indexOf('=');
      if (i < 0) continue;
      const k = t.slice(0, i);
      const v = t.slice(i + 1);
      if (!v) continue;
      if (!process.env[k]) process.env[k] = v;
    }
  }
}

loadDotEnv();
