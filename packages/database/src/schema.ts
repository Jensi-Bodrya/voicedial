import { sql } from 'drizzle-orm';
import {
  boolean,
  bigint,
  date,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  index,
} from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const creditAccount = pgTable('credit_account', {
  organisationId: text('organisation_id').primaryKey(),
  balanceUnits: bigint('balance_units', { mode: 'number' }).notNull().default(0),
  plivoSubaccount: text('plivo_subaccount'),
  plivoComplianceId: text('plivo_compliance_id'),
  plivoApplicationId: text('plivo_application_id'),
});
export const creditLedger = pgTable('credit_ledger', {
  id: text('id').primaryKey(), organisationId: text('organisation_id').notNull(),
  amountUnits: bigint('amount_units', { mode: 'number' }).notNull(), reference: text('reference').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
}, (t) => [uniqueIndex('credit_ledger_reference').on(t.organisationId, t.reference)]);
export const numberPurchase = pgTable('number_purchase', {
  id: text('id').primaryKey(), organisationId: text('organisation_id').notNull(),
  e164: text('e164').notNull(), idempotencyKey: text('idempotency_key').notNull(),
  status: text('status').notNull().default('pending'),
  credits: integer('credits').notNull(), phoneNumberId: text('phone_number_id'),
  provider: text('provider').notNull().default('plivo'), providerOrderId: text('provider_order_id'),
  createdAt: ts('created_at').notNull().defaultNow(),
}, (t) => [uniqueIndex('number_purchase_idempotency').on(t.organisationId, t.idempotencyKey)]);

// A Dodo Payments checkout for workspace credits. Paid status comes only from a verified payment.
export const creditOrder = pgTable('credit_order', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  createdBy: text('created_by').notNull(),
  provider: text('provider').notNull().default('dodo'),
  currency: text('currency').notNull(),
  credits: integer('credits').notNull(),
  amountMinor: integer('amount_minor').notNull(),
  paidAmountMinor: integer('paid_amount_minor'),
  paymentMode: text('payment_mode'),
  status: text('status').notNull().default('pending'),
  checkoutSessionId: text('checkout_session_id').unique(),
  paymentId: text('payment_id').unique(),
  credited: integer('credited'),
  createdAt: ts('created_at').notNull().defaultNow(),
  paidAt: ts('paid_at'),
});

export const platformExpense = pgTable('platform_expense', {
  id: text('id').primaryKey(),
  incurredOn: date('incurred_on', { mode: 'string' }).notNull(),
  currency: text('currency').notNull(),
  amountMinor: integer('amount_minor').notNull(),
  category: text('category').notNull(),
  description: text('description').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

// A number the providers cannot sell straight away. Charged up front; the team fulfils it within 24 hours.
export const numberRequest = pgTable('number_request', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  country: text('country').notNull(),
  preference: text('preference'),
  idempotencyKey: text('idempotency_key').notNull(),
  credits: integer('credits').notNull(),
  status: text('status').notNull().default('pending'),
  phoneNumberId: text('phone_number_id'),
  requestedBy: text('requested_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  resolvedAt: ts('resolved_at'),
}, (t) => [uniqueIndex('number_request_idempotency').on(t.organisationId, t.idempotencyKey),
    index('number_request_org_created').on(t.organisationId, t.createdAt.desc()),
  ]);

// Platform-owned numbers. Workspaces claim one instead of entering a caller ID themselves.
export const numberPool = pgTable('number_pool', {
  id: text('id').primaryKey(),
  e164: text('e164').notNull().unique(),
  provider: text('provider').notNull(),
  country: text('country').notNull(),
  locality: text('locality'),
  status: text('status').notNull().default('available'),
  organisationId: text('organisation_id'),
  phoneNumberId: text('phone_number_id'),
  createdAt: ts('created_at').notNull().defaultNow(),
  assignedAt: ts('assigned_at'),
});

// One credit is 60 units, so a second of calling costs exactly 5 units.
export const callCreditHold = pgTable('call_credit_hold', {
  callId: text('call_id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  reservedUnits: bigint('reserved_units', { mode: 'number' }).notNull(),
  unitsPerSecond: integer('units_per_second').notNull(),
  billedUnits: bigint('billed_units', { mode: 'number' }),
  durationSeconds: integer('duration_seconds'),
  settledAt: ts('settled_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
}, (t) => [index('call_credit_hold_org_created').on(t.organisationId, t.createdAt.desc())]);

export const organisation = pgTable('organisation', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  website: text('website'),
  timezone: text('timezone').notNull().default('Asia/Kolkata'),
  country: text('country').notNull().default('IN'),
  industry: text('industry'),
  retentionPolicyJson: jsonb('retention_policy_json').$type<Record<string, unknown>>().default({ days: 90 }),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const user = pgTable('user', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  clerkUserId: text('clerk_user_id').unique('user_clerk_identity_unique'),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id),
    expiresAt: ts('expires_at').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('session_user_idx').on(t.userId)],
);

export const membership = pgTable(
  'membership',
  {
    organisationId: text('organisation_id')
      .notNull()
      .references(() => organisation.id),
    userId: text('user_id')
      .notNull()
      .references(() => user.id),
    role: text('role').notNull(),
    status: text('status').notNull().default('active'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organisationId, t.userId] }),
    index('membership_user').on(t.userId),
  ],
);

export const invitation = pgTable('invitation', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id')
    .notNull()
    .references(() => organisation.id),
  email: text('email').notNull(),
  role: text('role').notNull(),
  tokenHash: text('token_hash').notNull(),
  expiresAt: ts('expires_at').notNull(),
  acceptedAt: ts('accepted_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const onboardingState = pgTable('onboarding_state', {
  organisationId: text('organisation_id')
    .primaryKey()
    .references(() => organisation.id),
  currentStep: text('current_step').notNull().default('organisation'),
  selectedTemplate: text('selected_template'),
  answersJson: jsonb('answers_json').$type<Record<string, unknown>>().notNull().default({}),
  completedAt: ts('completed_at'),
});

export const auditLog = pgTable(
  'audit_log',
  {
    id: text('id').primaryKey(),
    organisationId: text('organisation_id').notNull(),
    actorUserId: text('actor_user_id'),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    beforeRef: text('before_ref'),
    afterRef: text('after_ref'),
    ip: text('ip'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('audit_org_idx').on(t.organisationId, t.createdAt)],
);

export const pilotLead = pgTable('pilot_lead', {
  id: text('id').primaryKey(),
  company: text('company').notNull(),
  workEmail: text('work_email').notNull(),
  role: text('role'),
  useCase: text('use_case'),
  monthlyVolumeBand: text('monthly_volume_band'),
  languages: text('languages'),
  currentSystems: text('current_systems'),
  consentAt: ts('consent_at').notNull().defaultNow(),
  status: text('status').notNull().default('new'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const useCaseTemplate = pgTable('use_case_template', {
  key: text('key').primaryKey(),
  version: integer('version').notNull().default(1),
  name: text('name').notNull(),
  configJson: jsonb('config_json').$type<Record<string, unknown>>().notNull(),
  featureFlag: text('feature_flag'),
});

export const agent = pgTable(
  'agent',
  {
    id: text('id').primaryKey(),
    organisationId: text('organisation_id')
      .notNull()
      .references(() => organisation.id),
    name: text('name').notNull(),
    templateKey: text('template_key').notNull(),
    status: text('status').notNull().default('DRAFT'),
    currentDraftJson: jsonb('current_draft_json').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('agent_org_idx').on(t.organisationId)],
);

export const agentVersion = pgTable(
  'agent_version',
  {
    id: text('id').primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agent.id),
    organisationId: text('organisation_id').notNull(),
    versionNo: integer('version_no').notNull(),
    contentHash: text('content_hash').notNull(),
    goalSchemaJson: jsonb('goal_schema_json').$type<Record<string, unknown>>().notNull(),
    policyJson: jsonb('policy_json').$type<Record<string, unknown>>().notNull(),
    knowledgeVersionId: text('knowledge_version_id'),
    publishedBy: text('published_by'),
    publishedAt: ts('published_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('agent_version_uniq').on(t.agentId, t.versionNo),
    index('agent_version_latest').on(t.agentId, t.versionNo.desc()),
  ],
);

export const languageProfile = pgTable('language_profile', {
  id: text('id').primaryKey(),
  agentId: text('agent_id')
    .notNull()
    .references(() => agent.id),
  organisationId: text('organisation_id').notNull(),
  profileKey: text('profile_key').notNull(),
  draftConfigJson: jsonb('draft_config_json').$type<Record<string, unknown>>().notNull().default({}),
}, (t) => [index('language_profile_agent').on(t.agentId)]);

export const languageProfileVersion = pgTable('language_profile_version', {
  id: text('id').primaryKey(),
  languageProfileId: text('language_profile_id')
    .notNull()
    .references(() => languageProfile.id),
  organisationId: text('organisation_id').notNull(),
  versionNo: integer('version_no').notNull(),
  locale: text('locale').notNull(),
  status: text('status').notNull().default('GA'),
  sttRouteJson: jsonb('stt_route_json').$type<Record<string, unknown>>().notNull().default({}),
  ttsRouteJson: jsonb('tts_route_json').$type<Record<string, unknown>>().notNull().default({}),
  promptExamplesJson: jsonb('prompt_examples_json').$type<unknown[]>().notNull().default([]),
  disclosureText: text('disclosure_text').notNull(),
  normalizationJson: jsonb('normalization_json').$type<Record<string, unknown>>().notNull().default({}),
  contentHash: text('content_hash').notNull(),
});

export const pronunciationEntry = pgTable('pronunciation_entry', {
  id: text('id').primaryKey(),
  languageProfileId: text('language_profile_id').notNull(),
  organisationId: text('organisation_id').notNull(),
  sourceText: text('source_text').notNull(),
  spokenForm: text('spoken_form').notNull(),
  entityType: text('entity_type'),
});

export const fallbackClip = pgTable('fallback_clip', {
  id: text('id').primaryKey(),
  languageProfileVersionId: text('language_profile_version_id').notNull(),
  organisationId: text('organisation_id').notNull(),
  clipKey: text('clip_key').notNull(),
  objectKey: text('object_key').notNull(),
  durationMs: integer('duration_ms').notNull(),
  providerConfigHash: text('provider_config_hash').notNull(),
});

export const knowledgeEntry = pgTable('knowledge_entry', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  agentId: text('agent_id').notNull(),
  title: text('title').notNull(),
  questionPatternsJson: jsonb('question_patterns_json').$type<string[]>().notNull().default([]),
  approvedAnswer: text('approved_answer').notNull(),
  languageOverridesJson: jsonb('language_overrides_json').$type<Record<string, string>>().default({}),
  sourceLabel: text('source_label'),
  validFrom: ts('valid_from'),
  validUntil: ts('valid_until'),
  status: text('status').notNull().default('approved'),
}, (t) => [index('knowledge_entry_agent').on(t.agentId)]);

export const knowledgeVersion = pgTable('knowledge_version', {
  id: text('id').primaryKey(),
  agentId: text('agent_id').notNull(),
  organisationId: text('organisation_id').notNull(),
  versionNo: integer('version_no').notNull(),
  contentHash: text('content_hash').notNull(),
  snapshotJson: jsonb('snapshot_json').$type<unknown>().notNull(),
  publishedAt: ts('published_at').notNull().defaultNow(),
});

export const contact = pgTable(
  'contact',
  {
    id: text('id').primaryKey(),
    organisationId: text('organisation_id').notNull(),
    phoneE164Encrypted: text('phone_e164_encrypted').notNull(),
    phoneHash: text('phone_hash').notNull(),
    name: text('name'),
    localeHint: text('locale_hint'),
    customFieldsJson: jsonb('custom_fields_json').$type<Record<string, unknown>>().default({}),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('contact_org_hash').on(t.organisationId, t.phoneHash)],
);

export const contactList = pgTable('contact_list', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  name: text('name').notNull(),
  sourceFileKey: text('source_file_key'),
  sourceHash: text('source_hash'),
  validCount: integer('valid_count').notNull().default(0),
  issueCount: integer('issue_count').notNull().default(0),
  countriesJson: jsonb('countries_json').$type<Record<string, number>>().notNull().default({}),
  columnsJson: jsonb('columns_json').$type<string[]>().notNull().default([]),
  status: text('status').notNull().default('ready'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const contactListMember = pgTable(
  'contact_list_member',
  {
    contactListId: text('contact_list_id').notNull(),
    contactId: text('contact_id').notNull(),
    organisationId: text('organisation_id').notNull(),
    rowDataJson: jsonb('row_data_json').$type<Record<string, unknown>>().default({}),
  },
  (t) => [primaryKey({ columns: [t.contactListId, t.contactId] })],
);

// A contact list a campaign started, resumed or called again from in a calendar month (in the
// workspace's time zone), once per list per month, for the monthly CRM management fee.
export const contactListUse = pgTable(
  'contact_list_use',
  {
    id: text('id').primaryKey(),
    organisationId: text('organisation_id').notNull(),
    contactListId: text('contact_list_id').notNull(),
    month: text('month').notNull(),
    campaignId: text('campaign_id').notNull(),
    // Set only on rows from when each launch was counted; see 0012_crm_fee_lists.sql.
    kind: text('kind'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('contact_list_use_month').on(t.organisationId, t.month, t.contactListId)],
);

export const csvImport = pgTable('csv_import', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  listName: text('list_name').notNull(),
  stagingObjectKey: text('staging_object_key'),
  mappingJson: jsonb('mapping_json').$type<Record<string, unknown>>().default({}),
  validationJson: jsonb('validation_json').$type<Record<string, unknown>>().default({}),
  status: text('status').notNull().default('staged'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const consentEvidence = pgTable('consent_evidence', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  contactId: text('contact_id').notNull(),
  purpose: text('purpose').notNull(),
  source: text('source').notNull(),
  wordingVersion: text('wording_version').notNull(),
  capturedAt: ts('captured_at').notNull(),
  expiresAt: ts('expires_at'),
  revokedAt: ts('revoked_at'),
  artifactKey: text('artifact_key'),
});

export const suppressionEntry = pgTable(
  'suppression_entry',
  {
    id: text('id').primaryKey(),
    organisationId: text('organisation_id').notNull(),
    phoneHash: text('phone_hash').notNull(),
    scope: text('scope').notNull().default('global'),
    reason: text('reason').notNull(),
    sourceCallId: text('source_call_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('suppression_org_hash').on(t.organisationId, t.phoneHash, t.scope)],
);

export const scrubRun = pgTable('scrub_run', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  inputHash: text('input_hash').notNull(),
  provider: text('provider').notNull().default('manual'),
  performedAt: ts('performed_at').notNull().defaultNow(),
  validUntil: ts('valid_until'),
  artifactKey: text('artifact_key'),
  resultCountsJson: jsonb('result_counts_json').$type<Record<string, number>>().default({}),
});

export const phoneNumber = pgTable('phone_number', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  provider: text('provider').notNull().default('exotel'),
  providerNumberId: text('provider_number_id'),
  e164: text('e164').notNull(),
  direction: text('direction').notNull().default('outbound'),
  complianceStatus: text('compliance_status').notNull().default('pending'),
  capabilitiesJson: jsonb('capabilities_json').$type<Record<string, unknown>>().default({}),
}, (t) => [index('phone_number_org_provider').on(t.organisationId, t.provider), index('phone_number_provider_e164').on(t.provider, t.e164)]);

export const telephonyConnection = pgTable('telephony_connection', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  provider: text('provider').notNull().default('exotel'),
  providerAccountRef: text('provider_account_ref'),
  secretRef: text('secret_ref'),
  region: text('region').default('in'),
  capabilitiesJson: jsonb('capabilities_json').$type<Record<string, unknown>>().default({}),
  verificationStatus: text('verification_status').notNull().default('unverified'),
});

export const campaign = pgTable(
  'campaign',
  {
    id: text('id').primaryKey(),
    organisationId: text('organisation_id').notNull(),
    name: text('name').notNull(),
    status: text('status').notNull().default('DRAFT'),
    agentVersionId: text('agent_version_id'),
    contactListId: text('contact_list_id'),
    phoneNumberId: text('phone_number_id'),
    callerIdsJson: jsonb('caller_ids_json').$type<Record<string, string>>().notNull().default({}),
    scheduleJson: jsonb('schedule_json').$type<Record<string, unknown>>().default({}),
    retryJson: jsonb('retry_json').$type<Record<string, unknown>>().default({}),
    budgetJson: jsonb('budget_json').$type<Record<string, unknown>>().default({}),
    purposeJson: jsonb('purpose_json').$type<Record<string, unknown>>().default({}),
    approvedHash: text('approved_hash'),
    concurrency: integer('concurrency').notNull().default(1),
    pauseReason: text('pause_reason'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('campaign_org_idx').on(t.organisationId)],
);

export const campaignApproval = pgTable('campaign_approval', {
  id: text('id').primaryKey(),
  campaignId: text('campaign_id').notNull(),
  organisationId: text('organisation_id').notNull(),
  contentHash: text('content_hash').notNull(),
  classification: text('classification').notNull(),
  evidenceJson: jsonb('evidence_json').$type<Record<string, unknown>>().notNull(),
  decision: text('decision').notNull(),
  decidedBy: text('decided_by'),
  decidedAt: ts('decided_at').notNull().defaultNow(),
});

export const campaignContact = pgTable(
  'campaign_contact',
  {
    id: text('id').primaryKey(),
    organisationId: text('organisation_id').notNull(),
    campaignId: text('campaign_id').notNull(),
    contactId: text('contact_id').notNull(),
    status: text('status').notNull().default('PENDING'),
    position: integer('position').notNull().default(0),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at'),
    terminalOutcome: text('terminal_outcome'),
    lastCallId: text('last_call_id'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('campaign_contact_uniq').on(t.campaignId, t.contactId),
    index('campaign_contact_in_progress').on(t.campaignId).where(sql`status = 'IN_PROGRESS'`),
  ],
);

export const callAttempt = pgTable(
  'call_attempt',
  {
    id: text('id').primaryKey(),
    organisationId: text('organisation_id').notNull(),
    campaignContactId: text('campaign_contact_id'),
    campaignId: text('campaign_id'),
    contactId: text('contact_id'),
    attemptNo: integer('attempt_no').notNull().default(1),
    idempotencyKey: text('idempotency_key').notNull(),
    direction: text('direction').notNull().default('OUTBOUND'),
    state: text('state').notNull().default('RESERVED'),
    providerCallId: text('provider_call_id'),
    provider: text('provider').default('fake'),
    fromNumber: text('from_number'),
    startedAt: ts('started_at'),
    answeredAt: ts('answered_at'),
    endedAt: ts('ended_at'),
    durationSeconds: integer('duration_seconds'),
    outcome: text('outcome'),
    failureReason: text('failure_reason'),
    agentVersionId: text('agent_version_id'),
    languageProfileVersionId: text('language_profile_version_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('call_attempt_idem').on(t.organisationId, t.idempotencyKey),
    index('call_org_idx').on(t.organisationId),
    index('call_attempt_provider_call').on(t.providerCallId),
    index('call_attempt_org_created').on(t.organisationId, t.createdAt.desc()),
  ],
);

export const providerSession = pgTable('provider_session', {
  id: text('id').primaryKey(),
  callId: text('call_id').notNull(),
  organisationId: text('organisation_id').notNull(),
  provider: text('provider').notNull(),
  providerCallId: text('provider_call_id').notNull(),
  streamId: text('stream_id'),
  connectionToken: text('connection_token'),
  rawConfigJson: jsonb('raw_config_json').$type<Record<string, unknown>>().default({}),
  runtimeVersion: text('runtime_version'),
  reconciliationState: text('reconciliation_state').default('open'),
  createdAt: ts('created_at').notNull().defaultNow(),
}, (t) => [index('provider_session_token').on(t.connectionToken), index('provider_session_provider_call').on(t.provider, t.providerCallId), index('provider_session_call').on(t.callId)]);

export const callTurn = pgTable(
  'call_turn',
  {
    id: text('id').primaryKey(),
    callId: text('call_id').notNull(),
    organisationId: text('organisation_id').notNull(),
    sequenceNo: integer('sequence_no').notNull(),
    speaker: text('speaker').notNull(),
    verbatimText: text('verbatim_text'),
    normalizedText: text('normalized_text'),
    translatedText: text('translated_text'),
    language: text('language'),
    confidence: real('confidence'),
    startMs: integer('start_ms'),
    endMs: integer('end_ms'),
    interrupted: boolean('interrupted').notNull().default(false),
    latencyJson: jsonb('latency_json').$type<Record<string, unknown>>().default({}),
  },
  (t) => [uniqueIndex('call_turn_seq').on(t.callId, t.sequenceNo)],
);

export const callTraceEvent = pgTable(
  'call_trace_event',
  {
    id: text('id').primaryKey(),
    organisationId: text('organisation_id')
      .notNull()
      .references(() => organisation.id),
    callId: text('call_id').notNull(),
    source: text('source').notNull(),
    event: text('event').notNull(),
    detailJson: jsonb('detail_json').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('call_trace_call_idx').on(t.callId, t.createdAt)],
);

export const callDialogueState = pgTable('call_dialogue_state', {
  callId: text('call_id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  stateJson: jsonb('state_json').$type<Record<string, unknown>>().notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const recording = pgTable('recording', {
  id: text('id').primaryKey(),
  callId: text('call_id').notNull(),
  organisationId: text('organisation_id').notNull(),
  provider: text('provider').notNull(),
  objectKey: text('object_key').notNull(),
  durationMs: integer('duration_ms'),
  codec: text('codec'),
  checksum: text('checksum'),
  redactionStatus: text('redaction_status').notNull().default('none'),
  retentionDate: ts('retention_date'),
}, (t) => [index('recording_call').on(t.callId)]);

export const feedbackResult = pgTable('feedback_result', {
  id: text('id').primaryKey(),
  callId: text('call_id').notNull(),
  organisationId: text('organisation_id').notNull(),
  schemaVersion: integer('schema_version').notNull().default(1),
  status: text('status').notNull().default('PENDING'),
  usable: boolean('usable').notNull().default(false),
  summary: text('summary'),
  sentiment: text('sentiment'),
  topicsJson: jsonb('topics_json').$type<string[]>().default([]),
  reviewerStatus: text('reviewer_status').default('none'),
});

export const feedbackFieldResult = pgTable('feedback_field_result', {
  id: text('id').primaryKey(),
  feedbackResultId: text('feedback_result_id').notNull(),
  organisationId: text('organisation_id').notNull(),
  fieldId: text('field_id').notNull(),
  valueJson: jsonb('value_json'),
  confidence: real('confidence'),
  confirmationStatus: text('confirmation_status'),
  modelVersion: text('model_version'),
});

export const extractionEvidence = pgTable('extraction_evidence', {
  id: text('id').primaryKey(),
  fieldResultId: text('field_result_id').notNull(),
  organisationId: text('organisation_id').notNull(),
  turnId: text('turn_id'),
  audioStartMs: integer('audio_start_ms'),
  audioEndMs: integer('audio_end_ms'),
  verbatimQuote: text('verbatim_quote'),
});

export const reviewTask = pgTable(
  'review_task',
  {
    id: text('id').primaryKey(),
    organisationId: text('organisation_id').notNull(),
    callId: text('call_id').notNull(),
    reason: text('reason').notNull(),
    priority: integer('priority').notNull().default(50),
    status: text('status').notNull().default('open'),
    assignee: text('assignee'),
    fieldIdsJson: jsonb('field_ids_json').$type<string[]>().notNull().default([]),
    reasonsJson: jsonb('reasons_json').$type<Record<string, string>>().notNull().default({}),
    createdAt: ts('created_at').notNull().defaultNow(),
    completedAt: ts('completed_at'),
  },
  (t) => [index('review_org_status').on(t.organisationId, t.status)],
);

export const reviewEvent = pgTable('review_event', {
  id: text('id').primaryKey(),
  reviewTaskId: text('review_task_id').notNull(),
  organisationId: text('organisation_id').notNull(),
  fieldId: text('field_id'),
  fieldResultId: text('field_result_id'),
  reviewer: text('reviewer').notNull(),
  previousValue: jsonb('previous_value'),
  correctedValue: jsonb('corrected_value'),
  reasonCodesJson: jsonb('reason_codes_json').$type<string[]>().default([]),
  notes: text('notes'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const qualityScore = pgTable('quality_score', {
  id: text('id').primaryKey(),
  callId: text('call_id').notNull(),
  organisationId: text('organisation_id').notNull(),
  metricVersion: text('metric_version').notNull().default('v1'),
  latencyJson: jsonb('latency_json').$type<Record<string, number>>().default({}),
  audioJson: jsonb('audio_json').$type<Record<string, unknown>>().default({}),
  taskJson: jsonb('task_json').$type<Record<string, unknown>>().default({}),
  languageJson: jsonb('language_json').$type<Record<string, unknown>>().default({}),
  policyJson: jsonb('policy_json').$type<Record<string, unknown>>().default({}),
  overallStatus: text('overall_status').notNull().default('ok'),
}, (t) => [index('quality_score_call').on(t.callId)]);

export const pilotObservation = pgTable('pilot_observation', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  callId: text('call_id'),
  campaignId: text('campaign_id'),
  category: text('category').notNull(),
  severity: text('severity').notNull(),
  source: text('source').notNull(),
  description: text('description').notNull(),
  recommendedAction: text('recommended_action'),
  status: text('status').notNull().default('open'),
});

export const callbackRequest = pgTable('callback_request', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  callId: text('call_id'),
  contactId: text('contact_id'),
  reason: text('reason'),
  preferredWindow: text('preferred_window'),
  status: text('status').notNull().default('open'),
  assignee: text('assignee'),
  resolutionNotes: text('resolution_notes'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const eventOutbox = pgTable('event_outbox', {
  eventId: text('event_id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  eventType: text('event_type').notNull(),
  schemaVersion: integer('schema_version').notNull().default(1),
  aggregateRefsJson: jsonb('aggregate_refs_json').$type<Record<string, string>>().default({}),
  sequenceNo: integer('sequence_no').notNull().default(0),
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull().default({}),
  traceId: text('trace_id'),
  publishedAt: ts('published_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const providerWebhookReceipt = pgTable('provider_webhook_receipt', {
  id: text('id').primaryKey(),
  provider: text('provider').notNull(),
  providerEventId: text('provider_event_id'),
  providerCallId: text('provider_call_id'),
  rawBodyObjectKey: text('raw_body_object_key'),
  bodyHash: text('body_hash').notNull(),
  receivedAt: ts('received_at').notNull().defaultNow(),
  processedAt: ts('processed_at'),
  status: text('status').notNull().default('received'),
});

export const usageLedgerEntry = pgTable('usage_ledger_entry', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  callId: text('call_id'),
  provider: text('provider').notNull(),
  category: text('category').notNull(),
  quantity: real('quantity').notNull(),
  unit: text('unit').notNull(),
  price: real('price').notNull(),
  currency: text('currency').notNull().default('INR'),
  cost: real('cost').notNull(),
  priceSource: text('price_source').notNull().default('estimated'),
  reconciliationStatus: text('reconciliation_status').notNull().default('open'),
  createdAt: ts('created_at').notNull().defaultNow(),
}, (t) => [index('usage_ledger_entry_call').on(t.callId)]);

export const webhookSubscription = pgTable('webhook_subscription', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  endpoint: text('endpoint').notNull(),
  secretRef: text('secret_ref').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  eventTypesJson: jsonb('event_types_json').$type<string[]>().notNull(),
});

export const webhookDelivery = pgTable('webhook_delivery', {
  id: text('id').primaryKey(),
  subscriptionId: text('subscription_id').notNull(),
  organisationId: text('organisation_id').notNull(),
  eventId: text('event_id').notNull(),
  attempt: integer('attempt').notNull().default(1),
  status: text('status').notNull(),
  responseCode: integer('response_code'),
  nextAttemptAt: ts('next_attempt_at'),
  responseExcerpt: text('response_excerpt'),
});

export const exportJob = pgTable('export_job', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  type: text('type').notNull(),
  filtersJson: jsonb('filters_json').$type<Record<string, unknown>>().default({}),
  status: text('status').notNull().default('queued'),
  objectKey: text('object_key'),
  expiry: ts('expiry'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const productEvent = pgTable('product_event', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id'),
  userId: text('user_id'),
  eventName: text('event_name').notNull(),
  propertiesJson: jsonb('properties_json').$type<Record<string, unknown>>().default({}),
  sessionId: text('session_id'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const evaluationDatasetItem = pgTable('evaluation_dataset_item', {
  id: text('id').primaryKey(),
  organisationId: text('organisation_id').notNull(),
  callId: text('call_id'),
  reviewEventId: text('review_event_id'),
  languageProfile: text('language_profile'),
  inputJson: jsonb('input_json').$type<Record<string, unknown>>().notNull(),
  expectedJson: jsonb('expected_json').$type<Record<string, unknown>>().notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});
