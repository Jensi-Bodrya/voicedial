declare const app: {
  listen: (opts: { port: number; host: string }) => Promise<void>;
  log: { info: (msg: string) => void };
  ready: () => Promise<void>;
  server: { emit: (event: string, ...args: unknown[]) => boolean };
};
export default app;
