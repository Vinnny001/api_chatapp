import crypto from 'node:crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { HttpError, handle } from '../middleware/errors.js';
import { clientIp } from '../devices.js';
import { LEGAL } from '../money/legal.js';
import { biometricChallenge, disableBiometric, enableBiometric, changePin, myTransactions, onMpesaResult, optIn, recipient, send, setDestination, settings, topUp, walletView, withdraw, withdrawalFee } from '../money/service.js';
import { mpesaSecret } from '../money/mpesa.js';
import { checkPin, requireWallet } from '../money/service.js';
import { emailStatement, sendPdf, walletStatement } from '../money/statements.js';

// The wallet (signed in): GET /api/wallet, opt-in, PIN, top-up, send, withdraw, history.
// Money actions take an Idempotency-Key header (MNY-10): a retry never pays twice.

const router = Router();
const keyOf = (req) => req.get('Idempotency-Key') || req.body?.idempotencyKey || undefined;
// (A few money actions a minute is plenty; PIN guessing is limited separately.)
const moneyLimit = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => req.userId, message: { message: 'Too many payment requests. Wait a minute.' } });

router.get('/', handle(async (req, res) => res.json({ wallet: await walletView(req.userId) })));

router.get(
  '/fee',
  handle(async (req, res) => {
    const amount = Math.floor(Number(req.query.amount) || 0);
    res.json({ amount, fee: withdrawalFee(amount, await settings()) });
  })
);

router.post(
  '/opt-in',
  moneyLimit,
  handle(async (req, res) => {
    const wallet = await optIn(req.userId, req.body || {}, { ip: clientIp(req), device: req.get('User-Agent') });
    res.status(201).json({ wallet });
  })
);

router.post('/pin', moneyLimit, handle(async (req, res) => (await changePin(req.userId, req.body || {}), res.json({ ok: true }))));
router.patch('/destination', moneyLimit, handle(async (req, res) => res.json({ wallet: await setDestination(req.userId, req.body || {}) })));
router.get('/recipient/:id', handle(async (req, res) => res.json({ recipient: await recipient(req.userId, req.params.id) })));
router.post('/topup', moneyLimit, handle(async (req, res) => res.status(201).json(await topUp(req.userId, { ...req.body, key: keyOf(req) }))));
router.post('/send', moneyLimit, handle(async (req, res) => res.status(201).json(await send(req.userId, { ...req.body, key: keyOf(req) }))));
router.post('/withdraw', moneyLimit, handle(async (req, res) => res.status(201).json(await withdraw(req.userId, { ...req.body, key: keyOf(req) }))));
// Fingerprint (BIO-*): turn on for this phone (PIN), off, and a one-time challenge to sign.
router.put('/biometric', moneyLimit, handle(async (req, res) => res.json(req.body?.enable === false ? await disableBiometric(req.userId, req.body) : await enableBiometric(req.userId, req.body || {}))));
router.post('/biometric/challenge', moneyLimit, handle(async (req, res) => res.json(await biometricChallenge(req.userId))));
// Statements (PDF, made on the server from the ledger). Emailing one needs the PIN or fingerprint.
router.get('/statement', moneyLimit, handle(async (req, res) => sendPdf(res, await walletStatement(req.userId, req.query))));
router.post(
  '/statement/email',
  moneyLimit,
  handle(async (req, res) => {
    await checkPin(await requireWallet(req.userId, { withPin: true }), req.body?.pin);
    const sentTo = await emailStatement(await walletStatement(req.userId, req.body || {}), req.body?.email);
    res.json({ ok: true, sentTo });
  })
);
router.get('/transactions', handle(async (req, res) => res.json(await myTransactions(req.userId, { before: req.query.before }))));

export default router;

/** GET /api/legal/:type (public): the current Terms, Wallet agreement or Privacy notice (LEG-03). */
export const legalRouter = Router().get('/:type', (req, res, next) => {
  const doc = LEGAL[req.params.type];
  if (!doc) return next(new HttpError(404, 'No such document'));
  res.json({ document: doc });
});

/** POST /api/internal/mpesa: results from the ChatApp M-Pesa server (shared secret). */
export const mpesaInternalRouter = Router().post(
  '/mpesa',
  handle(async (req, res) => {
    const given = Buffer.from(String(req.get('X-Internal-Secret') || ''));
    const expected = Buffer.from(mpesaSecret());
    if (!expected.length || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) throw new HttpError(401, 'Unauthorized');
    await onMpesaResult(req.body || {});
    res.json({ ok: true });
  })
);
