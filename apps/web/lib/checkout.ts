import { api } from './api';

/** What the return URL from a credit checkout carries. */
export type CheckoutReturn = { orderId: string; paymentId: string | null; status: string | null };

export type ReconciledOrder = { status: string; credits: number; credited: number | null };

/** Reads the checkout fields from the return URL, or null when this page load is not a return. */
export function readCheckoutReturn(params: URLSearchParams): CheckoutReturn | null {
  const orderId = params.get('credit_order');
  if (!orderId) return null;
  return { orderId, paymentId: params.get('payment_id'), status: params.get('status') };
}

/**
 * Confirms a returned checkout with the server, since the payment webhook can be late, and says
 * how it ended. `creditsAdded` is what the person was given when it is paid.
 */
export async function reconcileCheckout<T extends ReconciledOrder>({ orderId, paymentId, status }: CheckoutReturn) {
  const { order } = await api<{ order: T }>(`/api/v1/billing/orders/${orderId}/reconcile`, {
    method: 'POST',
    body: JSON.stringify(paymentId ? { paymentId } : {}),
  });
  const outcome: 'paid' | 'failed' | 'pending' =
    order.status === 'paid' ? 'paid' : order.status === 'failed' || status === 'failed' ? 'failed' : 'pending';
  return { order, outcome, creditsAdded: order.credited ?? order.credits };
}
