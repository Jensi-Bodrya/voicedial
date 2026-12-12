# App review — 23 October 2026

The app is suitable for continued pilot testing, but campaign operations are not ready for an unattended launch. Agent setup now requires a real business brief, supports custom conversations, and allows editing business instructions and speech configuration. Transcripts and structured results are persisted for later analysis. Audio playback, verified DND ingestion, sustained campaign scheduling, exports and automatic webhook delivery still need implementation.

This review covers the current local working tree, including pre-existing authentication and carrier changes. It does not certify the deployed site or external carrier accounts.

## Fixed during the review

- **Agents could be created with only a name and template.** Both the form and API now require business name, product/service facts, audience, objective, results to capture, follow-up handling and conversation instructions. Template/use-case mismatches are rejected. Existing incomplete drafts cannot be published until completed.
- **Sales/marketing agents lacked a business-specific prompt.** Their validated brief now reaches the live and rehearsal conversation prompts. Custom agents derive result fields from the requested results. The dropdown says **Create customised agent**. Promotional delivery remains explicitly unavailable in this pilot rather than being presented as a supported launch path.
- **Editing and publishing could use different information.** Draft editing now saves the name, spoken identity, business brief, instructions and speech settings. Testing/publishing requires saving first. Published versions freeze the brief, approved knowledge and resolved speech settings so later draft edits do not change an existing campaign version.
- **Free speech configuration was missing.** Agents can choose optional CPU Whisper + Edge online voices, language, voice and speed. The API verifies host readiness before publication or a voice session. Drafts remain editable while the host is unavailable. Speech usage records actual providers and zero speech API cost, without treating LLM or phone usage as free. See the setup guide.
- **Campaign creation silently selected resources and supplied demo business/budget values.** Creation now requires explicit published agent version, contact list, caller ID, principal entity, purpose, budget and calling schedule. Server validation rejects invalid schedules, budgets and references outside the workspace. Material edits invalidate approval.
- **Campaign checks accepted invented DND references or insufficient consent.** Readiness now requires list-bound, unexpired evidence and per-contact purpose-specific consent. CSV consent needs a source, purpose and valid prior timestamp. Sales/marketing cannot bypass the promotional block by choosing a service campaign category. Calling windows and suppression are checked again before dispatch. The unfinished DND upload returns an unavailable response instead of manufacturing evidence.
- **Caller opt-outs were not reliably stored.** An opt-out now persists the call outcome and suppression entry idempotently. A later ended event preserves it. Test calls link to a contact and reject suppressed destinations.
- **Partial analysis writes could make a call appear permanently processed.** Each call's structured results, evidence, review task and quality summary are now written in one transaction with a per-call lock. Transcript reads use sequence order.
- **Realtime uploads ignored some API failures.** Transcript writes now check responses and retry transient errors using the existing call/sequence deduplication key. Permanent failures are logged. Usage failures are logged without unsafe retries that could double-count charges. Free speech traces now record the actual provider, model and voice.
- **Gemini post-call analysis used the wrong provider endpoint.** Extraction now supports Google's request/response format and rejects unknown providers instead of sending their credentials to a default host. Draft conversations also exclude unapproved/foreign-workspace knowledge, and knowledge writes check agent ownership.
- **Recording and integration flows claimed success without usable output.** The worker no longer creates a fictitious recording row. Recording playback and export endpoints report unavailable instead of returning fabricated URLs. Webhook testing is an explicitly signed payload preview and does not mark a message delivered.
- **Analytics mixed browser tests into telephone-call results and costs.** Phone-call metrics now use a consistent population. Language distribution is labelled as turns, costs as estimates, and missing latency as no samples. Call details expose the version, objective, ordered transcript, stored summary, evidence and usage availability.
- **Onboarding advanced without completing its steps.** Steps now accept the relevant inputs and the API checks readiness before advancing. Demo contact recipients, prefilled survey responses, internal product jargon, unsupported recording/export promises and joke login copy were removed or reduced.
- **The agent setup form stretched the agent list into an oversized column.** Creation now opens as a full-width collapsible setup form. Required business details and speech controls are grouped with normal labels and concise guidance.

## Remaining findings

### P1 — Campaign scheduling, retries and budget enforcement are incomplete

`tickCampaign` is called on start/resume rather than by a durable scheduler that advances the entire audience as calls finish. Retry/frequency checks and a positive budget cap are not a real reservation/settlement system. The console must not be described as unattended campaign automation until these are implemented and verified, including restart recovery and concurrent dispatch limits.

### P1 — Verified DND evidence ingestion is absent

The previous upload route fabricated an artifact. It is now blocked. A real upload, validation, list-hash binding, expiry and approval process is needed before campaign delivery can legitimately pass its gate. Do not bypass this with a placeholder artifact ID.

### P1 — Audio recording storage, playback and retention are absent

Call transcripts, versions, dialogue state, structured fields, quoted evidence and usage entries are stored. Carrier recording callbacks may contain metadata, but there is no completed recording download/object-storage pipeline, authorised playback URL or retention-deletion job. The UI reports audio unavailable. This is the main remaining gap in the answer to “are we storing call details properly?”

### P1 — Saving a caller ID does not verify carrier approval

The current phone-number setup can mark a supplied number approved locally. It does not establish ownership or provider/compliance approval with the carrier. Provider-backed verification or a controlled administrator approval workflow is needed before customer self-service delivery.

### P2 — Automatic webhook delivery and CSV export are unfinished

The worker queues webhook delivery records, but there is no complete HTTP delivery/retry executor. The preview is usable for inspecting the payload only. CSV export does not generate a file. These flows now expose their limitations; implementing delivery and export remains separate work.

### P2 — Callback, booking and transfer requests need an operations workflow

Agents can capture a customer's requested callback or escalation, but there is no complete callback queue, calendar booking, CRM integration or live transfer flow. Business instructions and prompts tell agents to record manual follow-up without inventing completed actions or promising availability.

### P2 — Template questions and analytical depth need refinement

Custom result labels are supported, but template question/field editing has no full UI. The feedback template's fixed “issue resolved” field may be unsuitable for a purchase-only survey. Sentiment remains unknown and topics empty in the basic analysis pipeline; campaign-level segmentation and richer custom-outcome reporting are not implemented. An analysed/unanalysed call has no complete re-analysis UI. These should not be presented as completed analysis features.

### P2 — Recovery after a sustained API outage is incomplete

Transcript writes retry transient errors and are deduplicated. There is no durable local spool for failures that outlast those retries or a crashed realtime process. Usage uploads still need idempotency keys and replay support. Failure logging makes these visible, but reliable recovery across host/API outages requires further implementation.

### P2 — Free speech needs deployment and accuracy evaluation

The optional stack is implemented and was exercised locally. Enabling it on a deployed workspace requires optional packages, cached models and matching API/realtime configuration. Edge depends on an unofficial online service. A Hindi synthetic transcript contained spelling errors. Hinglish, Gujarati, noisy telephone audio, accents, CPU latency and concurrent capacity require representative evaluation. Free speech currently uses the Standard connection; LiveKit/native experiments are separate.

## Page coverage

All 24 page routes were inspected in source and visited in the local browser. Dynamic pages used synthetic review records in an isolated PostgreSQL database.

- `/`: checked navigation, CTA and unsupported product claims; copy simplified.
- `/product`: checked feature claims and internal terminology; copy simplified.
- `/pricing`: clarified pilot scope and cost language.
- `/languages`: reviewed supported languages and Gujarati beta status.
- `/security-and-compliance`: removed unsupported recording/retention claims and explained current availability.
- `/use-cases/customer-feedback`: checked the described outcome and evidence claims.
- `/use-cases/service-follow-up`: reviewed scope and follow-up promises.
- `/request-pilot`: inspected the request form and API path.
- `/login`: checked local sign-in presentation and Clerk/local branching; removed joke copy.
- `/sign-up`: inspected authentication entry and layout. Production Clerk login was not exercised.
- `/playground`: checked custom-agent entry, saved speech selection, disabled unavailable connections, typed rehearsal and fallback labels. No microphone permission was requested during this review.
- `/app`: reviewed overview counts, recent calls and empty state.
- `/app/onboarding`: checked required setup data and step completion gates.
- `/app/agents`: created a custom sales draft, verified required fields, then published a completed setup.
- `/app/agents/[id]`: edited and saved a speech profile, checked dirty-state publishing controls and captured result labels.
- `/app/contacts`: reviewed CSV validation, consent evidence and removal of demo recipients.
- `/app/campaigns`: checked explicit resource/purpose/budget selection and empty state.
- `/app/campaigns/[id]`: checked audience count, readiness blockers, approval and launch controls.
- `/app/calls`: reviewed published-agent selection and test-call controls.
- `/app/calls/[id]`: viewed an analysed synthetic call with transcript, fields, evidence, version and usage.
- `/app/review`: inspected the review queue and field-level confirmation/correction flow.
- `/app/analytics`: checked metric populations, missing-data labels and estimated costs.
- `/app/integrations`: checked saved subscriptions and signed payload preview; automatic delivery is labelled unavailable.
- `/app/settings`: reviewed provider/readiness and caller-ID setup; added free speech status. Carrier approval remains the gap described above.

Representative mobile checks at 390 × 844 covered home, agent creation, campaigns, playground and login with no horizontal overflow. Desktop screenshots and browser snapshots were inspected for spacing, hierarchy and unnecessary copy. This is representative responsive coverage, not a complete device matrix.

## Verification

- TypeScript checks passed for web and API.
- Domain: 97 tests passed. Worker: 10 tests passed, including the pipeline against the isolated database and Gemini request routing.
- Browser smoke/configuration: 5 tests passed, including required business inputs and editable speech profiles.
- Realtime: all 94 tests passed. Coverage includes free adapter selection, cancellation, long-playback timeouts, failure handling, transcript retries and usage provider attribution.
- API: all 96 tests passed after reconciling the country-routing test with the concurrent Plivo integration while retaining explicit Exotel coverage. The agent/business/speech tests all passed.
- Real optional stack: prepared base + small CPU models; all six configured Edge voices appeared in the live catalogue; English and Hindi synthetic audio completed an Edge → PCM → Whisper round trip. No customer audio or paid phone calls were used.
- A synthetic Standard voice session also ran through API → realtime → stored call record. It returned 583,040 bytes of PCM, recognised “Please call me tomorrow afternoon.”, persisted three transcript turns, ended as completed and recorded both free speech providers at zero speech API cost. This caught and fixed a timeout that incorrectly counted long audio playback as network time.
- `git diff --check` passed. Existing/concurrent authentication and carrier work was preserved.

No production deployment, production Clerk sign-in, billable carrier call or production recording retrieval was performed. These results establish local implementation and regression coverage, not launch readiness.
