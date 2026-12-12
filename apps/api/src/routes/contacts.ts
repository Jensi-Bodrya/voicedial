import { type FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { eq, and, desc, getTableColumns, inArray, ne } from 'drizzle-orm';
import { createId } from '@voice/contracts';
import {
  encryptString,
  decryptString,
  hmacPhone,
  contact,
  contactList,
  contactListMember,
  csvImport,
  consentEvidence,
  suppressionEntry,
  campaign,
} from '@voice/database';
import { parseCsv, detectMapping, validateImportRows, normalizeToE164 } from '@voice/domain';
import {
  MAX_SHEET_BYTES,
  MAX_SHEET_ROWS,
  SheetReadError,
  readContactSheet,
} from '../spreadsheet.js';
import type { RouteContext } from '../create-app.js';
import { checkCrmFee, crmUsage } from '../crm-fee.js';
import { keysetBefore, readPage, toPage, tsText,
  ARCHIVED_LIST,
  type Auth,
  FINISHED_CAMPAIGN,
  LIST_PAGE,
  STARTED_CAMPAIGN,
  contactPhoneProblem,
  isCallableNumber,
  mustAuth,
  phoneLane,
} from './shared.js';

export function registerContactsRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const { audit, config, db, guard, outbox } = ctx;
  /** Numbers written without a country code are read as this country's. */
  const importCountry = (value: unknown): 'IN' | 'US' => (value === 'US' ? 'US' : 'IN');

  type UploadBody = { csv?: unknown; rowNumbers?: unknown; fileBase64?: unknown; sheet?: unknown };
  type Upload = {
    csv: string;
    parsed: ReturnType<typeof parseCsv>;
    sheet?: string;
    sheets?: string[];
    notices: string[];
  };

  /**
   * The contact sheet of a request. The browser sends the uploaded file itself on every step and
   * the server reads it again, so converted text larger than a request allows never travels.
   * Older clients send CSV text instead.
   */
  function readUpload(body: UploadBody): Upload | { status: number; error: string } {
    let csv: string;
    let rowNumbers: unknown = body.rowNumbers;
    let picked: { sheet: string; sheets: string[]; notices: string[] } | undefined;
    if (typeof body.fileBase64 === 'string' && body.fileBase64) {
      const data = Buffer.from(body.fileBase64, 'base64');
      if (!data.length) return { status: 400, error: 'Choose a spreadsheet to upload.' };
      if (data.length > MAX_SHEET_BYTES)
        return { status: 413, error: 'Upload a spreadsheet smaller than 3 MB.' };
      try {
        const sheet = readContactSheet(
          data,
          typeof body.sheet === 'string' ? body.sheet : undefined,
        );
        csv = sheet.csv;
        rowNumbers = sheet.rowNumbers;
        picked = sheet;
      } catch (error) {
        if (error instanceof SheetReadError) return { status: 400, error: error.message };
        throw error;
      }
    } else if (typeof body.csv === 'string' && body.csv.trim()) {
      csv = body.csv;
    } else {
      return { status: 400, error: 'Choose a spreadsheet to upload.' };
    }
    const parsed = parseCsv(csv, { rowNumbers });
    if (!parsed.rows.length) {
      return {
        status: 400,
        error: parsed.headerRow
          ? `Found column names on row ${parsed.headerRow}${picked ? ` of "${picked.sheet}"` : ''} but no contacts under them.`
          : 'This file has no contacts in it.',
      };
    }
    if (parsed.rows.length > MAX_SHEET_ROWS) {
      return {
        status: 413,
        error: `This sheet has ${parsed.rows.length.toLocaleString('en-US')} rows. Upload at most ${MAX_SHEET_ROWS.toLocaleString('en-US')} contacts per list.`,
      };
    }
    return {
      csv,
      parsed,
      sheet: picked?.sheet,
      sheets: picked?.sheets,
      notices: [...(picked?.notices ?? []), ...parsed.notices],
    };
  }

  type UploadMapping = {
    phone: string;
    name?: string;
    consent?: string;
    custom?: Record<string, string>;
  };

  /** Which rows will import and why the others will not, without changing anything. */
  async function checkUpload(
    orgId: string,
    parsed: ReturnType<typeof parseCsv>,
    mapping: UploadMapping,
    defaultCountry: 'IN' | 'US',
  ) {
    const suppressed = await db
      .select({ phoneHash: suppressionEntry.phoneHash })
      .from(suppressionEntry)
      .where(eq(suppressionEntry.organisationId, orgId));
    return validateImportRows(
      parsed.rows,
      mapping,
      new Set(suppressed.map((x) => x.phoneHash)),
      (p) => hmacPhone(p, config.PHONE_HMAC_KEY),
      { defaultCountry, isCallable: isCallableNumber, rowNumbers: parsed.rowNumbers },
    );
  }

  /** The mapping the customer chose, kept to columns that exist in the sheet. */
  function uploadMapping(
    parsed: ReturnType<typeof parseCsv>,
    chosen: Partial<UploadMapping> | undefined,
  ): UploadMapping {
    const detected = detectMapping(parsed.headers, parsed.rows);
    const has = (column: unknown): column is string =>
      typeof column === 'string' && parsed.headers.includes(column);
    return {
      phone: has(chosen?.phone) ? chosen.phone : detected.phone,
      name: chosen && 'name' in chosen ? (has(chosen.name) ? chosen.name : '') : detected.name,
      consent: detected.consent,
    };
  }

  app.post('/api/v1/contact-lists/imports', { bodyLimit: 5 * 1024 * 1024 }, async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageContacts');
    const b = (req.body ?? {}) as UploadBody & { name?: string; defaultCountry?: string };
    const upload = readUpload(b);
    if ('error' in upload) return reply.code(upload.status).send({ error: upload.error });
    const { parsed } = upload;
    const mapping = detectMapping(parsed.headers, parsed.rows);
    const id = createId('imp');
    await db.insert(csvImport).values({
      id,
      organisationId: auth.organisationId,
      listName: String(b.name ?? '').trim() || 'Contacts',
      mappingJson: mapping as unknown as Record<string, unknown>,
      validationJson: { headers: parsed.headers, rowCount: parsed.rows.length },
      status: 'staged',
    });
    const check = await checkUpload(
      auth.organisationId,
      parsed,
      mapping,
      importCountry(b.defaultCountry),
    );
    return {
      id,
      headers: parsed.headers,
      mapping,
      preview: parsed.rows.slice(0, 5),
      previewRows: parsed.rowNumbers.slice(0, 5),
      rowCount: parsed.rows.length,
      headerRow: parsed.headerRow,
      sheet: upload.sheet,
      sheets: upload.sheets ?? [],
      notices: upload.notices,
      check: { validCount: check.valid.length, issues: check.issues },
    };
  });

  // Re-checks the rows when the customer picks another phone column or default country.
  app.post(
    '/api/v1/contact-lists/imports/:id/check',
    { bodyLimit: 5 * 1024 * 1024 },
    async (req, reply) => {
      const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
      guard(req, 'manageContacts');
      const { id } = req.params as { id: string };
      const [imp] = await db
        .select({ id: csvImport.id })
        .from(csvImport)
        .where(and(eq(csvImport.id, id), eq(csvImport.organisationId, auth.organisationId)));
      if (!imp) return reply.code(404).send({ error: 'not_found' });
      const b = (req.body ?? {}) as UploadBody & {
        mapping?: Partial<UploadMapping>;
        defaultCountry?: string;
      };
      const upload = readUpload(b);
      if ('error' in upload) return reply.code(upload.status).send({ error: upload.error });
      const check = await checkUpload(
        auth.organisationId,
        upload.parsed,
        uploadMapping(upload.parsed, b.mapping),
        importCountry(b.defaultCountry),
      );
      return { validCount: check.valid.length, issues: check.issues };
    },
  );

  app.get('/api/v1/contact-lists/imports/:id/validation', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const [imp] = await db
      .select()
      .from(csvImport)
      .where(and(eq(csvImport.id, id), eq(csvImport.organisationId, auth.organisationId)));
    if (!imp) return reply.code(404).send({ error: 'not_found' });
    return imp;
  });
  app.post(
    '/api/v1/contact-lists/imports/:id/commit',
    { bodyLimit: 5 * 1024 * 1024 },
    async (req, reply) => {
      const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
      guard(req, 'manageContacts');
      const { id } = req.params as { id: string };
      const b = (req.body ?? {}) as UploadBody & {
        mapping?: Partial<UploadMapping>;
        validRowsOnly?: boolean;
        defaultCountry?: 'IN' | 'US';
      };
      const [imp] = await db
        .select()
        .from(csvImport)
        .where(and(eq(csvImport.id, id), eq(csvImport.organisationId, auth.organisationId)));
      if (!imp) return reply.code(404).send({ error: 'not_found' });
      const upload = readUpload(b);
      if ('error' in upload) return reply.code(upload.status).send({ error: upload.error });
      const { parsed } = upload;
      const chosen = uploadMapping(parsed, b.mapping);
      // Every column the customer uploaded travels with the contact unless it is the phone or name.
      const mapping = {
        ...chosen,
        custom:
          b.mapping?.custom ??
          Object.fromEntries(
            parsed.headers
              .filter((h) => h && h !== chosen.phone && h !== chosen.name)
              .map((h) => [h, h]),
          ),
      };
      const result = await checkUpload(
        auth.organisationId,
        parsed,
        mapping,
        importCountry(b.defaultCountry),
      );
      if (result.issues.length && !b.validRowsOnly) {
        return reply.code(400).send({
          error: 'validation_failed',
          issues: result.issues,
          validCount: result.valid.length,
        });
      }
      if (!result.valid.length) {
        return reply.code(400).send({
          error: `None of the ${parsed.rows.length.toLocaleString('en-US')} rows has a phone number that can be called. Check that "${chosen.phone}" is the phone column.`,
          issues: result.issues,
        });
      }
      const countries: Record<string, number> = {};
      for (const row of result.valid) {
        const lane = row.phone.startsWith('+91') ? 'IN' : 'US_CA';
        countries[lane] = (countries[lane] ?? 0) + 1;
      }
      const listId = createId('lst');
      await db.insert(contactList).values({
        id: listId,
        organisationId: auth.organisationId,
        name: imp.listName,
        sourceHash: createHash('sha256').update(upload.csv).digest('hex'),
        validCount: result.valid.length,
        issueCount: result.issues.length,
        countriesJson: countries,
        columnsJson: parsed.headers.filter(Boolean),
        status: 'ready',
      });
      // Batched so a few thousand rows finish well inside the serverless time limit.
      const hashes = result.valid.map((row) => hmacPhone(row.phone, config.PHONE_HMAC_KEY));
      const existingByHash = new Map<string, string>();
      for (let i = 0; i < hashes.length; i += 1000) {
        const found = await db
          .select({ id: contact.id, phoneHash: contact.phoneHash })
          .from(contact)
          .where(
            and(
              eq(contact.organisationId, auth.organisationId),
              inArray(contact.phoneHash, hashes.slice(i, i + 1000)),
            ),
          );
        for (const row of found) existingByHash.set(row.phoneHash, row.id);
      }
      const newContacts: Array<typeof contact.$inferInsert> = [];
      const members: Array<typeof contactListMember.$inferInsert> = [];
      const consents: Array<typeof consentEvidence.$inferInsert> = [];
      result.valid.forEach((row, index) => {
        const phoneHash = hashes[index]!;
        let contactId = existingByHash.get(phoneHash);
        if (!contactId) {
          contactId = createId('ctc');
          existingByHash.set(phoneHash, contactId);
          newContacts.push({
            id: contactId,
            organisationId: auth.organisationId,
            phoneE164Encrypted: encryptString(row.phone, config.ENCRYPTION_MASTER_KEY),
            phoneHash,
            name: row.name,
            localeHint: row.locale,
            customFieldsJson: row.custom,
          });
        }
        members.push({
          contactListId: listId,
          contactId,
          organisationId: auth.organisationId,
          rowDataJson: row.custom,
        });
        const original = parsed.rows[row.index];
        const source = mapping.consent ? original?.[mapping.consent]?.trim() : '';
        const capturedAt = original?.consent_at ? new Date(original.consent_at) : null;
        const purpose = original?.purpose;
        if (
          source &&
          capturedAt &&
          Number.isFinite(capturedAt.getTime()) &&
          capturedAt <= new Date() &&
          ['service', 'transactional', 'promotional'].includes(purpose ?? '')
        ) {
          consents.push({
            id: createId('cns'),
            organisationId: auth.organisationId,
            contactId,
            purpose: purpose!,
            source,
            wordingVersion: 'csv-import-v1',
            capturedAt,
          });
        }
      });
      for (let i = 0; i < newContacts.length; i += 500)
        await db
          .insert(contact)
          .values(newContacts.slice(i, i + 500))
          .onConflictDoNothing();
      for (let i = 0; i < members.length; i += 500)
        await db
          .insert(contactListMember)
          .values(members.slice(i, i + 500))
          .onConflictDoNothing();
      for (let i = 0; i < consents.length; i += 500)
        await db.insert(consentEvidence).values(consents.slice(i, i + 500));
      // Stored without the cell values: phone numbers are kept encrypted everywhere else.
      await db
        .update(csvImport)
        .set({
          status: 'committed',
          validationJson: {
            issues: result.issues.map(({ row, code, message }) => ({ row, code, message })),
          },
        })
        .where(eq(csvImport.id, id));
      await audit(auth.organisationId, auth.userId, 'contact_list.import', 'contact_list', listId);
      await checkCrmFee(db, auth.organisationId, req.log);
      return { listId, imported: result.valid.length, issues: result.issues, countries };
    },
  );
  app.get('/api/v1/contact-lists', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const [lists, usage] = await Promise.all([
      db
        .select()
        .from(contactList)
        .where(
          and(
            eq(contactList.organisationId, auth.organisationId),
            ne(contactList.status, ARCHIVED_LIST),
          ),
        ),
      crmUsage(db, auth.organisationId),
    ]);
    return { lists, crmUsage: usage };
  });

  // This month's contact lists used by campaigns and CRM fee, for the console's notice once deducted.
  app.get('/api/v1/crm-usage', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    return crmUsage(db, auth.organisationId);
  });

  async function ownedList(orgId: string, id: string) {
    const [row] = await db
      .select()
      .from(contactList)
      .where(
        and(
          eq(contactList.id, id),
          eq(contactList.organisationId, orgId),
          ne(contactList.status, ARCHIVED_LIST),
        ),
      );
    return row;
  }

  async function campaignsUsingList(orgId: string, listId: string) {
    return db
      .select()
      .from(campaign)
      .where(and(eq(campaign.contactListId, listId), eq(campaign.organisationId, orgId)));
  }

  /** Contacts cannot change under a campaign that is already calling from the list. */
  async function prepareListChange(orgId: string, listId: string): Promise<string | null> {
    const uses = await campaignsUsingList(orgId, listId);
    const started = uses.find((c) => STARTED_CAMPAIGN.includes(c.status));
    return started
      ? `Campaign "${started.name}" is using this list. Cancel it before changing contacts.`
      : null;
  }

  async function adjustListCounts(listId: string, removed: string | null, added: string | null) {
    const [list] = await db.select().from(contactList).where(eq(contactList.id, listId));
    if (!list) return;
    const countries = { ...(list.countriesJson ?? {}) };
    let validCount = list.validCount;
    if (removed) {
      const lane = phoneLane(removed);
      countries[lane] = Math.max(0, (countries[lane] ?? 0) - 1);
      if (!countries[lane]) delete countries[lane];
      validCount -= 1;
    }
    if (added) {
      const lane = phoneLane(added);
      countries[lane] = (countries[lane] ?? 0) + 1;
      validCount += 1;
    }
    await db
      .update(contactList)
      .set({ validCount: Math.max(0, validCount), countriesJson: countries })
      .where(eq(contactList.id, listId));
  }

  app.get('/api/v1/contact-lists/:id', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const list = await ownedList(auth.organisationId, id);
    if (!list) return reply.code(404).send({ error: 'not_found' });
    const q = req.query as { offset?: string };
    const offset = Math.max(0, Number(q.offset) || 0);
    const members = await db
      .select()
      .from(contactListMember)
      .where(
        and(
          eq(contactListMember.contactListId, id),
          eq(contactListMember.organisationId, auth.organisationId),
        ),
      )
      .orderBy(contactListMember.contactId)
      .limit(LIST_PAGE)
      .offset(offset);
    const people = members.length
      ? await db
          .select()
          .from(contact)
          .where(
            and(
              eq(contact.organisationId, auth.organisationId),
              inArray(
                contact.id,
                members.map((m) => m.contactId),
              ),
            ),
          )
      : [];
    const byId = new Map(people.map((c) => [c.id, c]));
    return {
      list,
      pageSize: LIST_PAGE,
      contacts: members.map((member) => {
        const person = byId.get(member.contactId);
        return {
          id: member.contactId,
          name: person?.name ?? '',
          phone: person
            ? decryptString(person.phoneE164Encrypted, config.ENCRYPTION_MASTER_KEY)
            : '',
          details: member.rowDataJson ?? {},
        };
      }),
    };
  });

  app.patch('/api/v1/contact-lists/:id', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageContacts');
    const { id } = req.params as { id: string };
    const list = await ownedList(auth.organisationId, id);
    if (!list) return reply.code(404).send({ error: 'not_found' });
    const name = String((req.body as { name?: unknown }).name ?? '').trim();
    if (!name) return reply.code(400).send({ error: 'Enter a list name.' });
    await db.update(contactList).set({ name }).where(eq(contactList.id, id));
    await audit(auth.organisationId, auth.userId, 'contact_list.rename', 'contact_list', id);
    await checkCrmFee(db, auth.organisationId, req.log);
    return { id, name };
  });

  app.delete('/api/v1/contact-lists/:id', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageContacts');
    const { id } = req.params as { id: string };
    const list = await ownedList(auth.organisationId, id);
    if (!list) return reply.code(404).send({ error: 'not_found' });
    const uses = await campaignsUsingList(auth.organisationId, id);
    const open = uses.find((c) => !FINISHED_CAMPAIGN.includes(c.status));
    if (open)
      return reply
        .code(409)
        .send({
          error: `Campaign "${open.name}" uses this list. Delete or cancel that campaign first.`,
        });
    // Finished campaigns still read this list for their results, so it is hidden rather than erased.
    await db.update(contactList).set({ status: ARCHIVED_LIST }).where(eq(contactList.id, id));
    await audit(auth.organisationId, auth.userId, 'contact_list.delete', 'contact_list', id);
    await checkCrmFee(db, auth.organisationId, req.log);
    return { id };
  });

  app.patch('/api/v1/contact-lists/:id/contacts/:contactId', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageContacts');
    const { id, contactId } = req.params as { id: string; contactId: string };
    const orgId = auth.organisationId;
    const list = await ownedList(orgId, id);
    if (!list) return reply.code(404).send({ error: 'not_found' });
    const [member] = await db
      .select()
      .from(contactListMember)
      .where(
        and(eq(contactListMember.contactListId, id), eq(contactListMember.contactId, contactId)),
      );
    const [person] = await db
      .select()
      .from(contact)
      .where(and(eq(contact.id, contactId), eq(contact.organisationId, orgId)));
    if (!member || !person) return reply.code(404).send({ error: 'not_found' });
    const b = req.body as { name?: string; phone?: string; details?: Record<string, unknown> };
    const blocked = await prepareListChange(orgId, id);
    if (blocked) return reply.code(409).send({ error: blocked });
    const details = b.details
      ? Object.fromEntries(Object.entries(b.details).map(([k, v]) => [k, String(v ?? '')]))
      : (member.rowDataJson ?? {});
    const name = b.name === undefined ? person.name : b.name.trim();
    const current = decryptString(person.phoneE164Encrypted, config.ENCRYPTION_MASTER_KEY);
    const phone =
      b.phone === undefined
        ? current
        : normalizeToE164(String(b.phone), current.startsWith('+1') ? 'US' : 'IN');
    const phoneProblem = b.phone === undefined ? null : contactPhoneProblem(String(b.phone), phone);
    if (phoneProblem || !phone)
      return reply.code(400).send({ error: phoneProblem ?? 'Enter a phone number.' });

    if (phone === current) {
      // A contact can sit in several lists; the name is theirs, the sheet columns belong to this list.
      await db.update(contact).set({ name }).where(eq(contact.id, contactId));
      await db
        .update(contactListMember)
        .set({ rowDataJson: details })
        .where(
          and(eq(contactListMember.contactListId, id), eq(contactListMember.contactId, contactId)),
        );
      await audit(orgId, auth.userId, 'contact_list.contact_edit', 'contact_list', id);
      await checkCrmFee(db, auth.organisationId, req.log);
      return { id: contactId, name, phone, details };
    }

    // A new number is a different person to call: consent and opt-outs must not carry over.
    const phoneHash = hmacPhone(phone, config.PHONE_HMAC_KEY);
    const [suppressed] = await db
      .select()
      .from(suppressionEntry)
      .where(
        and(eq(suppressionEntry.organisationId, orgId), eq(suppressionEntry.phoneHash, phoneHash)),
      );
    if (suppressed) return reply.code(400).send({ error: 'This number opted out of calls.' });
    const [existing] = await db
      .select()
      .from(contact)
      .where(and(eq(contact.organisationId, orgId), eq(contact.phoneHash, phoneHash)));
    const nextId = existing?.id ?? createId('ctc');
    if (existing) {
      const [already] = await db
        .select()
        .from(contactListMember)
        .where(
          and(eq(contactListMember.contactListId, id), eq(contactListMember.contactId, nextId)),
        );
      if (already) return reply.code(409).send({ error: 'This number is already in the list.' });
      await db.update(contact).set({ name }).where(eq(contact.id, nextId));
    } else {
      await db.insert(contact).values({
        id: nextId,
        organisationId: orgId,
        phoneE164Encrypted: encryptString(phone, config.ENCRYPTION_MASTER_KEY),
        phoneHash,
        name,
        localeHint: person.localeHint,
        customFieldsJson: details,
      });
    }
    await db
      .delete(contactListMember)
      .where(
        and(eq(contactListMember.contactListId, id), eq(contactListMember.contactId, contactId)),
      );
    await db.insert(contactListMember).values({
      contactListId: id,
      contactId: nextId,
      organisationId: orgId,
      rowDataJson: details,
    });
    await adjustListCounts(id, current, phone);
    await audit(orgId, auth.userId, 'contact_list.contact_edit', 'contact_list', id);
    await checkCrmFee(db, auth.organisationId, req.log);
    return { id: nextId, name, phone, details };
  });

  app.post('/api/v1/contact-lists/:id/contacts', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageContacts');
    const { id } = req.params as { id: string };
    const orgId = auth.organisationId;
    const list = await ownedList(orgId, id);
    if (!list) return reply.code(404).send({ error: 'not_found' });
    const b = req.body as { name?: string; phone?: string; details?: Record<string, unknown> };
    const blocked = await prepareListChange(orgId, id);
    if (blocked) return reply.code(409).send({ error: blocked });
    // Numbers typed without a country code follow the list: Indian lists default to +91.
    const lane = list.countriesJson?.IN ? 'IN' : list.countriesJson?.US_CA ? 'US' : 'IN';
    const phone = normalizeToE164(String(b.phone ?? ''), lane);
    const phoneProblem = contactPhoneProblem(String(b.phone ?? ''), phone);
    if (phoneProblem || !phone)
      return reply.code(400).send({ error: phoneProblem ?? 'Enter a phone number.' });
    const name = String(b.name ?? '').trim();
    const details = Object.fromEntries(
      Object.entries(b.details ?? {}).map(([k, v]) => [k, String(v ?? '')]),
    );
    const phoneHash = hmacPhone(phone, config.PHONE_HMAC_KEY);
    const [suppressed] = await db
      .select()
      .from(suppressionEntry)
      .where(
        and(eq(suppressionEntry.organisationId, orgId), eq(suppressionEntry.phoneHash, phoneHash)),
      );
    if (suppressed) return reply.code(400).send({ error: 'This number opted out of calls.' });
    const [existing] = await db
      .select()
      .from(contact)
      .where(and(eq(contact.organisationId, orgId), eq(contact.phoneHash, phoneHash)));
    const contactId = existing?.id ?? createId('ctc');
    if (existing) {
      const [already] = await db
        .select()
        .from(contactListMember)
        .where(
          and(eq(contactListMember.contactListId, id), eq(contactListMember.contactId, contactId)),
        );
      if (already) return reply.code(409).send({ error: 'This number is already in the list.' });
      if (name) await db.update(contact).set({ name }).where(eq(contact.id, contactId));
    } else {
      await db.insert(contact).values({
        id: contactId,
        organisationId: orgId,
        phoneE164Encrypted: encryptString(phone, config.ENCRYPTION_MASTER_KEY),
        phoneHash,
        name,
        customFieldsJson: details,
      });
    }
    await db.insert(contactListMember).values({
      contactListId: id,
      contactId,
      organisationId: orgId,
      rowDataJson: details,
    });
    await adjustListCounts(id, null, phone);
    await audit(orgId, auth.userId, 'contact_list.contact_add', 'contact_list', id);
    await checkCrmFee(db, auth.organisationId, req.log);
    return { id: contactId, name: name || existing?.name || '', phone, details };
  });

  app.delete('/api/v1/contact-lists/:id/contacts/:contactId', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageContacts');
    const { id, contactId } = req.params as { id: string; contactId: string };
    const orgId = auth.organisationId;
    const list = await ownedList(orgId, id);
    if (!list) return reply.code(404).send({ error: 'not_found' });
    const [person] = await db
      .select()
      .from(contact)
      .where(and(eq(contact.id, contactId), eq(contact.organisationId, orgId)));
    const blocked = await prepareListChange(orgId, id);
    if (blocked) return reply.code(409).send({ error: blocked });
    const removed = await db
      .delete(contactListMember)
      .where(
        and(eq(contactListMember.contactListId, id), eq(contactListMember.contactId, contactId)),
      )
      .returning();
    if (!removed.length || !person) return reply.code(404).send({ error: 'not_found' });
    await adjustListCounts(
      id,
      decryptString(person.phoneE164Encrypted, config.ENCRYPTION_MASTER_KEY),
      null,
    );
    await audit(orgId, auth.userId, 'contact_list.contact_remove', 'contact_list', id);
    await checkCrmFee(db, auth.organisationId, req.log);
    return { id: contactId };
  });

  app.get('/api/v1/contacts', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const page = readPage(req.query, reply);
    if (!page) return reply;
    const rows = await db
      .select({
        id: contact.id,
        name: contact.name,
        localeHint: contact.localeHint,
        phoneHash: contact.phoneHash,
        customFieldsJson: contact.customFieldsJson,
        cursorTs: tsText(contact.createdAt),
      })
      .from(contact)
      .where(
        and(
          eq(contact.organisationId, auth.organisationId),
          keysetBefore(contact.createdAt, contact.id, page.cursor),
        ),
      )
      .orderBy(desc(contact.createdAt), desc(contact.id))
      .limit(page.limit + 1);
    const { items, nextCursor } = toPage(rows, page.limit, (r) => r.cursorTs);
    return {
      nextCursor,
      contacts: items.map((c) => ({
        id: c.id,
        name: c.name,
        localeHint: c.localeHint,
        phoneHash: c.phoneHash,
        customFields: c.customFieldsJson,
      })),
    };
  });

  app.post('/api/v1/contacts/:id/consent-evidence', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageContacts');
    const { id } = req.params as { id: string };
    const b = req.body as { purpose: string; source: string };
    const cid = createId('cns');
    await db.insert(consentEvidence).values({
      id: cid,
      organisationId: auth.organisationId,
      contactId: id,
      purpose: b.purpose,
      source: b.source,
      wordingVersion: 'consent-v1',
      capturedAt: new Date(),
    });
    return { id: cid };
  });

  app.post('/api/v1/suppression', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageContacts');
    const b = req.body as { phone: string; reason: string; sourceCallId?: string };
    const id = createId('sup');
    await db.insert(suppressionEntry).values({
      id,
      organisationId: auth.organisationId,
      phoneHash: hmacPhone(b.phone, config.PHONE_HMAC_KEY),
      reason: b.reason,
      sourceCallId: b.sourceCallId,
      scope: 'global',
    });
    await outbox(auth.organisationId, 'contact.opted_out', { phoneHash: 'redacted' });
    return { id };
  });

  app.get('/api/v1/suppression', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const page = readPage(req.query, reply);
    if (!page) return reply;
    const rows = await db
      .select({ ...getTableColumns(suppressionEntry), cursorTs: tsText(suppressionEntry.createdAt) })
      .from(suppressionEntry)
      .where(
        and(
          eq(suppressionEntry.organisationId, auth.organisationId),
          keysetBefore(suppressionEntry.createdAt, suppressionEntry.id, page.cursor),
        ),
      )
      .orderBy(desc(suppressionEntry.createdAt), desc(suppressionEntry.id))
      .limit(page.limit + 1);
    const { items, nextCursor } = toPage(rows, page.limit, (r) => r.cursorTs);
    return { entries: items.map(({ cursorTs: _c, ...entry }) => entry), nextCursor };
  });
}
