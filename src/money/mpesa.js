// The ChatApp M-Pesa server (mpesa/): the only part of ChatApp that talks to Safaricom.

const url = () => (process.env.MPESA_SERVICE_URL || 'http://localhost:5160').replace(/\/+$/, '');
const secret = () => (process.env.MPESA_INTERNAL_SECRET || '').trim();

export class MpesaServiceError extends Error {
  constructor(message, { status = 502, code } = {}) {
    super(message);
    this.status = status;
    this.code = code; // 'refused' (nothing was paid) | 'uncertain' | undefined
  }
}

export const mpesaConfigured = () => !!secret();

async function call(method, path, body) {
  if (!secret()) throw new MpesaServiceError('Payments are not set up on this server yet', { status: 503 });
  let res;
  try {
    res = await fetch(url() + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': secret() },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(45_000),
    });
  } catch (e) {
    // Never reached it, or no answer: whether it acted is unknown (calls are idempotent by ref).
    throw new MpesaServiceError(`M-Pesa service unreachable: ${e.message}`, { status: 503, code: 'unreachable' });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new MpesaServiceError(data.message || `M-Pesa service answered ${res.status}`, { status: res.status >= 500 ? 502 : 400, code: data.code || (res.status < 500 ? 'refused' : undefined) });
  return data;
}

/** STK push for a top-up. ref = the money transaction id. */
export const requestStk = ({ ref, phone, amount }) => call('POST', '/internal/stk', { ref, phone, amount, accountReference: 'ChatApp', description: 'Wallet top-up' });
/** B2C payout. The same ref never pays twice. */
export const requestPayout = ({ ref, phone, amount, remarks }) => call('POST', '/internal/b2c', { ref, phone, amount, remarks, occasion: 'ChatApp' });
export const requestBalance = (ref) => call('POST', '/internal/balance', { ref });
export const requestStatus = (forRef) => call('POST', '/internal/status', { forRef });
export const serviceHealth = (check = false) => call('GET', `/internal/health${check ? '?check=1' : ''}`);
export const mpesaSecret = secret;
