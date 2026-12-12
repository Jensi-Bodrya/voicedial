# Hosting and campaign capacity assessment

Reassessed 27 October 2026 (IST) against `main`, commit
`6c82c59614789ea9a4a306dc9a08eea1b5f48e54`.

This assessment assumes **hosted Sarvam speech recognition and speech generation,
plus a hosted LLM**. Server sizing covers the web/API, audio transport and
processing, database access, scheduling and analysis jobs. Local speech/LLM
inference, model downloads and their storage requirements are excluded.

## Decision for the current two-call limit

- **Business campaigns should not run on free Vercel Hobby.** Vercel explicitly
  limits Hobby to personal, non-commercial use. Keeping concurrency at two does
  not change that restriction.
- For a personal prototype, two simultaneous calls are technically plausible,
  but the free allowance depends on total minutes, CPU, memory and transfer.
  Two calls continuously running is not a small workload.
- For hosted speech, **Hostinger KVM 2 (2 vCPU / 8 GB)** is a reasonable starting
  configuration for the backend and workers at two concurrent calls. KVM 4 is
  not necessary merely because speech AI is involved: the heavy inference runs
  at the providers. Actual capacity still needs a load test.
- For 100–1,000 three-minute calls per month, the model below puts a one-seat
  Vercel Pro hosting subtotal at its **$20/month floor**. For 10,000 such calls,
  budget approximately **$51–$57/month** under the stated on-demand network
  assumptions, before other usage and taxes. These are scenarios, not a quote.
- At **two calls kept busy for 8 hours/day over 22 operating days**, the same
  model gives **7,040 calls and $36–$40/month**. At two calls kept busy 24/7 for
  30 days, it gives **28,800 calls and $147–$164/month**.

The previous recommendation leaned toward larger machines. Excluding local
inference, the more relevant decision is managed platform convenience versus
running persistent workers and audio connections yourself.

## What is verified and what is estimated

I used Exa to review 20 search results across four research angles, then fetched
primary pricing and limits pages. Duplicate results were filtered in favour of
Vercel, Hostinger, Sarvam and Plivo documentation. Sources are linked below.

Repository settings and current provider pricing were checked. **No sustained
real-call load test, per-call CPU measurement, or per-call billing trace was
available.** The connected Vercel billing endpoint returned `costs_not_found`
for the requested October period; that is unavailable billing evidence, not
proof of zero spend. The actual account plan, function memory/region settings,
CDN tier and remaining credit have not been established from billing records.

Accordingly, the following numbers are a reproducible planning model. They are
not measured limits or a prediction of the exact current invoice. No hosting
plan, resource allocation or environment variable was changed for this assessment.

## Would free Vercel sustain two concurrent calls?

**For this commercial campaign product: use Pro or another commercial host.**
For a non-commercial personal test only, Hobby currently includes:

| Resource | Hobby monthly allowance |
| --- | --- |
| Active CPU | 4 CPU-hours |
| Provisioned memory | 360 GB-hours |
| Function invocations | 1 million |
| CDN requests | 1 million |
| Fast Data Transfer | 100 GB |
| Fast Origin Transfer | 10 GB |
| Function/WebSocket duration | Maximum 300 seconds |

These are shared allowances for the account/team's projects, not fresh
allowances per simultaneous call. A WebSocket stays attached to a function
instance. CPU billing pauses while waiting for Sarvam/LLM I/O; memory billing
continues while the request/connection is active. Multiple connections can
share an instance, so charging 2 GB separately for every call can overestimate
memory use; assuming all calls always share one instance can underestimate it.

Using the planning workload defined below:

- 1,000 calls consume about **3.33 CPU-hours, 67–117 GB-hours, 8 GB of origin
  transfer and 100,000 requests**. This could fit a personal Hobby test before
  other project usage, retries and overhead.
- CPU alone allows about **1,200 calls** at 12 CPU-seconds/call. The 10 GB origin
  transfer allowance allows about **1,250 calls** at 8 MB/call. Other usage reduces
  both numbers. These are arithmetic thresholds, not a promised free call quota.
- At 24 CPU-seconds/call, CPU permits only about **600 calls**. At 16 MB/call,
  origin transfer permits only about **625 calls**. Browser audio can use
  substantially more bandwidth than telephony audio.
- At two concurrent calls, 1,200 three-minute calls are only **30 occupied
  wall-clock hours in a month**, despite the low concurrency cap.
- Two calls kept busy all month exceed the free allowances by a large margin.

Hobby generally pauses an exhausted resource until its allowance resets; it is
not a dependable overflow plan for an active campaign. The code also sets the
realtime function duration to 300 seconds. A call allowed to last exactly 300
seconds leaves no margin for setup and cleanup. Use a shorter application cap,
for example 240 seconds, or use an appropriately configured paid duration.

## Vercel Pro: what actually contributes to the invoice

Pro currently has a **$20/month platform fee**, one deploying seat included,
and **$20/month usage credit**. The fee is per team, not $20 for each of the
web/API/realtime projects. Additional deploying seats cost $20/month each.

For a team with one seat and no add-ons:

`Vercel invoice = $20 + max(0, eligible infrastructure usage - remaining $20 credit)`

When the entire $20 credit is available, this is `max($20, infrastructure usage)`.
Do not add another $20 on top of an estimate that already applies the credit.
The web console, builds, queues and other projects can consume the same credit.

The worked examples use **Mumbai (`bom1`) on-demand prices**, chosen for an
India-focused deployment. This does not establish that the live projects are
currently deployed in Mumbai.

| Resource | Rate used |
| --- | --- |
| Active CPU | $0.14 / CPU-hour |
| Provisioned memory | $0.0116 / GB-hour |
| Function invocations | $0.60 / million |
| CDN requests, on-demand | $2.20 / million |
| Fast Origin Transfer | $0.25 / GB |
| Fast Data Transfer, on-demand | $0.20 / GB |

WebSocket messages are **not individual function invocations**. Count the
connection upgrade and actual HTTP/API requests; processing messages still
uses CPU, connection lifetime uses memory, and audio bytes use transfer.

### Workload assumptions behind the cost tables

| Input | Planning value; replace with production measurements |
| --- | --- |
| Average connected call length | 3 minutes |
| Realtime active CPU | 10 CPU-seconds per call for audio/JSON/connection work |
| API/analysis active CPU | 2 additional CPU-seconds per call |
| Realtime allocation | 2 GB per active function instance |
| Instance packing scenarios | Either 2 concurrent calls per instance, or 1 per instance |
| API allocation/time | 2 GB, with 30 summed active request-seconds per call including I/O |
| Actual HTTP requests/invocations | 100 per call across the audio/API path, including traces and persistence |
| Client/CDN audio plus protocol/API traffic | 8 MB total bidirectional bytes per call, decimal units |
| Network charging | The same client bytes incur both origin and data transfer, using on-demand rates |
| Other projects/add-ons/taxes | Not included in the scenario subtotal |

The present Plivo lane uses 8 kHz mu-law audio. At full duplex for 180 seconds,
raw audio is 2.88 MB and base64 alone makes it 3.84 MB; JSON framing, event
frequency and other requests add overhead. **8 MB is a planning allowance,
not a measured byte count.** The 16 kHz PCM browser lane starts much higher:
11.52 MB raw full-duplex audio, or 15.36 MB after base64, before JSON overhead.
Budget approximately 16–20 MB/call for that lane until measured.

Provider traffic directly between the function and Sarvam is not the same as
client-to-CDN-to-function traffic. The network term above models the latter;
check actual usage dimensions for any additional billed networking. Recordings,
downloads and exported audio need a separate storage/transfer budget.

### Reproducible formula

For `N` three-minute calls, with packing `k = 1 or 2`:

```
call_hours     = N * 3 / 60
cpu_hours      = N * 12 / 3600
memory_GB_hours = (2 * call_hours / k) + (N * 2 * 30 / 3600)
requests       = N * 100
transfer_GB    = N * 8 / 1000

usage_USD = cpu_hours * 0.14
          + memory_GB_hours * 0.0116
          + requests / 1_000_000 * 0.60
          + requests / 1_000_000 * 2.20
          + transfer_GB * (0.25 + 0.20)

scenario_invoice_USD = 20 + max(0, usage_USD - 20)
```

The two packing cases yield **$5.12 and $5.70 per 1,000 calls before applying
credit**. This interval expresses those two cases only: it is not a confidence
interval or a maximum bill. More instance sharing can cost less; greater CPU,
4 GB allocations, longer API waits or more bytes can cost more.

### Monthly volume: a cap of two calls does not fix the bill

| Calls/month | Connected minutes | Ideal time at 2 concurrent calls | Modelled usage before credit | Pro scenario invoice, including base fee/credit |
| --- | --- | --- | --- | --- |
| 100 | 300 | 2.5 h | $0.51–$0.57 | $20 |
| 1,000 | 3,000 | 25 h | $5.12–$5.70 | $20 |
| 10,000 | 30,000 | 250 h | $51.20–$57.00 | $51.20–$57.00 |

Times assume immediate refill, no ringing/retry overhead and no calling-window
pauses. The 10,000-call campaign takes over 31 eight-hour operating days at two
simultaneous calls. For two slots busy 8 h/day over 22 days, the modelled monthly
usage is about **23.47 CPU-hours, 469–821 GB-hours and 56.32 GB origin traffic**.

### Parallel calls: sustained business-hours workload

Assume every slot stays busy for 8 hours/day over **22 illustrative operating
days** per month, with immediate replacement every three minutes. This increases
total volume as concurrency increases; it is not the price of merely raising a cap.

| Concurrent calls | Calls/month | Pro scenario invoice/month | VPS configuration to start benchmarking |
| --- | --- | --- | --- |
| 2 | 7,040 | $36–$40 | KVM 2: 2 vCPU / 8 GB |
| 5 | 17,600 | $90–$100 | KVM 2: 2 vCPU / 8 GB |
| 10 | 35,200 | $180–$201 | KVM 2: 2 vCPU / 8 GB; move to KVM 4 if latency/CPU rises |
| 20 | 70,400 | $360–$401 | KVM 4: 4 vCPU / 16 GB |
| 50 | 176,000 | $901–$1,003 | KVM 8: 8 vCPU / 32 GB; external/shared database |
| 100 | 352,000 | $1,802–$2,006 | Two KVM 8 nodes: 16 vCPU / 64 GB total; load balancing and shared services |

If the monthly volume stays **10,000 calls**, raising concurrency from 2 to 20
mainly makes the campaign finish sooner. The modelled per-call usage remains
roughly the same, apart from instance sharing, bursts and queue overhead. For
10,000 three-minute calls inside one eight-hour window, at least 63 average
concurrent slots are required before headroom; provider quotas also need increases.

For budgeting, add roughly **25% infrastructure contingency** to scenario usage
for unmodelled app activity, then apply the $20 floor/credit correctly. For
example, two fully occupied business-hours slots suggest an initial **$45–$50
Vercel infrastructure budget**, with alerts, under on-demand network pricing.
This excludes database/worker hosting and provider charges described below.

### CDN tier and audio size can change these numbers substantially

Pro includes an optional lowest Flat Rate CDN capacity tier, listed at no
additional tier cost, covering 1 million CDN requests and 1 TB data transfer.
It covers CDN requests and Fast Data Transfer; **Fast Origin Transfer still
has its own usage charge**. More requests can move the team to a paid tier.

Eligibility is important here: Vercel excludes certain workloads dominated by
large-scale media delivery/high-volume transfer. Do not assume a sustained audio
relay qualifies without Vercel confirming the use case and the team's active tier.
The primary tables therefore use reproducible on-demand network pricing.

If eligible and within the included tier, the 7,040-call/two-slot example drops
to approximately **$23–$27/month**, because the modelled CDN request/data charges
are covered. Other site traffic counts toward the same capacity and credit.
It would be misleading to claim both this benefit and charge the covered bytes
again. Conversely, it would be misleading to promise it without checking eligibility.

Every additional **8 MB/call** adds about **$3.60 per 1,000 calls** under the
on-demand network assumption. For 10,000 calls at 16 MB rather than 8 MB, the
scenario invoice becomes approximately **$87–$93**, before other usage. CPU
sensitivity is smaller in this example: an additional 12 CPU-seconds/call adds
about **$0.47 per 1,000 calls** in Mumbai.

## VPS resources for hosted-provider calls

These are **unbenchmarked starting allocations**, not statements that a machine
has been proven to support the corresponding number of live calls. They assume
audio providers perform recognition/generation remotely and the application uses
bounded buffers, pooled connections and a functioning dispatcher.

A transparent CPU sizing check using the same cost-model assumptions is:

`target vCPU >= (0.5 baseline cores + concurrent_calls * 12/180 cores) / 0.70`

Round up to a practical plan. For multiple nodes, allow baseline overhead on
each node. The 0.5-core baseline and 12 CPU-seconds/call are assumptions; a 2x
increase in CPU per call materially lowers safe concurrency. Limit CPU around
70% during a soak test to leave room for bursts and background jobs.

For memory, reserve approximately **2–4 GB** for OS, API/realtime/worker processes
and modest database activity, plus an initial **20 MB per active call** allowance.
Measure real RSS and database cache pressure. The Hostinger plans often provide
more RAM than this workload needs; higher tiers can be chosen for CPU headroom.
At two calls with a remote database and a lean API, KVM 1 (1 vCPU/4 GB) is a
reasonable prototype test, but **KVM 2 is the safer initial production test**
when API, workers and database share the machine.

As a network planning allowance, reserve around **1 Mbps per active call** for
combined telephony, provider traffic and overhead until measured. At 50 calls,
that is about 50 Mbps, not a requirement for 50 separate servers. Published
Hostinger plans advertise a 1 Gbps network link; that alone does not establish
low jitter or sustained application throughput. Provider traffic also consumes
VPS bandwidth, so do not compare its allowance only against the CDN byte term.

### Hostinger India price reference

Advertised 24-month prepaid plans observed 27 October 2026; taxes, region and
checkout terms can change the final amount.

| Plan | vCPU / RAM | NVMe / included bandwidth | Intro monthly equivalent | Renewal monthly equivalent | Initial 24-month payment |
| --- | --- | --- | --- | --- | --- |
| KVM 1 | 1 / 4 GB | 50 GB / 4 TB | ₹599 | ₹999 | ₹14,376 |
| KVM 2 | 2 / 8 GB | 100 GB / 8 TB | ₹779 | ₹1,199 | ₹18,696 |
| KVM 4 | 4 / 16 GB | 200 GB / 16 TB | ₹1,099 | ₹2,399 | ₹26,376 |
| KVM 8 | 8 / 32 GB | 400 GB / 32 TB | ₹2,199 | ₹4,399 | ₹52,776 |

One KVM 2 costs the same machine fee whether two or five calls are running,
until capacity/bandwidth requires an upgrade. Two KVM 8 nodes cost ₹4,398/month
equivalent initially and ₹8,798/month equivalent at the listed renewal rate,
plus a load balancer/shared database or other external services. Extra nodes
must coordinate call capacity; buying nodes does not make the code distributed.

### Compare equivalent hosting scopes

| Architecture | Hosting baseline before providers/tax/operations |
| --- | --- |
| All on Vercel Pro-compatible services | $20 floor plus metered usage beyond available credit; dispatcher/worker must be adapted and budgeted |
| Entire low-volume app on one KVM 2 | ₹779 introductory / ₹1,199 renewal machine fee; backend, worker, database and website share one failure domain |
| Web/API on Vercel Pro, realtime/workers on KVM 2 | At least $20 plus ₹779 introductory / ₹1,199 renewal, before Vercel overage and shared/external data services |

A commercial website on Vercel still needs a commercial plan even after the
backend moves away. Do not compare a paid VPS plus free Hobby business frontend
against a compliant Pro setup. VPS prices do not include the operator's time,
off-host backup storage, managed database fees or a high-availability design.
The Vercel scenario tables do not include a separately hosted persistent worker
or database; include those to calculate the final hosting total.

## Configuration required

### Vercel with hosted providers

- Use Pro for commercial campaigns; enable Fluid compute for WebSockets. Start
  with the Standard 2 GB/1 vCPU allocation, verify it in project settings, and
  select a region close to the telephony, speech and database endpoints.
- Set hosted-provider selection and server-side credentials on the API and
  realtime projects. No API keys belong in browser variables or Git. The
  existing hosted-speech build path is sufficient; use its default lean build.
- Keep the two-call cap until load tests justify raising it. Enforce it globally
  across campaigns and WebSocket sessions through shared admission leases.
- Keep calls below the function deadline. The current realtime config is 300 s,
  the API config is 60 s, and the application defaults to a 300 s call cap. Paid
  function limits allow longer durations when explicitly configured, but raising
  a platform timeout alone does not change the application's call cap or recovery.
- Use pooled Postgres connections; the code currently allows up to 10 per API
  process, so instance scaling can multiply database connections quickly.
- Implement durable dispatch/refill and bounded post-call analysis with a suitable
  worker/queue/workflow service. Include its usage/hosting in the budget. The
  current standalone worker process is not automatically deployed by hosting the
  API and realtime request handlers.
- Set cost alerts and usage limits, and inspect CPU-hours, GB-hours, invocations,
  Fast Origin Transfer and Fast Data Transfer per project. Do not tune from peak
  concurrency alone.

### Hostinger VPS with hosted providers

Use a supported Linux release, SSH keys, Docker Compose or systemd, and an
HTTPS reverse proxy (Caddy/Nginx) with WebSocket upgrade support. Configure:

1. API and realtime service URLs and shared internal authentication; bind backend
   ports privately and expose HTTPS through the proxy.
2. Separate API/realtime/worker services with restart policies and health checks.
   Use the repository's pinned runtime/container versions, including Python 3.12
   for its current audio-processing code; do not assume a newer Python is compatible.
   Keep the LiveKit worker only if that playground transport is actually used;
   LiveKit service charges/hosting are additional to the direct-telephony model.
3. Postgres migrations, connection pooling, persistent data volumes and off-host
   backup/restore procedures. Use object storage for recordings rather than
   allowing recordings to fill the VPS disk.
4. A durable campaign dispatcher, retries, idempotency and shared concurrency
   limits; a continuously supervised analysis worker.
5. Firewall, OS/security updates, log rotation and alerts for CPU, RAM, event-loop
   lag, database pressure, provider errors and queue age.
6. Call-aware release/drain procedures: restarting a single node can cut active calls.

The existing development Compose stack exposes database/object-storage ports and
uses development credentials; adapt it before public deployment. An experienced
operator might complete basic setup in half a day to a day. Allow several days
for monitoring, recovery and realistic calling tests. Dispatcher engineering and
multi-node availability are additional work, not solved by server configuration.

## Campaign software and provider limits still apply

`MAX_CONCURRENT_CALLS` (default 2) is a platform-wide limit on real calls, because
every call takes a voice agent. A campaign's own "calls at the same time" setting is
held under it.

The dialer lives in `apps/api/src/campaign-dialer.ts` and is driven by events:

- Starting or resuming a campaign fills every free line behind the HTTP response.
- Each call's end (Telnyx, Plivo and Exotel webhooks, and the realtime service's
  `sessions/:id/ended`) immediately gives its line to the next contact. No timer is
  involved, so the gap between calls is the time to make one database transaction
  and one provider request.
- Claims are atomic. Each runs in one transaction under the campaign's row lock, so
  concurrent triggers cannot overbook a line or dial a contact twice. Real calls also
  take a short advisory lock for the platform-wide count.
- A contact outside their calling hours is parked in `next_attempt_at` until those
  hours open, so later passes skip them through an index.
- Starts are spaced 550 ms apart per provider, to stay under Plivo's 2 per second.
  A 429 returns the contact to the queue. Three refused starts in a row pause the
  campaign with the reason, rather than burning through the list.
- The campaign is marked completed when no contact is pending or on a call.

`campaignHeartbeat` is the safety net for what events cannot cover: a lost final
callback, a contact whose calling hours just opened, a call never analysed. It runs:

- every 30 seconds in a long-running API, including the VPS stack
  (`apps/api/src/listen.ts`);
- from Vercel Cron on Vercel Hobby. `apps/api/vercel.json` defines one
  daily job for each UTC hour. **Set `CRON_SECRET` on the API project or these requests are refused.**
- every 20 seconds per campaign while someone has that campaign's page open.

Unfinished running campaigns pick up at the next eligible calling window on the
first heartbeat after it opens. Hobby runs each cron job sometime within its hour,
so unattended campaigns can wait up to about two hours for the next invocation.
For minute-level timing with the API on Vercel Hobby, run an external scheduler
that calls `POST /api/v1/internal/campaigns/tick` every minute with
`x-internal-token`. When the campaign API runs on the VPS, its 30-second
heartbeat provides this timing.

Post-call analysis runs in the API as each call ends (`packages/analysis`), so
summaries and flags need no worker on Vercel. `apps/worker` remains useful for webhook
delivery, and picks up any call the API did not finish analysing.

The campaign page polls `GET /api/v1/campaigns/:id/live` every 2 to 5 seconds while
calls are running and only while the tab is visible. Each poll returns the status, the
calls in progress and only the rows changed since the last poll. Server-sent events
were not used because on Vercel each open connection would hold a function that would
itself have to poll the database.

Published provider limits also constrain practical concurrency:

| Provider/path | Published starting limit | Consequence |
| --- | --- | --- |
| Sarvam STT WebSocket | 20 concurrent on pay-as-you-go; 100 on listed higher self-serve tiers | 50 calls need an approved higher limit/tier; 100 leaves no spare capacity at the listed ceiling |
| Sarvam TTS WebSocket | 60 concurrent on pay-as-you-go; 200/1,000 on higher listed tiers | Count synthesis connections and bursts, not only telephone calls |
| Plivo India | 50 concurrent PSTN calls and 2 call starts/sec by default | 100 concurrent calls need an account quota increase |
| LLM service | Account/model-specific request/token limits | Check actual LLM endpoint, not speech-service quotas |

Sarvam also documents burst rejection when connections are opened too quickly,
sometimes below the listed ceilings. Pace starts and leave quota headroom.
A higher Sarvam plan can add a substantial monthly subscription; server upgrades
or credit top-ups do not automatically increase provider limits. The current
Sarvam documentation lists Pro at ₹9,999/month and Growth at ₹49,999/month;
confirm subscription credit inclusions and negotiated limits before choosing one.

## The total application bill includes providers on either host

`total application cost = hosting + database/storage/worker services not already
included + telephony/numbers + Sarvam speech + hosted LLM + applicable plan fees,
taxes and operational costs`

Vercel does not include Sarvam or Plivo minutes. A VPS does not make them free.
The site's retail call-credit price is also not the underlying infrastructure bill.

Current Sarvam API pricing documentation lists pay-as-you-go speech recognition
at **₹0.49 per audio minute** and Bulbul v4 Flash at **₹1 per 1,000 characters**.
For an example three-minute call with 1,500 generated characters:

- STT: `3 * ₹0.49 = ₹1.47` if three full audio minutes are billed.
- TTS: `1,500 / 1,000 * ₹1 = ₹1.50`.
- Speech subtotal: **₹2.97/call**, or **₹29,700 for 10,000 calls**, before GST,
  plan-specific pricing/fees/credits, telephony and LLM charges.

This is an example based on submitted duration/characters, not a fixed price
for every three-minute conversation. Confirm the rate on the actual account;
Sarvam's general product-page copy and detailed rate tables differ. Use the
current detailed API price sheet/dashboard for a purchase decision.

The repository defaults to a hosted DeepSeek model. Its bill depends on repeated
prompt/history tokens, cache hits, output/reasoning tokens, model choice and
post-call analysis. Do not substitute a reseller's token price for the direct
endpoint. Add the actual provider rates and metered tokens; they are not known
from call concurrency. The same applies to destination-specific telephony rates,
number rental, billing rounding and any higher-quota subscriptions.

## Recommendation and validation before buying

At **two concurrent calls**, do not buy KVM 4 purely for hosted speech. Start by
comparing Vercel Pro's $20 floor/actual measured usage with **KVM 2** for the
backend, or the whole application if minimising hosting spend is the priority.
A hybrid with a commercial Vercel frontend adds the Pro fee to the VPS cost.

Vercel can be convenient and economical for intermittent calls, provided dispatch
and workers are made durable. A VPS offers a predictable machine fee for sustained
calls and persistent workers, with more maintenance and a single-node failure
risk. Neither choice is automatically faster: provider latency, region, audio
processing and database round trips still matter.

Before claiming a capacity or committing to a long prepaid term:

1. Run representative calls at 2, 5 and 10 parallel sessions; only increase further
   after the previous stage has stable latency and completion rates.
2. Measure combined realtime/API CPU-seconds per call, billed instance GB-hours,
   requests and both transfer dimensions. Separate the browser and telephony lanes.
3. Soak test for the intended operating window, with the real database and enabled
   audio processing. Track p50/p95 reply latency, audio gaps and provider errors.
4. Test refill, retries, restarts and call draining. Confirm provider quotas.
5. Replace the assumptions in the formulas with observed values and recalculate.

## Primary sources

Pricing and limits checked 27 October 2026. USD and INR are left in their native
currencies; no unverified exchange-rate conversion is implied.

- [Vercel Hobby allowances and non-commercial restriction](https://vercel.com/docs/plans/hobby)
- [Vercel Pro fee, seats and monthly credit](https://vercel.com/docs/plans/pro-plan)
- [Fluid compute billing and regional CPU/memory prices](https://vercel.com/docs/functions/usage-and-pricing)
- [Mumbai unit prices](https://vercel.com/docs/pricing/regional-pricing/bom1)
- [WebSocket lifecycle and pricing](https://vercel.com/docs/functions/websockets)
- [Function limits](https://vercel.com/docs/functions/limitations)
- [Origin/data transfer accounting](https://vercel.com/docs/pricing/networking)
- [Flat Rate CDN tiers and eligibility](https://vercel.com/docs/pricing/flat-rate-cdn)
- [Hostinger India VPS plans](https://www.hostinger.com/in/vps-hosting)
- [Sarvam API pricing](https://docs.sarvam.ai/api/getting-started/pricing.mdx)
- [Sarvam account and endpoint limits](https://docs.sarvam.ai/api/getting-started/ratelimits.md)
- [Plivo account and India call limits](https://plivo.com/docs/voice/concepts/account-limits)
- [DeepSeek direct API pricing reference](https://api-docs.deepseek.com/quick_start/pricing)
