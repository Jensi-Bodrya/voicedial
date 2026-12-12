import { defineConfig } from 'vitest/config';
// Route tests share one database and the dialer serves every running campaign in it, so files run one at a time.
export default defineConfig({ test: { environment: 'node', fileParallelism: false } });
