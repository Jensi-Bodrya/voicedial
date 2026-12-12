import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentBusinessFixture } from '@voice/test-fixtures';
import { CUSTOMER_FEEDBACK_GOAL } from '@voice/contracts';
import ExcelJS from 'exceljs';
import { agent, agentVersion, callAttempt, callTurn, campaign, campaignContact, consentEvidence, createDb, csvImport, phoneNumber } from '@voice/database';
import { sessionCookie, tryCreateTestApp, type TestApp } from './test-app.js';

let ctx: TestApp | undefined;
beforeAll(async () => {
  ctx = await tryCreateTestApp();
}, 60_000);
afterAll(async () => {
  await ctx?.close();
});

async function owner() {
  const response = await ctx!.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      email: `lists-${crypto.randomUUID()}@voice.test`,
      password: 'test-password',
      name: 'Owner',
      organisationName: 'List Test',
    },
  });
  return { voice_session: sessionCookie(response)! };
}

const CSV =
  'name,contacts,business,city\nKaushal,919316068635,Food,Surat\nDaxa,918153806492,Home,Surat\n';

async function importSheet(cookies: Record<string, string>) {
  const staged = await ctx!.app.inject({
    method: 'POST',
    url: '/api/v1/contact-lists/imports',
    cookies,
    payload: { name: 'Sheet', csv: CSV },
  });
  expect(staged.json().mapping.phone).toBe('contacts');
  const committed = await ctx!.app.inject({
    method: 'POST',
    url: `/api/v1/contact-lists/imports/${staged.json().id}/commit`,
    cookies,
    payload: { csv: CSV, validRowsOnly: true, defaultCountry: 'IN' },
  });
  expect(committed.json().imported).toBe(2);
  return committed.json().listId as string;
}

/** A draft campaign over a two-person list, with everything it needs to start. */
async function draftCampaign(cookies: Record<string, string>) {
  const me = await ctx!.app.inject({ method: 'GET', url: '/api/v1/me', cookies });
  const organisationId = me.json().organisationId as string;
  const listId = await importSheet(cookies);
  const suffix = crypto.randomUUID();
  const handle = createDb(ctx!.config.DATABASE_URL);
  await handle.db
    .insert(agent)
    .values({ id: `agt_${suffix}`, organisationId, name: 'Agent', templateKey: 'customer_feedback' });
  await handle.db.insert(agentVersion).values({
    id: `ver_${suffix}`,
    organisationId,
    agentId: `agt_${suffix}`,
    versionNo: 1,
    goalSchemaJson: { ...CUSTOMER_FEEDBACK_GOAL, agent_context: agentBusinessFixture },
    policyJson: {},
    contentHash: suffix,
  });
  await handle.db.insert(phoneNumber).values({
    id: `num_${suffix}`,
    organisationId,
    e164: `+9180${String(Date.now()).slice(-8)}`,
    provider: 'plivo',
    complianceStatus: 'approved',
  });
  const created = await ctx!.app.inject({
    method: 'POST',
    url: '/api/v1/campaigns',
    cookies,
    payload: {
      name: 'No gate',
      agentVersionId: `ver_${suffix}`,
      contactListId: listId,
      phoneNumberId: `num_${suffix}`,
      schedule: { timezone: 'Asia/Kolkata', daysOfWeek: [0, 1, 2, 3, 4, 5, 6], startHour: 9, endHour: 21 },
      budget: { currency: 'INR', maxAmount: 100, reservedAmount: 0, spentAmount: 0 },
      concurrency: 1,
    },
  });
  expect(created.statusCode).toBe(200);
  const id = created.json().id as string;
  return { id, handle, listId };
}

describe('contact list management', () => {
  it('imports a sheet whose phone column is called contacts, then views, edits and deletes', async (t) => {
    if (!ctx) return t.skip();
    const cookies = await owner();
    const listId = await importSheet(cookies);
    const url = `/api/v1/contact-lists/${listId}`;

    const view = await ctx.app.inject({ method: 'GET', url, cookies });
    expect(view.statusCode).toBe(200);
    const people = view.json().contacts as Array<{ id: string; name: string; phone: string }>;
    const kaushal = people.find((p) => p.name === 'Kaushal')!;
    expect(kaushal.phone).toBe('+919316068635');

    const renamed = await ctx.app.inject({
      method: 'PATCH',
      url: `${url}/contacts/${kaushal.id}`,
      cookies,
      payload: { name: 'K Desai', details: { city: 'Mumbai' } },
    });
    expect(renamed.json()).toMatchObject({ id: kaushal.id, name: 'K Desai' });

    const bad = await ctx.app.inject({
      method: 'PATCH',
      url: `${url}/contacts/${kaushal.id}`,
      cookies,
      payload: { phone: '442071838750' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('+442071838750 is outside the countries VoiceDial can call (US, Canada and India).');

    const moved = await ctx.app.inject({
      method: 'PATCH',
      url: `${url}/contacts/${kaushal.id}`,
      cookies,
      payload: { phone: '14155550100' },
    });
    expect(moved.json().phone).toBe('+14155550100');
    expect(moved.json().id).not.toBe(kaushal.id);

    const lists = await ctx.app.inject({ method: 'GET', url: '/api/v1/contact-lists', cookies });
    expect(lists.json().lists[0]).toMatchObject({ validCount: 2, countriesJson: { IN: 1, US_CA: 1 } });

    const removed = await ctx.app.inject({
      method: 'DELETE',
      url: `${url}/contacts/${moved.json().id}`,
      cookies,
    });
    expect(removed.statusCode).toBe(200);
    expect((await ctx.app.inject({ method: 'GET', url, cookies })).json().list.validCount).toBe(1);

    expect((await ctx.app.inject({ method: 'DELETE', url, cookies })).statusCode).toBe(200);
    expect((await ctx.app.inject({ method: 'GET', url, cookies })).statusCode).toBe(404);
    const after = await ctx.app.inject({ method: 'GET', url: '/api/v1/contact-lists', cookies });
    expect(after.json().lists).toHaveLength(0);
  });

  it('adds a contact to an existing list', async (t) => {
    if (!ctx) return t.skip();
    const cookies = await owner();
    const listId = await importSheet(cookies);
    const url = `/api/v1/contact-lists/${listId}`;

    const added = await ctx.app.inject({
      method: 'POST',
      url: `${url}/contacts`,
      cookies,
      payload: { name: 'Riya', phone: '9876543210', details: { city: 'Pune' } },
    });
    expect(added.statusCode).toBe(200);
    expect(added.json()).toMatchObject({ name: 'Riya', phone: '+919876543210' });

    const view = (await ctx.app.inject({ method: 'GET', url, cookies })).json();
    expect(view.list).toMatchObject({ validCount: 3, countriesJson: { IN: 3 } });
    expect(view.contacts.find((p: { name: string }) => p.name === 'Riya').details).toEqual({ city: 'Pune' });

    const twice = await ctx.app.inject({
      method: 'POST',
      url: `${url}/contacts`,
      cookies,
      payload: { phone: '+919876543210' },
    });
    expect(twice.statusCode).toBe(409);
    const bad = await ctx.app.inject({ method: 'POST', url: `${url}/contacts`, cookies, payload: { phone: '12' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/^Enter a full phone number/);
    const extension = await ctx.app.inject({
      method: 'POST',
      url: `${url}/contacts`,
      cookies,
      payload: { phone: '98765 43211 ext. 4' },
    });
    expect(extension.json().phone).toBe('+919876543211');
    const stranger = await owner();
    const foreign = await ctx.app.inject({
      method: 'POST',
      url: `${url}/contacts`,
      cookies: stranger,
      payload: { phone: '9876543211' },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it('does not touch another workspace', async (t) => {
    if (!ctx) return t.skip();
    const listId = await importSheet(await owner());
    const stranger = await owner();
    const url = `/api/v1/contact-lists/${listId}`;
    expect((await ctx.app.inject({ method: 'GET', url, cookies: stranger })).statusCode).toBe(404);
    expect((await ctx.app.inject({ method: 'DELETE', url, cookies: stranger })).statusCode).toBe(404);
  });

  it('refuses to delete a running campaign and hides a cancelled one', async (t) => {
    if (!ctx) return t.skip();
    const cookies = await owner();
    const me = await ctx.app.inject({ method: 'GET', url: '/api/v1/me', cookies });
    const id = `cmp_${crypto.randomUUID()}`;
    const handle = createDb(ctx.config.DATABASE_URL);
    await handle.db
      .insert(campaign)
      .values({ id, organisationId: me.json().organisationId, name: 'Live', status: 'RUNNING' });
    const url = `/api/v1/campaigns/${id}`;
    expect((await ctx.app.inject({ method: 'DELETE', url, cookies })).statusCode).toBe(409);
    await handle.db.update(campaign).set({ status: 'CANCELLED' }).where(eq(campaign.id, id));
    expect((await ctx.app.inject({ method: 'DELETE', url, cookies })).statusCode).toBe(200);
    expect((await ctx.app.inject({ method: 'GET', url, cookies })).statusCode).toBe(404);
    await handle.client.end({ timeout: 5 });
  });

  // The whole lifecycle goes through real routes so a broken start fails here, not in production.
  it('starts a draft campaign, queues its contacts, then pauses, resumes and cancels', async (t) => {
    if (!ctx) return t.skip();
    const cookies = await owner();
    const { id, handle } = await draftCampaign(cookies);
    const act = (action: string) =>
      ctx!.app.inject({ method: 'POST', url: `/api/v1/campaigns/${id}/${action}`, cookies, payload: {} });

    const edited = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/v1/campaigns/${id}`,
      cookies,
      payload: { name: 'Renamed' },
    });
    expect(edited.statusCode).toBe(200);

    const started = await act('start');
    expect(started.json()).toEqual({ status: 'RUNNING' });
    const queued = await handle.db.select().from(campaignContact).where(eq(campaignContact.campaignId, id));
    expect(queued).toHaveLength(2);
    expect((await act('pause')).json()).toEqual({ status: 'PAUSED' });
    expect((await act('resume')).json()).toEqual({ status: 'RUNNING' });
    expect((await act('cancel')).json()).toEqual({ status: 'CANCELLED' });
    const restart = await act('start');
    expect(restart.statusCode).toBe(409);
    expect(restart.json().error).toBe('This campaign was stopped and cannot be changed.');
    await handle.client.end({ timeout: 5 });
  });

  it('calls again only the people a finished campaign could not talk to', async (t) => {
    if (!ctx) return t.skip();
    const cookies = await owner();
    const { id, handle } = await draftCampaign(cookies);
    const me = await ctx.app.inject({ method: 'GET', url: '/api/v1/me', cookies });
    const organisationId = me.json().organisationId as string;
    const url = `/api/v1/campaigns/${id}`;
    const rerun = () => ctx!.app.inject({ method: 'POST', url: `${url}/rerun`, cookies, payload: {} });
    // Two people: one never picked up, one picked up and talked.
    await handle.db.update(campaign).set({ status: 'RUNNING' }).where(eq(campaign.id, id));
    expect((await rerun()).statusCode).toBe(409);
    const [missed, heard] = [`cc_${crypto.randomUUID()}`, `cc_${crypto.randomUUID()}`];
    const call = `call_${crypto.randomUUID()}`;
    await handle.db.insert(campaignContact).values([
      { id: missed, organisationId, campaignId: id, contactId: `ctc_a_${id}`, status: 'FAILED', terminalOutcome: 'no_answer', attemptCount: 1 },
      { id: heard, organisationId, campaignId: id, contactId: `ctc_b_${id}`, status: 'COMPLETED', terminalOutcome: 'reached', attemptCount: 1, lastCallId: call },
    ]);
    await handle.db.insert(callAttempt).values({ id: call, organisationId, idempotencyKey: call, state: 'COMPLETED', campaignId: id });
    await handle.db.insert(callTurn).values([
      { id: `turn_a_${call}`, callId: call, organisationId, sequenceNo: 1, speaker: 'agent', verbatimText: 'Hello Kaushal' },
      { id: `turn_c_${call}`, callId: call, organisationId, sequenceNo: 2, speaker: 'caller', verbatimText: 'Yes, tell me more' },
    ]);
    await handle.db.update(campaign).set({ status: 'COMPLETED' }).where(eq(campaign.id, id));
    expect((await ctx.app.inject({ method: 'GET', url, cookies })).json().rerunCount).toBe(1);

    // A call that connected but where they were never heard counts as not reached.
    await handle.db.delete(callTurn).where(eq(callTurn.id, `turn_c_${call}`));
    expect((await ctx.app.inject({ method: 'GET', url, cookies })).json().rerunCount).toBe(2);
    // So does one a recording answered.
    await handle.db.insert(campaignContact).values({
      id: `cc_${crypto.randomUUID()}`, organisationId, campaignId: id, contactId: `ctc_c_${id}`, status: 'FAILED', terminalOutcome: 'voicemail', attemptCount: 1,
    });
    const detail = (await ctx.app.inject({ method: 'GET', url, cookies })).json();
    expect(detail.rerunCount).toBe(3);
    expect(detail.rerun).toEqual({ no_answer: 1, voicemail: 1, failed: 0, not_heard: 1 });
    // Only the groups picked are called again.
    const pick = (groups: unknown) => ctx!.app.inject({ method: 'POST', url: `${url}/rerun`, cookies, payload: { groups } });
    expect((await pick(['nobody'])).statusCode).toBe(400);
    expect((await pick([])).statusCode).toBe(400);
    expect((await pick(['failed'])).statusCode).toBe(400);
    expect((await ctx.app.inject({ method: 'GET', url, cookies })).json().campaign.status).toBe('COMPLETED');
    const started = await pick(['voicemail', 'not_heard']);
    expect(started.json()).toEqual({ status: 'RUNNING', queued: 2 });
    const [missedRow] = await handle.db.select().from(campaignContact).where(eq(campaignContact.id, missed));
    expect(missedRow?.status).toBe('FAILED');
    const [row] = await handle.db.select().from(campaign).where(eq(campaign.id, id));
    expect(row?.status).not.toBe('COMPLETED');
    expect((await rerun()).statusCode).toBe(409);
    await handle.client.end({ timeout: 5 });
  });

  it('hides a deleted agent', async (t) => {
    if (!ctx) return t.skip();
    const cookies = await owner();
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      cookies,
      payload: { name: 'To delete', templateKey: 'customer_feedback', business: agentBusinessFixture },
    });
    const id = created.json().id ?? created.json().agent?.id;
    expect(id).toBeTruthy();
    const url = `/api/v1/agents/${id}`;
    expect((await ctx.app.inject({ method: 'DELETE', url, cookies })).statusCode).toBe(200);
    expect((await ctx.app.inject({ method: 'GET', url, cookies })).statusCode).toBe(404);
  });
});

/** A lead export: a title and summary above the column names, problems in some rows. */
async function leadWorkbook() {
  const workbook = new ExcelJS.Workbook();
  const leads = workbook.addWorksheet('Leads');
  leads.getCell('A1').value = 'Gym · Test City';
  leads.getCell('A2').value = '5 leads · 4 with phone';
  leads.getRow(4).values = ['Business Name', 'Phone', 'Other Numbers', 'consent', 'consent_at', 'purpose'];
  leads.getRow(5).values = ['Shapes', '(204) 555-0101', '+1 204-555-0111, +1 204-555-0112', 'web_form', '2026-01-15', 'service'];
  leads.getRow(6).values = ['Rec Centre', '(204) 555-0102 ext. 5139', '', 'web_form', '2026-01-16', 'service'];
  leads.getRow(7).values = ['No Phone Gym', '', '+1 204-555-0113'];
  leads.getRow(8).values = ['Chain Gym', '(204) 555-0101', ''];
  leads.getRow(9).values = ['Overseas', '+44 20 7183 8750', ''];
  workbook.addWorksheet('Summary').addRow(['Total leads', 5]);
  return Buffer.from(await workbook.xlsx.writeBuffer()).toString('base64');
}

describe('contact sheet upload', () => {
  it('reads a lead export, points problems at sheet rows and imports the rest', async (t) => {
    if (!ctx) return t.skip();
    const cookies = await owner();
    const fileBase64 = await leadWorkbook();
    const staged = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/contact-lists/imports',
      cookies,
      payload: { name: 'Gyms', fileName: 'gym - Test City.xlsx', fileBase64, defaultCountry: 'US' },
    });
    expect(staged.statusCode).toBe(200);
    const body = staged.json();
    expect(body).toMatchObject({
      sheet: 'Leads',
      sheets: ['Leads', 'Summary'],
      headerRow: 4,
      rowCount: 5,
      previewRows: [5, 6, 7, 8, 9],
      mapping: { phone: 'Phone' },
      notices: ['Column names were read from row 4; the rows above it were skipped.'],
    });
    expect(body.check.validCount).toBe(2);
    expect(body.check.issues).toEqual([
      { row: 7, code: 'missing_phone', message: 'No phone number in this row' },
      { row: 8, code: 'duplicate', message: 'Same number as row 5', value: '(204) 555-0101' },
      expect.objectContaining({ row: 9, code: 'unsupported_country' }),
    ]);

    const recheck = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/contact-lists/imports/${body.id}/check`,
      cookies,
      payload: { fileBase64, mapping: { phone: 'Other Numbers', name: 'Business Name' }, defaultCountry: 'US' },
    });
    expect(recheck.json().validCount).toBe(2);
    expect(recheck.json().issues.map((issue: { row: number }) => issue.row)).toEqual([6, 8, 9]);

    const committed = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/contact-lists/imports/${body.id}/commit`,
      cookies,
      payload: { fileBase64, validRowsOnly: true, defaultCountry: 'US', mapping: { phone: 'Phone', name: 'Business Name' } },
    });
    expect(committed.statusCode).toBe(200);
    expect(committed.json()).toMatchObject({ imported: 2, countries: { US_CA: 2 } });

    const view = (await ctx.app.inject({ method: 'GET', url: `/api/v1/contact-lists/${committed.json().listId}`, cookies })).json();
    const people = view.contacts as Array<{ name: string; phone: string; details: Record<string, string> }>;
    expect(people.map((p) => [p.name, p.phone]).sort()).toEqual([
      ['Rec Centre', '+12045550102'],
      ['Shapes', '+12045550101'],
    ]);
    expect(people.find((p) => p.name === 'Shapes')!.details['Other Numbers']).toBe('+1 204-555-0111, +1 204-555-0112');

    // Consent belongs to the row it was written on, though the rows start below a title.
    const handle = createDb(ctx.config.DATABASE_URL);
    const me = (await ctx.app.inject({ method: 'GET', url: '/api/v1/me', cookies })).json();
    const consents = await handle.db.select().from(consentEvidence).where(eq(consentEvidence.organisationId, me.organisationId));
    expect(consents.map((c) => c.capturedAt.toISOString().slice(0, 10)).sort()).toEqual(['2026-01-15', '2026-01-16']);
    // Phone numbers stay out of stored import reports.
    const [stored] = await handle.db.select().from(csvImport).where(eq(csvImport.id, body.id));
    expect(JSON.stringify(stored?.validationJson)).not.toContain('555-0101');
    await handle.client.end({ timeout: 5 });
  });

  it('explains a file it cannot read, and a sheet with nobody to call', async (t) => {
    if (!ctx) return t.skip();
    const cookies = await owner();
    const pdf = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/contact-lists/imports',
      cookies,
      payload: { name: 'Bad', fileBase64: Buffer.from('%PDF-1.7 not a sheet').toString('base64') },
    });
    expect(pdf.statusCode).toBe(400);
    expect(pdf.json().error).toMatch(/This is a PDF/);

    const empty = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/contact-lists/imports',
      cookies,
      payload: { name: 'Empty', fileBase64: Buffer.from('phone,name\n').toString('base64') },
    });
    expect(empty.json().error).toBe('Found column names on row 1 of "Sheet1" but no contacts under them.');

    const csv = 'name,phone\nJane,not a number\n';
    const staged = await ctx.app.inject({ method: 'POST', url: '/api/v1/contact-lists/imports', cookies, payload: { name: 'None', csv } });
    const committed = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/contact-lists/imports/${staged.json().id}/commit`,
      cookies,
      payload: { csv, validRowsOnly: true },
    });
    expect(committed.statusCode).toBe(400);
    expect(committed.json().error).toMatch(/None of the 1 rows has a phone number/);
    const lists = await ctx.app.inject({ method: 'GET', url: '/api/v1/contact-lists', cookies });
    expect(lists.json().lists).toHaveLength(0);
  });
});
