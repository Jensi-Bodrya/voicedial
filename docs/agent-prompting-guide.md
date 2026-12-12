# Building voice agents that sound human

This is the source of truth for how VoiceDial agents are specified, prompted and tested. The spec templates (`packages/domain/src/prompt/spec-templates.ts`), the generator prompt (`generator.ts`) and the linter (`lint.ts`) follow it. Change this document when you change them.

## Decisions

| Question | Decision |
|---|---|
| Speech stack | Sarvam stays the default: `saaras:v4` STT (codemix for Hinglish) and `bulbul:v4-flash` TTS. It has Indic-native voices tuned per use case, an Indian number/₹ normalizer that is always on for v4-flash, and India-hosted latency. ElevenLabs and Cartesia are candidates for a later per-language A/B test, not a replacement. |
| Prompt format | ElevenLabs-style sectioned markdown (Personality, Environment, Tone, Goal, Guardrails), plus Sarvam's rules (separate greeting, one goal per agent, declarative steps, explicit unhappy paths) and OpenAI Realtime's variety rule. |
| Builder | Describe the agent → AI drafts a spec → structured editor with live review → simulated callers → publish. Modelled on Sarvam's Genie and ElevenLabs' templates and tests. |
| Being an AI | Natural and honest. No scripted "I am an AI assistant" opener by default; the agent introduces itself by persona name. If a caller sincerely asks, it says it is an AI in one sentence and carries on. It never claims to be human. Agents can opt into an upfront disclosure (the payment reminder template does). |

## The agent spec

`AgentSpec` (`packages/contracts/src/agent-spec.ts`) is what a business edits:

- **persona**: name, gender (drives Hindi verb agreement: बोल रही/रहा हूँ), role, and how they *sound* (audible habits, not adjectives).
- **tone**, **direction** (outbound/inbound), **context** (who is called and why).
- **goal** and **done_when**: one goal per agent.
- **steps**: 3 to 6 declarative steps. Say what to achieve and confirm, not the exact lines.
- **facts**: the only facts the agent may state. Approved knowledge entries are appended.
- **unhappy_paths**: busy, not interested, wrong person, unknown question (good defaults if blank), plus custom ones.
- **guardrails**: the business's own rules. Platform rules are always added and cannot be removed.
- **greeting**: one opening line per language, with `{{variables}}`.
- **outcomes** and **success_rule**: what to capture, and which outcome means the call succeeded.
- **variables**: per-contact values. Campaign CSV columns with the same name (snake_cased) fill them; only declared variables reach the model.
- **disclosure**: `on_ask` (default) or `upfront`, plus an optional recording notice.
- **languages**: start (always the speech language) and allowed.

## The compiled prompt

`compileSystemPrompt` produces, in this order (static first, so providers can cache the prefix):

1. **Voice rules** (platform, `voice-layer.ts`): live phone call; transcripts may contain errors; one or two sentences, one question; react before moving on and vary wording; acknowledge a detail in a word or two and carry on, never going quiet to note it; re-introduce in one line if the opening was cut off; no markdown or symbols; mirror the caller's language, never switch because of accent; Hindi in Devanagari with English words in Latin; आप/जी and persona-gendered verbs; numbers as digits in Indian format; greet once; don't repeat after an interruption; only stated facts; honest about being an AI; stop on request.
2. **Output format**: JSON with `speech_text` first, so speech can stream to TTS while the rest generates.
3. **Business sections**: Personality, Environment, Tone, Goal and Steps, What to learn from the call, How to sell on this call (sales agents only), Facts, When things go off-script, Guardrails.
4. **Call data**: resolved variables and the IST date, weekday and time of day, marked as data rather than instructions.

Agents that place calls are also told, in Environment, to say a brief goodbye and end the call when a voicemail greeting or automated menu answers, without leaving a message.

The whole call (up to 80 turns) is sent as real alternating user/assistant messages, so details given early are never forgotten. Agent turns are replayed as the JSON the model produces; an interruption is told to the model in the caller's next message.

## Sales calls

An agent is a sales agent when its use case is `sales_outreach` or `lead_qualification`, or it is a custom outbound agent whose role, goal or context talks about selling (`isSalesSpec` in `compile.ts`). Those agents get a platform section, **How to sell on this call**, that businesses cannot remove:

- Four stages, each earned before the next: open and ask for a minute, understand their situation, connect one benefit to what they said, then ask for the next step.
- No request for a meeting, a purchase or any commitment in the first two turns, or before the caller has shared a need.
- Interest is judged from the conversation and recorded as an outcome; the agent never asks "are you interested?".
- A first "not interested" gets one light question to understand it, then a warm close. A business's own `not_interested` instruction replaces this.

Outcomes are described to every agent as notes for the call record rather than a questionnaire, so an outcome such as "Interest level" is inferred, not asked. Values marked `confirm` are said back once, briefly.

The generator shows the drafting model the sales template when a description reads like sales (`guessUseCase`), and the linter warns when a sales agent's opening or first two steps ask for interest or a meeting.

## Writing for Indian speech

- **Script**: Bulbul v4 is trained on native scripts. Write "आपका order confirm हो गया है।", not "Aapka order confirm ho gaya hai". The linter warns on romanized Hindi greetings.
- **Numbers**: leave them as digits with Indian grouping (₹1,50,000). Do not spell them out; v4-flash normalizes them.
- **Formality**: आप and जी by default. Use तुम only for young, casual brands.
- **Code-mixing**: English for commerce words (order, payment, EMI, OTP), Hindi for greetings and empathy. Avoid stiff "shuddh" Hindi.
- **Pace**: templates default to 0.92, Sarvam's recommendation for telephony support flows.

## What the runtime does for human-likeness

- **Greeting**: the business's line, spoken exactly, with no model call, so it is instant and on-brand. On a phone call the agent gives the line a beat to open (`GREETING_LEAD_MS`) and, on calls it placed, waits up to `GREETING_HELLO_WAIT_MS` for the person's "hello" before speaking. That hello is a cue to start, not a turn to answer. A "hello" said over the opening does not cut it off; real words do.
- **Never silent**: a reply that is dropped before anyone hears it (the caller made a sound while it was being prepared) is given as soon as the line is quiet, with everything the caller said. A reply still being prepared is only dropped for recognised words or `BARGE_IN_THINKING_MS` of clear voice. Clear speech with no recognisable words gets one "sorry, could you say that again?" (`UNCLEAR_MIN_SPEECH_MS`). A lost "audio played" report from the phone network stops being waited for once the audio must have finished.
- **After an interruption**: the agent stops at once and answers what the caller said, opening with a word or two of acknowledgement. The cut-off line's voice connection is closed in the background and a fresh one is opened straight away, so the reply never queues behind it. If the caller's sound turns out to be nothing answerable (a cough, "hmm", background voices), the agent picks the call back up after `CUT_OFF_RESUME_MS` of quiet instead of waiting for the silence nudge.
- **Echo**: recognised words that are mostly the agent's own current line (its voice coming back from a speakerphone) do not count as an interruption.
- **Safety lines**: opt-out, wrong person, call limits and silence endings come from localized phrase banks (`phrases.ts`) without the model. They need native-speaker review before changes.
- **Honesty**: "are you a bot?" turns are buffered, not streamed, so a reply that claims to be human is replaced before anyone hears it (`claimsToBeHuman`).
- **Filler**: off by default (`FILLER_AFTER_MS=0`). When enabled, a reply that has not started in time gets a short "हम्म," or "Hmm," (at most one per turn, never in the transcript). It is off because the filler marks the reply as started: a sound from the caller after it drops their question unanswered.
- **Silence**: after about 8 s of quiet the agent nudges ("हैलो, क्या आप मुझे सुन पा रहे हैं?"), nudges once more, then closes politely.
- **Language switching**: multilingual agents listen with language detection; an explicit request ("hindi mein baat karo", "speak in English") switches at once, and detected language switches after two confident turns. Hindi and Hinglish count as one family. TTS reconnects with the new language before the next reply.
- **Backchannels**: "haan", "जी", "अच्छा", "ठीक है" and similar do not interrupt the agent.

## Testing an agent

1. **Review panel**: the linter flags placeholders, undeclared variables, long or multi-question greetings, romanized Hindi, gender mismatches, rules that would make the agent deny being an AI, missing outcomes, and prompts over about 2,000 tokens.
2. **Playground**: talk to the draft in the browser in every language it allows.
3. **Simulated callers** (`simulation.ts`): an LLM plays twelve everyday callers (cooperative, busy, wrong person, "kya aap robot ho?", switches to English, upset, off-topic question, opt-out, an immediate "not interested", sceptical and asking about price, giving details slowly, elderly), and a separate judge scores each call against the goal, the rules and the scenario.
4. **Test call**: publish and call an allowlisted phone.
5. **After calls**: the worker writes a two-sentence summary, the caller's sentiment, topic tags, and whether the success rule was met (`_goal_achieved`).

## Compliance notes (verify with counsel)

- **US**: the FCC treats AI voices as "artificial" under the TCPA (consent required). Utah requires disclosure when asked. **EU**: AI Act Article 50 requires telling people they are talking to an AI (from August 2026). Use `upfront` disclosure for these markets.
- **India**: no AI-specific calling rule found yet. TCCCPR governs promotional (140-series) and service (1600-series) calls, and consent and DND scrubbing. RBI recovery rules limit collections calls to 8 AM to 7 PM and forbid intimidation. DPDP Rules phase in through 2027.
- Only declared variables are sent to the LLM provider. Phone-number columns are never copied into session config.

## Sources

- ElevenLabs Agents: prompting guide, conversation flow, dynamic variables, agent testing, expressive mode (elevenlabs.io/docs/eleven-agents).
- Sarvam Voice Agents: build overview, instructions, prompt practices, multi-state agents, conversation settings, speakers and voice, variables, Genie, build loop (docs.sarvam.ai/voice-agents/build); Bulbul v4 Flash best practices; streaming TTS reference (preprocessing always on for v4-flash; `dict_id` pronunciation dictionaries).
- OpenAI Realtime Prompting Guide; Vapi prompting guide and voice pipeline config; LiveKit prompting docs; Pipecat's voice AI primer (voiceaiandvoiceagents.com); Bolna's multilingual prompt guide; Softcery's voice prompt engineering notes.
- Practitioner reports: Hacker News threads 47224295 and 46380399; Vapi and Retell community forums. Reddit and X could not be crawled.
- Vendor benchmarks (treat with caution): Caller.Digital Indic TTS and 8 kHz studies; Gnani TTS formatting rules.
