import { spawnSync } from 'node:child_process';

spawnSync('pnpm', ['--filter', '@voice/database', 'seed'], { stdio: 'inherit' });
