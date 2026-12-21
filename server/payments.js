import crypto from 'node:crypto';

export const PAYMENT_METHODS = [
  {
    id: 'gpay',
    label: 'Google Pay (UPI)',
    kind: 'upi',
    hint: 'UPI intent payment through Google Pay',
  },
  {
    id: 'paytm',
    label: 'Paytm (UPI / Wallet)',
    kind: 'wallet',
    hint: 'Paytm UPI or Paytm Wallet',
  },
  {
    id: 'rupay',
    label: 'RuPay Credit / Debit Card',
    kind: 'card',
    hint: 'RuPay credit and debit cards',
  },
  {
    id: 'card',
    label: 'Credit / Debit Card',
    kind: 'card',
    hint: 'Visa, Mastercard and RuPay cards',
  },
];

export const REQUIRED_PAYMENT_ENV = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'];

function credentials() {
  return {
    keyId: String(process.env.RAZORPAY_KEY_ID || '').trim(),
    keySecret: String(process.env.RAZORPAY_KEY_SECRET || '').trim(),
  };
}

export function getPaymentConfig() {
  const { keyId, keySecret } = credentials();
  return {
    provider: 'razorpay',
    currency: 'INR',
    configured: Boolean(keyId && keySecret),
    keyId: keyId || null,
    methods: PAYMENT_METHODS,
    requiredEnv: REQUIRED_PAYMENT_ENV,
  };
}

export function methodById(id) {
  return PAYMENT_METHODS.find((m) => m.id === id) || null;
}

export function signPayment({ orderId, paymentId, secret }) {
  return crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
}

export function verifyPaymentSignature({ orderId, paymentId, signature, secret }) {
  if (!orderId || !paymentId || !signature || !secret) return false;
  const expected = signPayment({ orderId, paymentId, secret });
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function razorpayRequest(pathname, { method = 'GET', body } = {}) {
  const { keyId, keySecret } = credentials();
  if (!keyId || !keySecret) {
    const err = new Error('Online payments are not configured yet.');
    err.status = 503;
    err.code = 'payment_not_configured';
    throw err;
  }
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  let res;
  try {
    res = await fetch(`https://api.razorpay.com${pathname}`, {
      method,
      headers: {
        Authorization: `Basic ${auth}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    const err = new Error('Could not reach Razorpay. Check the connection and try again.');
    err.status = 502;
    err.code = 'razorpay_unreachable';
    throw err;
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non-json */
  }
  if (!res.ok) {
    const err = new Error(data?.error?.description || `Razorpay request failed (${res.status})`);
    err.status = 502;
    err.code = 'razorpay_error';
    throw err;
  }
  return data;
}

export async function createRazorpayOrder({ amountPaise, receipt, notes }) {
  return razorpayRequest('/v1/orders', {
    method: 'POST',
    body: { amount: amountPaise, currency: 'INR', receipt, notes },
  });
}

export async function fetchRazorpayPayment(paymentId) {
  return razorpayRequest(`/v1/payments/${encodeURIComponent(paymentId)}`);
}
