<div align="center">

# VoiceDial

### Voice conversations that turn outreach into useful answers.

Build an AI voice agent, shape a campaign around a real goal, and review what people said from one workspace.

<p>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white">
  <img alt="Next.js" src="https://img.shields.io/badge/Next.js-000000?style=for-the-badge&logo=nextdotjs&logoColor=white">
  <img alt="Python" src="https://img.shields.io/badge/Python-3776AB?style=for-the-badge&logo=python&logoColor=white">
  <img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-4169E1?style=for-the-badge&logo=postgresql&logoColor=white">
</p>

</div>

---

## The workspace

VoiceDial is a voice outreach platform for designing, running, and learning from outbound conversations. The workspace brings campaign setup and day-to-day operations together, so teams can move from an agent idea to reviewed call evidence in a clear flow.

<div align="center">
  <img src="docs/assets/voicedial-homepage.png" alt="VoiceDial product homepage, with campaign navigation, a voice preview, and links to the playground and pilot setup" width="100%">
  <sub>VoiceDial's product interface · voice preview and campaign entry points</sub>
</div>

## From idea to insight

| 01 · Design | 02 · Prepare | 03 · Run | 04 · Review |
| --- | --- | --- | --- |
| Create an agent around your business, audience, and objective. Set the voice, language, introduction, and questions. | Add contacts, choose a calling window, rehearse the conversation, and check campaign settings. | Launch or pause a campaign and follow its progress, call attempts, and delivery status. | Read transcripts, inspect extracted answers and confidence, and use analytics to plan the next round. |

## A closer look

- **Agent studio** — Start from a template or build a custom voice agent. Edit its conversation brief, business context, voice, and languages, then simulate the flow before using it in a campaign.
- **Campaign controls** — Choose an audience and calling schedule, review the plan, and keep control over when a campaign starts or pauses.
- **Contacts and call history** — Keep outreach contacts organized and inspect individual call outcomes, transcripts, and captured evidence.
- **Review queue** — Check extracted responses alongside the original conversation, including confidence, before acting on uncertain answers.
- **Analytics** — See answer rates, usable completions, language mix, campaign progress, and estimated usage in one operational view.
- **Workspace tools** — Manage numbers and credits, integrations, settings, and organization access from the same console.
- **Voice playground** — Try browser voice sessions and conversation paths while shaping an agent.

## Built for real conversations

VoiceDial combines a deterministic conversation controller with typed language-model actions, streaming speech generation, and realtime speech recognition. The realtime service handles caller audio and turn boundaries, including interruptions. A provider adapter layer connects the application to supported telephony and speech services, while PostgreSQL stores workspace, campaign, and audit data and S3-compatible storage holds call evidence.

The system is organized as a pnpm workspace with a Next.js web app, Fastify API, background worker, Python realtime service, and shared packages for domain logic, contracts, authentication, analysis, persistence, and observability.

```text
apps/
  web         Next.js product experience
  api         Fastify control API
  worker      Background jobs and exports
  realtime    Python voice and media service
packages/
  domain · contracts · database · auth · analysis · observability · ui
infra/        Local services, containers, and deployment configuration
docs/         Architecture decisions, setup guides, and operating notes
```

## Run locally

### Prerequisites

- Node.js 22 or later
- pnpm 9.15.4
- Docker Desktop (for local PostgreSQL and object storage)

### Start the workspace

```bash
cp .env.example .env
docker compose -f infra/docker-compose.yml up -d postgres minio
pnpm install
pnpm db:migrate
pnpm seed
```

In separate terminals, start the web app and supporting services:

```bash
pnpm --filter @voice/api dev
pnpm --filter @voice/web dev
pnpm --filter @voice/worker dev
```

Open `http://localhost:3000` to explore the web experience. Optional local realtime service:

```bash
pnpm --filter @voice/realtime dev
```

The repository includes fake-provider configuration for local development and automated checks. To connect live telephony, speech, or language-model providers, configure their keys in your local `.env` file and follow the relevant guides in [`docs/pilot`](docs/pilot). Keep provider credentials out of source control.

## Technology

| Area | Tools |
| --- | --- |
| Web experience | Next.js 15, React 19, TypeScript |
| API and jobs | Fastify, Node.js, pnpm workspaces |
| Realtime voice | Python, FastAPI, Pipecat |
| Data and evidence | PostgreSQL, S3-compatible object storage |
| Voice and telephony | Provider adapters for speech, LLM, and calling services |

## Project notes

- Local and CI workflows are designed to use fake providers by default, so tests do not require billed telephony or speech calls.
- Operational requirements and provider setup live in [`docs/pilot`](docs/pilot).
- Environment-specific configuration belongs in `.env`; never commit real keys or customer data.

## License

No license file is currently included. All rights are reserved unless a license is added to this repository.
