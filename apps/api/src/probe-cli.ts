import './load-env.js';
import { loadConfig } from './config.js';
import { probeLiveProviders } from './provider-probe.js';

const config = loadConfig();
probeLiveProviders(config)
  .then((r) => {
    console.log(
      JSON.stringify(
        {
          ok: r.ok,
          probes: r.probes.map((p) => ({ name: p.name, ok: p.ok, detail: p.detail.slice(0, 200) })),
        },
        null,
        2,
      ),
    );
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
