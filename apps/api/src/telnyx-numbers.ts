import type { Config } from './config.js';
import { NumberError } from './plivo-numbers.js';

export type NumberOrderStatus = 'pending' | 'success' | 'failure';

// Telnyx refuses toll-free orders from accounts registered with a free email address (error 20003),
// and campaigns call out from local numbers anyway, so toll-free numbers are never offered.
const TOLL_FREE = /^\+1(800|833|844|855|866|877|888)\d{7}$/;
export const isTollFree = (e164: string) => TOLL_FREE.test(e164);

export class TelnyxNumbers {
  constructor(private config: Config) {}

  configured() {
    return Boolean(this.config.TELNYX_API_KEY && this.config.TELNYX_CONNECTION_ID);
  }

  private async request(path: string, body?: Record<string, unknown>) {
    if (!this.configured()) throw new NumberError('Number provisioning is not configured.', 503);
    const res = await fetch(`https://api.telnyx.com/v2${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${this.config.TELNYX_API_KEY}`,
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      // Telnyx says why it refused (balance, account verification, number gone). Keep it for ops; customers get a plain message.
      const detail = (await res.text().catch(() => '')).slice(0, 1000);
      console.warn('telnyx_request_failed', res.status, path.split('?')[0], detail);
      const error = new NumberError('The number provider could not complete this request.', 502);
      Object.assign(error, { providerStatus: res.status });
      throw error;
    }
    return res.json();
  }

  async search(pattern = '') {
    // People type an area code, sometimes with the leading 1. Telnyx filters on the area code separately.
    const digits = pattern.replace(/^1(?=\d{3})/, '');
    const areaCode = digits.slice(0, 3);
    const rest = digits.slice(3);
    const query = new URLSearchParams({
      'filter[country_code]': 'US',
      'filter[features]': 'voice',
      'filter[limit]': '20',
      ...(areaCode.length === 3
        ? { 'filter[national_destination_code]': areaCode }
        : areaCode
          ? { 'filter[phone_number][starts_with]': areaCode }
          : {}),
      ...(rest ? { 'filter[phone_number][starts_with]': rest } : {}),
    });
    const result = (await this.request(`/available_phone_numbers?${query}`)) as {
      data?: Array<{
        phone_number?: string;
        region_information?: Array<{ region_type?: string; region_name?: string }>;
      }>;
    };
    // Whitelist fields: supplier costs never reach the dashboard.
    return (result.data ?? [])
      .filter((n) => /^\+1\d{10}$/.test(n.phone_number ?? '') && !isTollFree(n.phone_number!))
      .map((n) => {
        const region = (type: string) =>
          n.region_information?.find((r) => r.region_type === type)?.region_name;
        return {
          e164: n.phone_number!,
          city: [region('location') ?? region('rate_center'), region('state')]
            .filter(Boolean)
            .join(', ') || 'United States',
        };
      });
  }

  async order(e164: string): Promise<{ orderId: string; status: NumberOrderStatus }> {
    const result = (await this.request('/number_orders', {
      phone_numbers: [{ phone_number: e164 }],
      connection_id: this.config.TELNYX_CONNECTION_ID,
    })) as { data?: { id?: string; status?: NumberOrderStatus } };
    if (result.data?.status === 'failure')
      console.warn('telnyx_order_failed', e164, JSON.stringify(result.data).slice(0, 1000));
    if (!result.data?.id) throw new NumberError('Purchase is awaiting confirmation.', 202);
    return { orderId: result.data.id, status: result.data.status ?? 'pending' };
  }

  async orderStatus(orderId: string): Promise<NumberOrderStatus> {
    const result = (await this.request(`/number_orders/${encodeURIComponent(orderId)}`)) as {
      data?: { status?: NumberOrderStatus };
    };
    return result.data?.status ?? 'pending';
  }
}
