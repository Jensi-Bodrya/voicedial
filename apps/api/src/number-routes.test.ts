import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '@voice/database';
import { loadConfig } from './config.js';
import { registerNumberRoutes } from './number-routes.js';
import { PlivoNumbers, NumberError } from './plivo-numbers.js';

const pg = new PGlite();
const db = drizzle(pg);
const config = loadConfig({
  DATABASE_URL: 'postgres://unused',
  AUTH_SECRET: 'test-secret',
  ENCRYPTION_MASTER_KEY: 'test-encryption-key',
  PHONE_HMAC_KEY: 'test-hmac',
  INTERNAL_SERVICE_TOKEN: 'internal-secret',
  PLIVO_AUTH_ID: 'MA-main',
  PLIVO_AUTH_TOKEN: 'provider-secret',
});
let app: ReturnType<typeof Fastify>, orgId: string, e164: string;
let serial = 0;
const headers = { role: 'admin' };
beforeAll(async () => {
  const dir = fileURLToPath(new URL('../../../packages/database/drizzle/', import.meta.url));
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort())
    await pg.exec(readFileSync(dir + file, 'utf8'));
}, 30000);
beforeEach(async () => {
  orgId = randomUUID();
  e164 = `+91${8000000000 + ++serial}`;
  await db.insert(schema.organisation).values({ id: orgId, name: 'Credits test' });
  app = Fastify();
  registerNumberRoutes(app, config, db as never, (req) => {
    if (req.headers.role !== 'admin') throw new NumberError('forbidden', 403);
    return {
      organisationId: typeof req.headers.org === 'string' ? req.headers.org : orgId,
      userId: 'owner',
    };
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
});
afterAll(async () => {
  await pg.close();
});
async function fund(credits = 1000, reference = 'invoice-1') {
  return app.inject({
    method: 'POST',
    url: '/api/v1/internal/plan/provision',
    headers: { 'x-internal-token': config.INTERNAL_SERVICE_TOKEN },
    payload: {
      organisationId: orgId,
      reference,
      credits,
      plivoSubaccount: `SA${orgId.replaceAll('-', '')}`,
      plivoComplianceId: randomUUID(),
      plivoApplicationId: '12345',
    },
  });
}
const buy = (key = randomUUID(), number = e164) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/phone-numbers/india/purchases',
    headers,
    payload: { e164: number, idempotencyKey: key, confirmCredits: 300 },
  });
async function balance() {
  const [a] = await db
    .select()
    .from(schema.creditAccount)
    .where(eq(schema.creditAccount.organisationId, orgId));
  return a!.balanceUnits / 60;
}
function success() {
  const purchase = vi.spyOn(PlivoNumbers.prototype, 'buy').mockResolvedValue();
  vi.spyOn(PlivoNumbers.prototype, 'owns').mockResolvedValue(true);
  return purchase;
}

describe('campaign number credits, with isolated PostgreSQL', () => {
  it('allows only trusted support to return a confirmed failed reservation once', async () => {
    await fund();
    vi.spyOn(PlivoNumbers.prototype, 'buy').mockRejectedValue(new Error('timeout'));
    const result = await buy();
    const url = `/api/v1/internal/plan/purchases/${result.json().purchase.id}/refund`;
    expect(
      (
        await app.inject({
          method: 'POST',
          url,
          headers,
          payload: { providerRejectionConfirmed: true },
        })
      ).statusCode,
    ).toBe(401);
    const request = {
      method: 'POST' as const,
      url,
      headers: { 'x-internal-token': config.INTERNAL_SERVICE_TOKEN },
      payload: { providerRejectionConfirmed: true },
    };
    expect((await app.inject(request)).statusCode).toBe(200);
    await app.inject(request);
    expect(await balance()).toBe(1000);
  });
  it('passes workspace provisioning to Plivo without using client-supplied prices', async () => {
    await fund();
    const [account] = await db
      .select()
      .from(schema.creditAccount)
      .where(eq(schema.creditAccount.organisationId, orgId));
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        Response.json({ numbers: [{ number: e164.slice(1), status: 'Success' }] }),
      );
    await new PlivoNumbers(config).buy(e164, account!);
    const [url, request] = fetch.mock.calls[0]!;
    expect(url).toContain(`/PhoneNumber/${e164.slice(1)}/`);
    expect(JSON.parse(String(request?.body))).toEqual({
      subaccount: account!.plivoSubaccount,
      compliance_application_id: account!.plivoComplianceId,
      app_id: '12345',
    });
  });
  it('deducts exactly 300 once and makes the purchased number available to campaigns', async () => {
    expect((await fund()).statusCode).toBe(200);
    const provider = success();
    const key = randomUUID();
    const first = await buy(key);
    expect(first.statusCode).toBe(200);
    expect(first.json().purchase.status).toBe('succeeded');
    await buy(key);
    expect(provider).toHaveBeenCalledOnce();
    expect(await balance()).toBe(700);
    const numbers = await db
      .select()
      .from(schema.phoneNumber)
      .where(eq(schema.phoneNumber.organisationId, orgId));
    expect(numbers).toHaveLength(1);
    expect(numbers[0]).toMatchObject({ e164, provider: 'plivo', complianceStatus: 'approved' });
  });
  it('rejects insufficient funds before contacting Plivo', async () => {
    await fund(299);
    const provider = success();
    expect((await buy()).statusCode).toBe(402);
    expect(await balance()).toBe(299);
    expect(provider).not.toHaveBeenCalled();
  });
  it('refunds a definite provider rejection exactly once', async () => {
    await fund();
    vi.spyOn(PlivoNumbers.prototype, 'buy').mockRejectedValue(
      Object.assign(new Error('rejected'), { providerStatus: 400 }),
    );
    const key = randomUUID();
    expect((await buy(key)).statusCode).toBe(409);
    await buy(key);
    expect(await balance()).toBe(1000);
    const rows = await db
      .select()
      .from(schema.creditLedger)
      .where(eq(schema.creditLedger.organisationId, orgId));
    expect(rows.map((r) => r.amountUnits / 60).sort((a, b) => a - b)).toEqual([-300, 300, 1000]);
  });
  it('keeps timeouts pending, blocks duplicate buys, and reconciles without another charge', async () => {
    await fund();
    const provider = vi
      .spyOn(PlivoNumbers.prototype, 'buy')
      .mockRejectedValue(new Error('timeout'));
    const result = await buy();
    expect(result.statusCode).toBe(202);
    expect(await balance()).toBe(700);
    expect((await buy()).statusCode).toBe(409);
    expect(provider).toHaveBeenCalledOnce();
    vi.spyOn(PlivoNumbers.prototype, 'owns').mockResolvedValue(true);
    const id = result.json().purchase.id;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/phone-numbers/india/purchases/${id}/reconcile`,
          headers,
          payload: {},
        })
      ).json().purchase.status,
    ).toBe('succeeded');
    expect(await balance()).toBe(700);
    expect(provider).toHaveBeenCalledOnce();
  });
  it('does not refund a successful buy while activation is not yet visible', async () => {
    await fund();
    vi.spyOn(PlivoNumbers.prototype, 'buy').mockResolvedValue();
    vi.spyOn(PlivoNumbers.prototype, 'owns').mockRejectedValue(
      Object.assign(new Error('not visible'), { providerStatus: 404 }),
    );
    expect((await buy()).statusCode).toBe(202);
    expect(await balance()).toBe(700);
  });
  it('serializes competing purchases so credits cannot go negative', async () => {
    await fund(300);
    const provider = success();
    const results = await Promise.all([buy(), buy(randomUUID(), `+91${8000000000 + ++serial}`)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 402]);
    expect(await balance()).toBe(0);
    expect(provider).toHaveBeenCalledOnce();
  });
  it('does not let browser users fund credits and deduplicates plan grants', async () => {
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/internal/plan/provision',
          headers,
          payload: {},
        })
      ).statusCode,
    ).toBe(401);
    await fund();
    await fund();
    expect(await balance()).toBe(1000);
  });
  it('enforces permissions and requires credit confirmation', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/v1/plan' })).statusCode).toBe(403);
    await fund();
    const provider = success();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/phone-numbers/india/purchases',
          headers,
          payload: { e164, idempotencyKey: randomUUID(), confirmCredits: 1 },
        })
      ).statusCode,
    ).toBe(400);
    expect(provider).not.toHaveBeenCalled();
  });
  it('does not expose another workspace purchase through reconciliation', async () => {
    await fund();
    vi.spyOn(PlivoNumbers.prototype, 'buy').mockRejectedValue(new Error('timeout'));
    const result = await buy();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/phone-numbers/india/purchases/${result.json().purchase.id}/reconcile`,
          headers: { ...headers, org: 'another-workspace' },
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
  });
  it('returns only selectable number details, hiding supplier rates', async () => {
    await fund();
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        objects: [
          {
            number: e164.slice(1),
            voice_enabled: true,
            city: 'Mumbai',
            monthly_rental_rate: '999',
            setup_rate: '50',
          },
        ],
      }),
    );
    const result = await app.inject({
      method: 'GET',
      url: '/api/v1/phone-numbers/india/available',
      headers,
    });
    expect(result.json()).toEqual({ source: 'provider', numbers: [{ e164, city: 'Mumbai' }], credits: 300 });
    expect(fetch.mock.calls[0]?.[0]).toContain('country_iso=IN');
  });
});

describe('platform number pool and US/Canada numbers', () => {
  const internal = { 'x-internal-token': config.INTERNAL_SERVICE_TOKEN };
  const usNumber = () => `+1415${String(5550000 + ++serial).slice(-7)}`;
  const addToPool = (numbers: Array<Record<string, string>>) =>
    app.inject({ method: 'POST', url: '/api/v1/internal/number-pool', headers: internal, payload: { numbers } });
  const available = (country: string, pattern = '') =>
    app.inject({
      method: 'GET',
      url: `/api/v1/phone-numbers/available?country=${country}&pattern=${pattern}`,
      headers,
    });
  const claim = (poolId: string, key = randomUUID()) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/phone-numbers/claims',
      headers,
      payload: { poolId, idempotencyKey: key, confirmCredits: 300 },
    });
  async function withTelnyx() {
    await app.close();
    app = Fastify();
    registerNumberRoutes(
      app,
      { ...config, TELNYX_API_KEY: 'telnyx-key', TELNYX_CONNECTION_ID: 'conn-1' },
      db as never,
      () => ({ organisationId: orgId, userId: 'owner' }),
    );
  }

  it('lets only ops add pool numbers and derives the provider from the country', async () => {
    const number = usNumber();
    expect(
      (await app.inject({ method: 'POST', url: '/api/v1/internal/number-pool', headers, payload: { numbers: [{ e164: number }] } }))
        .statusCode,
    ).toBe(401);
    expect((await addToPool([{ e164: number, locality: 'San Francisco, CA' }])).json()).toEqual({ added: 1, skipped: 0 });
    expect((await addToPool([{ e164: number }])).json()).toEqual({ added: 0, skipped: 1 });
    expect((await addToPool([{ e164: number.replace('+1', '+91'), country: 'US' }])).statusCode).toBe(400);
    const [row] = await db.select().from(schema.numberPool).where(eq(schema.numberPool.e164, number));
    expect(row).toMatchObject({ provider: 'telnyx', country: 'US', status: 'available' });
  });

  it('offers pool numbers first and charges 300 credits once to claim one', async () => {
    await fund();
    const number = usNumber();
    await addToPool([{ e164: number, locality: 'San Francisco, CA' }]);
    const offered = await available('US_CA', number.slice(1, 7));
    expect(offered.json().source).toBe('pool');
    const choice = offered.json().numbers.find((n: { e164: string }) => n.e164 === number);
    expect(choice).toMatchObject({ e164: number, city: 'San Francisco, CA' });
    const key = randomUUID();
    expect((await claim(choice.id, key)).statusCode).toBe(200);
    expect((await claim(choice.id, key)).statusCode).toBe(200);
    expect(await balance()).toBe(700);
    const numbers = await db.select().from(schema.phoneNumber).where(eq(schema.phoneNumber.organisationId, orgId));
    expect(numbers).toEqual([expect.objectContaining({ e164: number, provider: 'telnyx', complianceStatus: 'approved' })]);
    // Another workspace cannot take the same number.
    const other = randomUUID();
    await db.insert(schema.organisation).values({ id: other, name: 'Other' });
    const taken = await app.inject({
      method: 'POST',
      url: '/api/v1/phone-numbers/claims',
      headers: { ...headers, org: other },
      payload: { poolId: choice.id, idempotencyKey: randomUUID(), confirmCredits: 300 },
    });
    expect(taken.statusCode).toBe(409);
  });

  it('does not charge when credits are short', async () => {
    await fund(299);
    const number = usNumber();
    await addToPool([{ e164: number }]);
    const [row] = await db.select().from(schema.numberPool).where(eq(schema.numberPool.e164, number));
    expect((await claim(row!.id)).statusCode).toBe(402);
    expect(await balance()).toBe(299);
    const [after] = await db.select().from(schema.numberPool).where(eq(schema.numberPool.id, row!.id));
    expect(after!.status).toBe('available');
  });

  it('falls back to a Telnyx search when the pool has no matching number', async () => {
    await withTelnyx();
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        data: [
          {
            phone_number: '+12025550111',
            cost_information: { monthly_cost: '1.00' },
            region_information: [
              { region_type: 'location', region_name: 'Washington' },
              { region_type: 'state', region_name: 'DC' },
            ],
          },
        ],
      }),
    );
    const result = await available('US_CA', '999');
    expect(result.json()).toEqual({
      source: 'provider',
      numbers: [{ e164: '+12025550111', city: 'Washington, DC' }],
      credits: 300,
    });
    const url = new URL(String(fetch.mock.calls[0]![0]));
    expect(url.pathname).toBe('/v2/available_phone_numbers');
    expect(url.searchParams.get('filter[country_code]')).toBe('US');
    expect(url.searchParams.get('filter[national_destination_code]')).toBe('999');
  });

  it('never offers or orders a toll-free number', async () => {
    await withTelnyx();
    await fund();
    await db.delete(schema.numberPool);
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ data: [{ phone_number: '+18333302813' }, { phone_number: '+19162700758' }] }),
    );
    const result = await available('US_CA', '');
    expect(result.json().numbers.map((n: { e164: string }) => n.e164)).toEqual(['+19162700758']);
    fetch.mockClear();
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/phone-numbers/purchases',
      headers,
      payload: { e164: '+18333302813', idempotencyKey: randomUUID(), confirmCredits: 300 },
    });
    expect(refused.statusCode).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reads what people type as an area code, with or without the leading 1', async () => {
    await withTelnyx();
    await db.delete(schema.numberPool);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ data: [] }));
    const queried = async (pattern: string) => {
      await available('US_CA', pattern);
      return new URL(String(fetch.mock.calls.at(-1)![0])).searchParams;
    };
    expect((await queried('1415')).get('filter[national_destination_code]')).toBe('415');
    const longer = await queried('14155');
    expect(longer.get('filter[national_destination_code]')).toBe('415');
    expect(longer.get('filter[phone_number][starts_with]')).toBe('5');
    expect((await queried('41')).get('filter[phone_number][starts_with]')).toBe('41');
    expect((await queried('')).has('filter[national_destination_code]')).toBe(false);
  });

  it('orders a US number on the calling connection and refunds a declined order', async () => {
    await withTelnyx();
    await fund();
    const ok = usNumber();
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ data: { id: 'ord-1', status: 'success' } }))
      .mockResolvedValueOnce(Response.json({ data: { id: 'ord-2', status: 'failure' } }));
    const bought = await app.inject({
      method: 'POST',
      url: '/api/v1/phone-numbers/purchases',
      headers,
      payload: { e164: ok, idempotencyKey: randomUUID(), confirmCredits: 300 },
    });
    expect(bought.json().purchase).toMatchObject({ status: 'succeeded', provider: 'telnyx' });
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({
      phone_numbers: [{ phone_number: ok }],
      connection_id: 'conn-1',
    });
    const declined = await app.inject({
      method: 'POST',
      url: '/api/v1/phone-numbers/purchases',
      headers,
      payload: { e164: usNumber(), idempotencyKey: randomUUID(), confirmCredits: 300 },
    });
    expect(declined.statusCode).toBe(409);
    expect(await balance()).toBe(700);
  });
});

describe('requested numbers', () => {
  const internal = { 'x-internal-token': config.INTERNAL_SERVICE_TOKEN };
  async function credit(credits: number) {
    await app.inject({
      method: 'POST',
      url: '/api/v1/internal/plan/provision',
      headers: internal,
      payload: { organisationId: orgId, reference: randomUUID(), credits },
    });
  }
  const request = (country = 'IN', key = randomUUID()) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/phone-numbers/requests',
      headers,
      payload: { country, preference: 'Bengaluru', idempotencyKey: key, confirmCredits: 300 },
    });
  const plan = async () => (await app.inject({ method: 'GET', url: '/api/v1/plan', headers })).json();

  it('tells a workspace without its own KYC that India needs a request, and hides the search', async () => {
    await credit(1000);
    const body = await plan();
    expect(body.lanes.IN).toEqual({ pool: expect.any(Number), purchase: false });
    const fetch = vi.spyOn(globalThis, 'fetch');
    const found = await app.inject({ method: 'GET', url: '/api/v1/phone-numbers/available?country=IN', headers });
    expect(found.json().source === 'none' || found.json().source === 'pool').toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('charges 300 credits once however often the request is repeated', async () => {
    await credit(1000);
    const key = randomUUID();
    const first = await request('IN', key);
    expect(first.statusCode).toBe(200);
    expect(first.json().request).toMatchObject({ country: 'IN', status: 'pending', preference: 'Bengaluru', credits: 300 });
    expect((await request('IN', key)).json().request.id).toBe(first.json().request.id);
    expect((await plan()).balance).toBe(700);
    expect((await plan()).requests).toHaveLength(1);
  });

  it('refuses a request the balance cannot cover', async () => {
    await credit(100);
    const refused = await request();
    expect(refused.statusCode).toBe(402);
    expect((await plan()).balance).toBe(100);
    expect((await plan()).requests).toEqual([]);
  });

  it('only allows a request when the providers cannot sell a number right now', async () => {
    await credit(1000);
    await db.delete(schema.numberPool);
    const live = loadConfig({
      DATABASE_URL: 'postgres://unused',
      AUTH_SECRET: 'test-secret',
      ENCRYPTION_MASTER_KEY: 'test-encryption-key',
      PHONE_HMAC_KEY: 'test-hmac',
      INTERNAL_SERVICE_TOKEN: 'internal-secret',
      TELNYX_API_KEY: 'key',
      TELNYX_CONNECTION_ID: 'connection',
    });
    const withTelnyxApp = Fastify();
    registerNumberRoutes(withTelnyxApp, live, db as never, () => ({ organisationId: orgId, userId: 'owner' }));
    const send = () =>
      withTelnyxApp.inject({
        method: 'POST',
        url: '/api/v1/phone-numbers/requests',
        payload: { country: 'US_CA', idempotencyKey: randomUUID(), confirmCredits: 300 },
      });
    const stock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ data: [{ phone_number: '+12025550111' }] }));
    expect((await send()).statusCode).toBe(409);
    expect((await plan()).balance).toBe(1000);
    // Sold out, or the provider is unreachable: a request is then the way to get a number.
    stock.mockImplementation(async () => Response.json({ data: [] }));
    expect((await send()).statusCode).toBe(200);
    stock.mockRejectedValue(new Error('down'));
    expect((await send()).statusCode).toBe(200);
    await withTelnyxApp.close();
  });

  it('lets only ops fulfil a request, which adds the number without charging again', async () => {
    await credit(1000);
    const { id } = (await request()).json().request;
    const url = `/api/v1/internal/number-requests/${id}/fulfil`;
    const e164 = `+91${8000000000 + ++serial}`;
    expect((await app.inject({ method: 'POST', url, headers, payload: { e164 } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url, headers: internal, payload: { e164: '+14155550100' } })).statusCode).toBe(400);
    const done = await app.inject({ method: 'POST', url, headers: internal, payload: { e164 } });
    expect(done.json().request.status).toBe('fulfilled');
    await app.inject({ method: 'POST', url, headers: internal, payload: { e164 } });
    const body = await plan();
    expect(body.balance).toBe(700);
    expect(body.numbers).toEqual([expect.objectContaining({ e164, provider: 'plivo' })]);
    const refund = await app.inject({ method: 'POST', url: `/api/v1/internal/number-requests/${id}/cancel`, headers: internal });
    expect(refund.statusCode).toBe(409);
  });

  it('refunds a cancelled request exactly once and lists what is still pending', async () => {
    await credit(1000);
    const { id } = (await request()).json().request;
    const queue = await app.inject({ method: 'GET', url: '/api/v1/internal/number-requests', headers: internal });
    expect(queue.json().requests.map((r: { id: string }) => r.id)).toContain(id);
    const url = `/api/v1/internal/number-requests/${id}/cancel`;
    expect((await app.inject({ method: 'POST', url, headers: internal })).json().request.status).toBe('cancelled');
    await app.inject({ method: 'POST', url, headers: internal });
    expect((await plan()).balance).toBe(1000);
  });
});
