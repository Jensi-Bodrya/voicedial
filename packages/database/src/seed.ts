import { createHash, randomBytes, scryptSync } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as s from './schema.js';
import { encryptString, hmacPhone } from './crypto.js';

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

const masterKey =
  process.env.ENCRYPTION_MASTER_KEY ??
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const hmacKey = process.env.PHONE_HMAC_KEY ?? 'dev-phone-hmac-key-change-me';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL required');
  const client = postgres(url, { max: 1 });
  const db = drizzle(client);

  const orgId = 'org_demo00000001';
  const userId = 'usr_demo00000001';
  const reviewerId = 'usr_review000001';
  const agentId = 'agt_feedback0001';
  const agentVersionId = 'agv_feedback0001';
  const lpId = 'lpr_en0000000001';
  const lpvId = 'lpv_en0000000001';
  const listId = 'lst_consented001';
  const campaignId = 'cmp_pilot000001';
  const numberId = 'num_exophone0001';
  const callComplete = 'call_complete0001';
  const callReview = 'call_review00001';

  await db.insert(s.organisation).values({
    id: orgId,
    name: 'Narmada Retail',
    website: 'https://narmada.example',
    industry: 'ecommerce',
    timezone: 'Asia/Kolkata',
    country: 'IN',
  }).onConflictDoNothing();

  await db.insert(s.user).values([
    {
      id: userId,
      email: 'demo@voice.local',
      name: 'Asha Patel',
      passwordHash: hashPassword('demo-password'),
    },
    {
      id: reviewerId,
      email: 'reviewer@voice.local',
      name: 'Kabir Shah',
      passwordHash: hashPassword('demo-password'),
    },
  ]).onConflictDoNothing();

  await db.insert(s.membership).values([
    { organisationId: orgId, userId, role: 'OWNER', status: 'active' },
    { organisationId: orgId, userId: reviewerId, role: 'REVIEWER', status: 'active' },
  ]).onConflictDoNothing();

  await db.insert(s.onboardingState).values({
    organisationId: orgId,
    currentStep: 'complete',
    selectedTemplate: 'customer_feedback',
    answersJson: {
      businessName: 'Narmada Retail',
      role: 'cx',
      templateKey: 'customer_feedback',
      purpose: 'post_transaction_feedback',
      languages: ['en-IN', 'hi-IN', 'hinglish-IN'],
    },
    completedAt: new Date(),
  }).onConflictDoNothing();

  const goal = {
    schema_version: 1,
    goal_type: 'customer_feedback',
    completion_rule: 'all_required_or_explicitly_skipped',
    max_turns: 18,
    max_duration_seconds: 300,
    fields: [
      { id: 'satisfaction', label: 'Overall satisfaction', type: 'rating', required: true, constraints: { min: 1, max: 5 }, confirmation: 'always', max_attempts: 2 },
      { id: 'issue_resolved', label: 'Was the issue resolved?', type: 'boolean', required: true, confirmation: 'on_low_confidence', max_attempts: 2 },
      { id: 'comment', label: 'Additional feedback', type: 'free_text', required: false, confirmation: 'never', max_attempts: 1 },
    ],
  };

  await db.insert(s.agent).values({
    id: agentId,
    organisationId: orgId,
    name: 'Post-delivery feedback',
    templateKey: 'customer_feedback',
    status: 'PUBLISHED',
    currentDraftJson: { goal, identity: 'Narmada support' },
  }).onConflictDoNothing();

  const openGoal = {
    schema_version: 1,
    goal_type: 'open_conversation',
    completion_rule: 'all_required_or_explicitly_skipped',
    max_turns: 24,
    max_duration_seconds: 300,
    fields: [
      { id: 'notes', label: 'Conversation notes', type: 'free_text', required: false, confirmation: 'never', max_attempts: 1 },
    ],
  };
  await db.insert(s.agent).values({
    id: 'agt_openconv0001',
    organisationId: orgId,
    name: 'Open conversation',
    templateKey: 'open_conversation',
    status: 'DRAFT',
    currentDraftJson: { goal: openGoal, identity: 'VoiceDial voice' },
  }).onConflictDoNothing();

  await db.insert(s.agentVersion).values({
    id: agentVersionId,
    agentId,
    organisationId: orgId,
    versionNo: 1,
    contentHash: createHash('sha256').update(JSON.stringify(goal)).digest('hex'),
    goalSchemaJson: goal,
    policyJson: { disclosureRequired: true, optOutHonored: true },
    publishedBy: userId,
  }).onConflictDoNothing();

  await db.insert(s.languageProfile).values({
    id: lpId,
    agentId,
    organisationId: orgId,
    profileKey: 'en-IN',
    draftConfigJson: { voice: 'bulbul-en-in' },
  }).onConflictDoNothing();

  await db.insert(s.languageProfileVersion).values({
    id: lpvId,
    languageProfileId: lpId,
    organisationId: orgId,
    versionNo: 1,
    locale: 'en-IN',
    status: 'GA',
    sttRouteJson: { provider: 'sarvam', model: 'saaras:v3-realtime' },
    ttsRouteJson: { provider: 'sarvam', model: 'bulbul:v3' },
    promptExamplesJson: [],
    disclosureText:
      'Hello, this is an AI assistant calling on behalf of Narmada Retail. This call may be recorded. You can ask me to stop at any time.',
    normalizationJson: {},
    contentHash: 'lpv1',
  }).onConflictDoNothing();

  await db.insert(s.knowledgeEntry).values({
    id: 'kno_hours0000001',
    organisationId: orgId,
    agentId,
    title: 'Delivery window',
    questionPatternsJson: ['delivery hours', 'when will it arrive'],
    approvedAnswer: 'Deliveries run 9am to 8pm, Monday to Saturday.',
    status: 'approved',
  }).onConflictDoNothing();

  const phones = [
    { id: 'ctc_riya00000001', phone: '+919876543210', name: 'Riya Shah', locale: 'hinglish-IN' },
    { id: 'ctc_arjun0000001', phone: '+919812345678', name: 'Arjun Mehta', locale: 'hi-IN' },
    { id: 'ctc_nina00000001', phone: '+919900112233', name: 'Nina Dsouza', locale: 'en-IN' },
  ];
  for (const p of phones) {
    await db.insert(s.contact).values({
      id: p.id,
      organisationId: orgId,
      phoneE164Encrypted: encryptString(p.phone, masterKey),
      phoneHash: hmacPhone(p.phone, hmacKey),
      name: p.name,
      localeHint: p.locale,
      customFieldsJson: { order_id: 'ORD-1234' },
    }).onConflictDoNothing();
    await db.insert(s.consentEvidence).values({
      id: `cns_${p.id.slice(4)}`,
      organisationId: orgId,
      contactId: p.id,
      purpose: 'post_transaction_feedback',
      source: 'checkout_form',
      wordingVersion: 'consent-v1',
      capturedAt: new Date('2026-08-01T00:00:00Z'),
    }).onConflictDoNothing();
  }

  await db.insert(s.contactList).values({
    id: listId,
    organisationId: orgId,
    name: 'August consented deliveries',
    sourceHash: 'csv-seed',
    validCount: 3,
    status: 'ready',
  }).onConflictDoNothing();

  for (const p of phones) {
    await db.insert(s.contactListMember).values({
      contactListId: listId,
      contactId: p.id,
      organisationId: orgId,
      rowDataJson: { order_id: 'ORD-1234' },
    }).onConflictDoNothing();
  }

  await db.insert(s.phoneNumber).values({
    id: numberId,
    organisationId: orgId,
    provider: 'exotel',
    e164: '+912261234567',
    direction: 'outbound',
    complianceStatus: 'approved',
    capabilitiesJson: { agentstream: true },
  }).onConflictDoNothing();

  await db.insert(s.scrubRun).values({
    id: 'scr_manual000001',
    organisationId: orgId,
    inputHash: 'seed',
    provider: 'manual',
    artifactKey: 'seed/dnd-receipt.txt',
    resultCountsJson: { clean: 3, dnd: 0 },
    validUntil: new Date('2026-12-01T00:00:00Z'),
  }).onConflictDoNothing();

  const purpose = {
    category: 'service',
    principalEntity: 'Narmada Retail Pvt Ltd',
    disclosure: true,
    scrubRunId: 'scr_manual000001',
  };
  const schedule = { timezone: 'Asia/Kolkata', daysOfWeek: [1, 2, 3, 4, 5, 6], startHour: 10, endHour: 19 };
  const budget = { currency: 'INR', maxAmount: 5000, reservedAmount: 120, spentAmount: 86.4 };

  await db.insert(s.campaign).values({
    id: campaignId,
    organisationId: orgId,
    name: 'August delivery feedback',
    status: 'PAUSED',
    agentVersionId,
    contactListId: listId,
    phoneNumberId: numberId,
    scheduleJson: schedule,
    retryJson: { busyRetries: 1, noAnswerRetries: 1 },
    budgetJson: budget,
    purposeJson: purpose,
    approvedHash: 'seed-approved',
    concurrency: 2,
  }).onConflictDoNothing();

  await db.insert(s.campaignApproval).values({
    id: 'apr_seed00000001',
    campaignId,
    organisationId: orgId,
    contentHash: 'seed-approved',
    classification: 'service',
    evidenceJson: purpose,
    decision: 'approved',
    decidedBy: userId,
  }).onConflictDoNothing();

  for (const p of phones) {
    await db.insert(s.campaignContact).values({
      id: `cc_${p.id.slice(4)}`,
      organisationId: orgId,
      campaignId,
      contactId: p.id,
      status: p.id === 'ctc_nina00000001' ? 'PENDING' : 'COMPLETED',
      attemptCount: p.id === 'ctc_nina00000001' ? 0 : 1,
      terminalOutcome: p.id === 'ctc_nina00000001' ? null : 'COMPLETED',
    }).onConflictDoNothing();
  }

  await db.insert(s.callAttempt).values([
    {
      id: callComplete,
      organisationId: orgId,
      campaignContactId: 'cc_riya00000001',
      campaignId,
      contactId: 'ctc_riya00000001',
      attemptNo: 1,
      idempotencyKey: 'cc_riya00000001:1',
      direction: 'OUTBOUND',
      state: 'COMPLETED',
      providerCallId: 'fake_complete_1',
      provider: 'fake',
      startedAt: new Date('2026-09-01T04:30:00Z'),
      answeredAt: new Date('2026-09-01T04:30:08Z'),
      endedAt: new Date('2026-09-01T04:33:12Z'),
      durationSeconds: 184,
      outcome: 'COMPLETED',
      agentVersionId,
      languageProfileVersionId: lpvId,
    },
    {
      id: callReview,
      organisationId: orgId,
      campaignContactId: 'cc_arjun0000001',
      campaignId,
      contactId: 'ctc_arjun0000001',
      attemptNo: 1,
      idempotencyKey: 'cc_arjun0000001:1',
      direction: 'OUTBOUND',
      state: 'COMPLETED',
      providerCallId: 'fake_review_1',
      provider: 'fake',
      startedAt: new Date('2026-09-01T05:00:00Z'),
      answeredAt: new Date('2026-09-01T05:00:06Z'),
      endedAt: new Date('2026-09-01T05:01:40Z'),
      durationSeconds: 94,
      outcome: 'PARTIAL',
      agentVersionId,
      languageProfileVersionId: lpvId,
    },
  ]).onConflictDoNothing();

  await db.insert(s.callTurn).values([
    { id: 'trn_1', callId: callComplete, organisationId: orgId, sequenceNo: 1, speaker: 'agent', verbatimText: 'Hello, this is an AI assistant calling on behalf of Narmada Retail. This call may be recorded.', normalizedText: 'Hello, this is an AI assistant calling on behalf of Narmada Retail. This call may be recorded.', language: 'en-IN', startMs: 0, endMs: 6200, interrupted: false, latencyJson: { tts_first_byte_ms: 180 } },
    { id: 'trn_2', callId: callComplete, organisationId: orgId, sequenceNo: 2, speaker: 'caller', verbatimText: 'Haan, boliye.', normalizedText: 'Haan, boliye.', translatedText: 'Yes, go ahead.', language: 'hinglish-IN', confidence: 0.92, startMs: 6400, endMs: 7800, interrupted: false },
    { id: 'trn_3', callId: callComplete, organisationId: orgId, sequenceNo: 3, speaker: 'agent', verbatimText: 'On a scale of one to five, how satisfied were you with the delivery?', language: 'en-IN', startMs: 8000, endMs: 12500, interrupted: true, latencyJson: { barge_in_ms: 140 } },
    { id: 'trn_4', callId: callComplete, organisationId: orgId, sequenceNo: 4, speaker: 'caller', verbatimText: 'Rating four de do. Packaging damaged tha.', normalizedText: 'Rating four de do. Packaging damaged tha.', translatedText: 'Give a rating of four. The packaging was damaged.', language: 'hinglish-IN', confidence: 0.88, startMs: 11000, endMs: 15000, interrupted: false },
    { id: 'trn_5', callId: callComplete, organisationId: orgId, sequenceNo: 5, speaker: 'agent', verbatimText: 'Just to confirm, overall satisfaction is four. Is that right?', language: 'en-IN', startMs: 15200, endMs: 18500, interrupted: false },
    { id: 'trn_6', callId: callComplete, organisationId: orgId, sequenceNo: 6, speaker: 'caller', verbatimText: 'Haan, four.', normalizedText: 'Haan, four.', language: 'hinglish-IN', confidence: 0.95, startMs: 18600, endMs: 19800, interrupted: false },
  ]).onConflictDoNothing();

  await db.insert(s.feedbackResult).values({
    id: 'fbr_complete0001',
    callId: callComplete,
    organisationId: orgId,
    status: 'COMPLETE',
    usable: true,
    summary: 'Customer rated 4/5; packaging damage mentioned; issue not fully resolved.',
    sentiment: 'mixed',
    topicsJson: ['packaging', 'delivery'],
    reviewerStatus: 'none',
  }).onConflictDoNothing();

  await db.insert(s.feedbackFieldResult).values([
    { id: 'ffr_sat', feedbackResultId: 'fbr_complete0001', organisationId: orgId, fieldId: 'satisfaction', valueJson: 4, confidence: 0.98, confirmationStatus: 'confirmed', modelVersion: 'extract-v1' },
    { id: 'ffr_res', feedbackResultId: 'fbr_complete0001', organisationId: orgId, fieldId: 'issue_resolved', valueJson: false, confidence: 0.86, confirmationStatus: 'captured', modelVersion: 'extract-v1' },
    { id: 'ffr_cmt', feedbackResultId: 'fbr_complete0001', organisationId: orgId, fieldId: 'comment', valueJson: 'packaging damaged', confidence: 0.9, confirmationStatus: 'captured', modelVersion: 'extract-v1' },
  ]).onConflictDoNothing();

  await db.insert(s.extractionEvidence).values({
    id: 'eve_sat',
    fieldResultId: 'ffr_sat',
    organisationId: orgId,
    turnId: 'trn_4',
    audioStartMs: 11000,
    audioEndMs: 15000,
    verbatimQuote: 'Rating four de do',
  }).onConflictDoNothing();

  await db.insert(s.recording).values({
    id: 'rec_complete0001',
    callId: callComplete,
    organisationId: orgId,
    provider: 'fake',
    objectKey: `org/${orgId}/calls/${callComplete}/recording.wav`,
    durationMs: 184000,
    codec: 'pcm16',
    checksum: 'seed',
    redactionStatus: 'none',
    retentionDate: new Date('2026-12-01T00:00:00Z'),
  }).onConflictDoNothing();

  await db.insert(s.qualityScore).values({
    id: 'qsc_complete0001',
    callId: callComplete,
    organisationId: orgId,
    latencyJson: { eos_to_audio_ms: 920, barge_in_ms: 140 },
    taskJson: { fields_complete: 3 },
    languageJson: { profile: 'hinglish-IN', switches: 0 },
    policyJson: { disclosure: true, opt_out: false },
    overallStatus: 'ok',
  }).onConflictDoNothing();

  await db.insert(s.usageLedgerEntry).values([
    { id: 'usg_tel1', organisationId: orgId, callId: callComplete, provider: 'fake', category: 'telephony_seconds', quantity: 184, unit: 'seconds', price: 0.012, cost: 2.208, currency: 'INR' },
    { id: 'usg_stt1', organisationId: orgId, callId: callComplete, provider: 'sarvam', category: 'stt_seconds', quantity: 184, unit: 'seconds', price: 0.008, cost: 1.472, currency: 'INR' },
    { id: 'usg_tts1', organisationId: orgId, callId: callComplete, provider: 'sarvam', category: 'tts_characters', quantity: 420, unit: 'chars', price: 0.0004, cost: 0.168, currency: 'INR' },
  ]).onConflictDoNothing();

  await db.insert(s.reviewTask).values({
    id: 'rvt_arjun0000001',
    organisationId: orgId,
    callId: callReview,
    reason: 'LOW_EXTRACTION_CONFIDENCE',
    priority: 80,
    status: 'open',
  }).onConflictDoNothing();

  await db.insert(s.feedbackResult).values({
    id: 'fbr_review00001',
    callId: callReview,
    organisationId: orgId,
    status: 'PARTIAL',
    usable: false,
    summary: 'Caller spoke quickly; satisfaction unclear.',
    sentiment: 'unknown',
    topicsJson: [],
    reviewerStatus: 'queued',
  }).onConflictDoNothing();

  await db.insert(s.feedbackFieldResult).values({
    id: 'ffr_rev_sat',
    feedbackResultId: 'fbr_review00001',
    organisationId: orgId,
    fieldId: 'satisfaction',
    valueJson: 3,
    confidence: 0.42,
    confirmationStatus: 'needs_review',
    modelVersion: 'extract-v1',
  }).onConflictDoNothing();

  await db.insert(s.pilotObservation).values({
    id: 'obs_packaging0001',
    organisationId: orgId,
    campaignId,
    callId: callComplete,
    category: 'conversation',
    severity: 'medium',
    source: 'auto',
    description: 'Hinglish interruption on the rating question; barge-in recovered in 140ms.',
    recommendedAction: 'Keep clause-level TTS; do not lengthen the rating prompt.',
    status: 'open',
  }).onConflictDoNothing();

  await db.insert(s.callbackRequest).values({
    id: 'cbk_arjun0000001',
    organisationId: orgId,
    callId: callReview,
    contactId: 'ctc_arjun0000001',
    reason: 'unresolved_issue',
    preferredWindow: 'weekday_evening',
    status: 'open',
  }).onConflictDoNothing();

  await client.end();
  console.log('seeded demo tenant Narmada Retail (demo@voice.local / demo-password)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
