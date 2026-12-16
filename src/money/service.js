import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { Conversation, User, blockStatus, config, createMessage, pushNewMessage } from '#shared';
import { broadcastConversation, broadcastMessage, emitToUser } from '../realtime.js';
import { HttpError } from '../middleware/errors.js';
import { normalizePhone } from '../phone.js';
import { ACCOUNTS, InsufficientFunds, balanceOf, inTransaction, post } from './ledger.js';
import { CONSENT_TYPES, versionOf } from './legal.js';
import { MoneySettings, MoneyTxn, MpesaBalance, Wallet } from './models.js';
import { MpesaServiceError, requestPayout, requestStk } from './mpesa.js';

// The server owns the money: every amount, limit, fee, PIN and permission is decided here.
// Sending to another ChatApp user is free; ChatApp's commission is taken only when money leaves
// ChatApp (a withdrawal to M-Pesa).

const HOUR = 3600_000;
const PIN_ATTEMPTS = 5;
const PIN_LOCK_MS = 30 * 60_000;
const DESTINATION_HOLD_MS = 24 * HOUR; // WAL-10
const TOPUP_MIN = 10;
const WITHDRAW_MIN = 10; // M-Pesa's smallest B2C payout
export const WALLET_UPDATE = 'wallet:update';
export const PAYOUT_KINDS = ['withdrawal', 'commission_withdrawal', 'group_withdrawal'];

// ---------------------------------------------------------------- settings and fees

let cached = null;
export async function settings() {
  if (cached && cached.at > Date.now() - 30_000) return cached.value;
  const s = (await MoneySettings.findById('main').lean()) || (await MoneySettings.create({ _id: 'main' })).toObject();
  cached = { at: Date.now(), value: s };
  return s;
}
export const forgetSettings = () => (cached = null);

/**
 * What M-Pesa charges ChatApp for a B2C payout of `amount` (Daraja bulk payment tariff: free up
 * to KES 100, then 5 / 9 / 11 / 13). Editable on the admin page when Safaricom changes it.
 */
export const DEFAULT_PAYOUT_COSTS = [
  { upTo: 100, fee: 0 },
  { upTo: 1500, fee: 5 },
  { upTo: 5000, fee: 9 },
  { upTo: 20000, fee: 11 },
  { upTo: 250000, fee: 13 },
];
const OLD_DEFAULT_PAYOUT_COSTS = '1500:5,5000:9,20000:11,250000:13';
const bandsKey = (t) => (t || []).map((b) => `${b.upTo}:${b.fee}`).join(',');
const sortBands = (t) => t.slice().sort((a, b) => a.upTo - b.upTo);
export function mpesaCostOf(amount, bands, fallback = []) {
  const list = sortBands(bands?.length ? bands : fallback);
  if (!list.length) return 0;
  return (list.find((b) => amount <= b.upTo) || list[list.length - 1]).fee;
}
export const payoutCostTable = (s) => sortBands(s.payoutCosts?.length ? s.payoutCosts : DEFAULT_PAYOUT_COSTS);

/**
 * The default rule, 'cover': the fee is M-Pesa's charge for the payout plus ChatApp's commission
 * for that range, so every withdrawal pays for itself whatever M-Pesa charges. These commissions
 * give the same fees users already know (KES 1,000 → 5 to M-Pesa + 5 commission = 10).
 */
export const DEFAULT_COMMISSIONS = [
  { upTo: 500, fee: 2 },
  { upTo: 1000, fee: 5 },
  { upTo: 1500, fee: 7 },
  { upTo: 2500, fee: 6 },
  { upTo: 5000, fee: 11 },
  { upTo: 10000, fee: 14 },
  { upTo: 20000, fee: 19 },
  { upTo: 35000, fee: 22 },
  { upTo: 50000, fee: 27 },
  { upTo: 250000, fee: 32 },
];
export const commissionTable = (s) => sortBands(s.commissionFees?.length ? s.commissionFees : DEFAULT_COMMISSIONS);

/**
 * 'cover' as a plain fee table: every range edge of either table, each range's fee = M-Pesa's
 * charge + the commission (0 below feeFreeBelow). Both only grow with the amount, so the sum does.
 */
export function coverTable(s, { merge = true } = {}) {
  const costs = payoutCostTable(s);
  const comm = commissionTable(s);
  const free = s.feeFreeBelow ?? 101;
  const edges = [...new Set([...costs.map((b) => b.upTo), ...comm.map((b) => b.upTo), ...(free > 1 ? [free - 1] : [])])].sort((a, b) => a - b);
  const rows = edges.map((upTo) => {
    const mpesa = mpesaCostOf(upTo, costs);
    const commission = mpesaCostOf(upTo, comm);
    return upTo < free ? { upTo, fee: 0, mpesa: 0, commission: 0 } : { upTo, fee: mpesa + commission, mpesa, commission };
  });
  if (!merge) return rows; // (the admin's breakdown)
  // What users see: neighbouring ranges with the same fee become one, without the breakdown.
  return rows.filter((r, i) => i === rows.length - 1 || rows[i + 1].fee !== r.fee).map(({ upTo, fee }) => ({ upTo, fee }));
}

/**
 * The fixed table rule: ChatApp's own fee per amount range, like M-Pesa's (upTo inclusive;
 * above the last range its fee applies). Editable on the admin page.
 */
export const DEFAULT_WITHDRAW_FEES = [
  { upTo: 99, fee: 0 },
  { upTo: 500, fee: 7 },
  { upTo: 1000, fee: 10 },
  { upTo: 1500, fee: 12 },
  { upTo: 2500, fee: 15 },
  { upTo: 5000, fee: 20 },
  { upTo: 10000, fee: 25 },
  { upTo: 20000, fee: 30 },
  { upTo: 35000, fee: 35 },
  { upTo: 50000, fee: 40 },
  { upTo: 250000, fee: 45 },
];
export const fixedFeeTable = (s) => sortBands(s.withdrawFees?.length ? s.withdrawFees : DEFAULT_WITHDRAW_FEES);

/**
 * ChatApp's fee on a withdrawal of `amount`. The admin chooses the rule: 'cover' (M-Pesa's
 * charge + commission per range, the default), 'table' (a fixed fee per range) or 'percent'
 * (free below feeFreeBelow, else feeRate, at least feeMin).
 */
export const feeMode = (s) => (s.feeMode === 'percent' || s.feeMode === 'table' ? s.feeMode : 'cover');
/** The fee per range users see (for 'cover' and 'table'). */
export const feeTable = (s) => (feeMode(s) === 'cover' ? coverTable(s) : fixedFeeTable(s));

/** How far back statements may go, in months (set on the admin page). */
export const statementMonths = (s) => ({ statementMonths: s.statementMonths || 6, groupStatementMonths: s.groupStatementMonths || 3 });
/** The most a group can hold while its officiating admin, treasurer and signatories aren't all ID-verified. */
export const groupUnverifiedCap = (s) => (Number.isFinite(s.groupUnverifiedCap) ? s.groupUnverifiedCap : 10_000);

/** Settings saved before 'cover' existed and never changed by an admin move to it, with the real B2C tariff. */
export async function upgradeMoneySettings() {
  const s = await MoneySettings.findById('main').lean();
  if (!s) return;
  const $set = {};
  if (s.feeMode === 'table' && !s.withdrawFees?.length) {
    $set.feeMode = 'cover';
    if (s.feeFreeBelow === 100) $set.feeFreeBelow = 101; // free up to KES 100, like M-Pesa's own free range
  }
  if (bandsKey(s.payoutCosts) === OLD_DEFAULT_PAYOUT_COSTS) $set.payoutCosts = DEFAULT_PAYOUT_COSTS;
  if (Object.keys($set).length) {
    await MoneySettings.updateOne({ _id: 'main' }, { $set });
    forgetSettings();
  }
}
export function withdrawalFee(amount, s) {
  if (!amount || amount <= 0) return 0;
  if (feeMode(s) === 'percent') return amount < s.feeFreeBelow ? 0 : Math.max(s.feeMin, Math.ceil(amount * s.feeRate));
  const t = feeTable(s);
  return (t.find((b) => amount <= b.upTo) || t[t.length - 1]).fee;
}

/** The most that can be withdrawn from `balance` with its fee on top. */
export function maxWithdrawal(balance, s) {
  const cap = Math.min(balance, s.withdrawMax);
  // amount + fee only grows with the amount (fees never fall), so the largest that fits is found by halving.
  let best = 0;
  let lo = WITHDRAW_MIN;
  let hi = cap;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (mid + withdrawalFee(mid, s) <= balance) {
      best = Math.max(best, mid);
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

// ---------------------------------------------------------------- helpers

export const kenyan = (phone) => {
  const p = normalizePhone(phone);
  return p && /^\+254[17]\d{8}$/.test(p) ? p : null;
};
export const startOfDayNairobi = () => {
  const eat = new Date(Date.now() + 3 * HOUR);
  eat.setUTCHours(0, 0, 0, 0);
  return new Date(eat.getTime() - 3 * HOUR);
};
export const idHash = (type, number) => crypto.createHmac('sha256', config.jwtSecret).update(`${type}:${number}`).digest('hex');
export const tell = (userId, extra = {}) => balanceOf(ACCOUNTS.user(userId)).then((balance) => emitToUser(userId, WALLET_UPDATE, { balance, ...extra }));
export const money = (n) => `KES ${Number(n).toLocaleString('en-KE')}`;

/** 6 digits, not all the same, not a straight run (123456, 654321). */
export function pinProblem(pin) {
  if (!/^\d{6}$/.test(String(pin || ''))) return 'The PIN must be 6 digits';
  const d = [...pin].map(Number);
  if (d.every((x) => x === d[0])) return 'Don’t use the same digit six times';
  const step = d[1] - d[0];
  if (Math.abs(step) === 1 && d.every((x, i) => i === 0 || x - d[i - 1] === step)) return 'Don’t use a run of digits like 123456';
  return null;
}

export async function walletOf(userId, { withPin = false } = {}) {
  const q = Wallet.findOne({ user: userId, status: 'active' });
  return withPin ? q.select('+pinHash') : q;
}

export async function requireWallet(userId, opts) {
  const w = await walletOf(userId, opts);
  if (!w) throw new HttpError(403, 'Turn on payments first', undefined, 'not_opted_in');
  return w;
}

/**
 * Checks the transaction PIN; 5 wrong tries lock money actions for 30 minutes.
 * `pin` may instead be a fingerprint confirmation { keyId, challenge, signature } (BIO-05),
 * except where the PIN is always required (`pinOnly`: changing the PIN or the withdrawal
 * number, turning fingerprint on: BIO-06).
 */
export async function checkPin(wallet, pin, { pinOnly = false } = {}) {
  if (wallet.pinLockedUntil && wallet.pinLockedUntil > new Date()) {
    const mins = Math.ceil((wallet.pinLockedUntil - Date.now()) / 60_000);
    throw new HttpError(423, `Too many wrong PINs. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`);
  }
  if (pin && typeof pin === 'object') {
    if (pinOnly) throw new HttpError(403, 'Enter your PIN for this', undefined, 'pin_required');
    return checkFingerprint(wallet, pin);
  }
  if (await bcrypt.compare(String(pin || ''), wallet.pinHash)) {
    if (wallet.pinFails) await Wallet.updateOne({ _id: wallet._id }, { $set: { pinFails: 0 }, $unset: { pinLockedUntil: 1 } });
    return;
  }
  const fails = (wallet.pinFails || 0) + 1;
  const lock = fails >= PIN_ATTEMPTS;
  await Wallet.updateOne({ _id: wallet._id }, lock ? { $set: { pinFails: 0, pinLockedUntil: new Date(Date.now() + PIN_LOCK_MS) } } : { $set: { pinFails: fails } });
  throw new HttpError(403, lock ? 'Too many wrong PINs. Money actions are locked for 30 minutes.' : `Wrong PIN. ${PIN_ATTEMPTS - fails} attempt${PIN_ATTEMPTS - fails === 1 ? '' : 's'} left.`, undefined, 'wrong_pin');
}

// ---------------------------------------------------------------- fingerprint (BIO-*)

const BIO_CHALLENGE_MS = 2 * 60_000;

/** A fingerprint confirmation: the phone's key signed this person's current one-time challenge. */
async function checkFingerprint(wallet, proof) {
  const key = (wallet.biometricKeys || []).find((k) => k.keyId === String(proof.keyId || ''));
  if (!key) throw new HttpError(403, 'Fingerprint isn’t set up for this phone any more. Use your PIN.', undefined, 'biometric_unknown');
  // Used once: taken off the wallet as it's checked, so a signature can't be replayed.
  const w = await Wallet.findOneAndUpdate(
    { _id: wallet._id, 'bioChallenge.value': String(proof.challenge || ''), 'bioChallenge.expiresAt': { $gt: new Date() } },
    { $unset: { bioChallenge: 1 } },
    { projection: { _id: 1 } }
  );
  if (!w) throw new HttpError(403, 'That fingerprint confirmation expired. Try again.', undefined, 'biometric_expired');
  let ok = false;
  try {
    const publicKey = crypto.createPublicKey({ key: Buffer.from(key.publicKey, 'base64'), format: 'der', type: 'spki' });
    ok = crypto.verify('sha256', Buffer.from(String(proof.challenge)), { key: publicKey, dsaEncoding: 'der' }, Buffer.from(String(proof.signature || ''), 'base64'));
  } catch {
    ok = false;
  }
  if (!ok) throw new HttpError(403, 'Fingerprint confirmation failed. Use your PIN.', undefined, 'biometric_failed');
}

/** A fresh one-time challenge for the fingerprint to sign. */
export async function biometricChallenge(userId) {
  const w = await requireWallet(userId);
  if (!w.biometricKeys?.length) throw new HttpError(409, 'Fingerprint isn’t on', undefined, 'biometric_off');
  const value = crypto.randomBytes(24).toString('base64url');
  await Wallet.updateOne({ _id: w._id }, { $set: { bioChallenge: { value, expiresAt: new Date(Date.now() + BIO_CHALLENGE_MS) } } });
  return { challenge: value };
}

/** Turns fingerprint on for this phone (the PIN is always needed: BIO-06). */
export async function enableBiometric(userId, { pin, publicKey, label }) {
  const w = await requireWallet(userId, { withPin: true });
  await checkPin(w, pin, { pinOnly: true });
  let der;
  try {
    der = Buffer.from(String(publicKey || ''), 'base64');
    const k = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (k.asymmetricKeyType !== 'ec') throw new Error('not EC');
  } catch {
    throw new HttpError(400, 'This phone’s fingerprint key isn’t valid');
  }
  const keyId = crypto.randomBytes(9).toString('base64url');
  const keys = (w.biometricKeys || []).slice(-4); // up to 5 phones
  keys.push({ keyId, publicKey: der.toString('base64'), label: String(label || 'Phone').slice(0, 60), createdAt: new Date() });
  await Wallet.updateOne({ _id: w._id }, { $set: { biometricKeys: keys } });
  return { keyId };
}

/** Turns fingerprint off for a phone (its key is forgotten). */
export async function disableBiometric(userId, { keyId }) {
  const w = await requireWallet(userId);
  await Wallet.updateOne({ _id: w._id }, { $pull: { biometricKeys: { keyId: String(keyId || '') } } });
  return { ok: true };
}

/** Runs once per idempotency key per person: a retry returns the first result (MNY-10). */
async function once(userId, key, kind) {
  if (!key) return null;
  return MoneyTxn.findOne({ user: userId, idempotencyKey: String(key).slice(0, 80), kind });
}

// ---------------------------------------------------------------- views

export function txnView(t, viewerId, names = new Map()) {
  const fromGroup = t.kind === 'group_send' || t.kind === 'group_refund';
  const mine = String(t.user) === String(viewerId) && !fromGroup;
  const incoming = (t.kind === 'send' && !mine) || fromGroup;
  return {
    id: String(t._id),
    kind: t.kind,
    direction: t.kind === 'topup' || incoming ? 'in' : 'out',
    groupId: t.group ? String(t.group) : null,
    status: t.status,
    amount: t.amount,
    fee: t.fee || 0,
    total: t.amount + (mine ? t.fee || 0 : 0),
    phone: t.phone || null,
    note: t.note || '',
    counterparty: t.kind === 'send' ? { id: String(incoming ? t.user : t.toUser), name: names.get(String(incoming ? t.user : t.toUser)) || null } : null,
    conversationId: t.conversation ? String(t.conversation) : null,
    ref: t.ref || null,
    receipt: t.receipt || null,
    resultDesc: t.status === 'failed' ? t.resultDesc || null : null,
    createdAt: t.createdAt,
    completedAt: t.completedAt || null,
  };
}

/** What the app needs: is payments on, the balance, the withdrawal number, fees and limits. */
export async function walletView(userId) {
  const [w, s] = await Promise.all([walletOf(userId), settings()]);
  const table = feeTable(s);
  // freeBelow: the first amount that pays a fee (e.g. 100 when 1–99 is free).
  const firstPaid = table.findIndex((b) => b.fee > 0);
  const fees =
    feeMode(s) === 'percent'
      ? { mode: 'percent', rate: s.feeRate, min: s.feeMin, freeBelow: s.feeFreeBelow }
      : { mode: 'table', table, includesMpesa: feeMode(s) === 'cover', freeBelow: firstPaid < 0 ? 1e9 : firstPaid === 0 ? 1 : table[firstPaid - 1].upTo + 1 };
  const limits = {
    topupMin: TOPUP_MIN,
    topupMax: s.topupMax,
    sendMax: s.sendMax,
    sendDailyMax: s.sendDailyMax,
    withdrawMin: WITHDRAW_MIN,
    withdrawMax: s.withdrawMax,
    withdrawDailyMax: s.withdrawDailyMax,
    ...statementMonths(s),
  };
  if (!w) {
    const user = await User.findById(userId, 'phone').lean();
    return { optedIn: false, phone: user?.phone || null, phoneEligible: !!kenyan(user?.phone), fees, limits };
  }
  const balance = await balanceOf(ACCOUNTS.user(userId));
  const d = w.destination || {};
  return {
    optedIn: true,
    fullName: w.fullName,
    phone: w.phone,
    balance,
    maxWithdrawal: maxWithdrawal(balance, s),
    destination: d.phone
      ? { phone: d.phone, confirmed: true, holdUntil: d.holdUntil && d.holdUntil > new Date() ? d.holdUntil : null }
      : null,
    pinLockedUntil: w.pinLockedUntil && w.pinLockedUntil > new Date() ? w.pinLockedUntil : null,
    consents: w.consents.map((c) => ({ type: c.type, version: c.version, acceptedAt: c.acceptedAt })),
    // Phones with fingerprint on (each phone remembers its own keyId).
    biometricKeys: (w.biometricKeys || []).map((k) => ({ keyId: k.keyId, label: k.label, createdAt: k.createdAt })),
    fees,
    limits,
  };
}

// ---------------------------------------------------------------- opt-in

/** Turns payments on (WAL-01..09): consents, identity, PIN and the withdrawal number. */
export async function optIn(userId, b, { ip, device }) {
  if (await walletOf(userId)) throw new HttpError(409, 'Payments are already on');
  const user = await User.findById(userId, 'phone').lean();
  const phone = kenyan(user?.phone);
  if (!phone) throw new HttpError(400, 'Payments need a Kenyan (Safaricom) phone number on your account');

  const fullName = String(b.fullName || '').trim().replace(/\s+/g, ' ');
  if (fullName.length < 2 || fullName.length > 80 || !/^[\p{L}][\p{L} .'-]*$/u.test(fullName)) throw new HttpError(400, 'Enter your full name as on your ID');
  if (fullName.split(' ').length < 2) throw new HttpError(400, 'Enter at least two names, as on your ID');
  // (No ID number for a personal wallet. Group roles need full ID verification: groups/verification.js.)
  const dob = new Date(b.dateOfBirth);
  if (Number.isNaN(+dob)) throw new HttpError(400, 'Enter your date of birth');
  const eighteen = new Date(dob);
  eighteen.setFullYear(eighteen.getFullYear() + 18);
  if (eighteen > new Date()) throw new HttpError(400, 'You must be 18 or over to use payments');
  if (dob.getFullYear() < 1900) throw new HttpError(400, 'Check your date of birth');

  const accepted = b.consents || {};
  const missing = CONSENT_TYPES.filter((t) => accepted[t] !== true);
  if (missing.length) throw new HttpError(400, 'Tick every box to continue');
  for (const t of ['tos', 'agreement', 'privacy']) {
    if (b.versions?.[t] && b.versions[t] !== versionOf(t)) throw new HttpError(409, 'A document was updated. Read the new version and accept again.');
  }
  const problem = pinProblem(b.pin);
  if (problem) throw new HttpError(400, problem);
  if (b.pin !== b.pinConfirm) throw new HttpError(400, 'The two PINs don’t match');

  const at = new Date();
  try {
    await Wallet.create({
      user: userId,
      fullName,
      dateOfBirth: dob,
      phone,
      consents: CONSENT_TYPES.map((type) => ({ type, version: versionOf(type), acceptedAt: at, ip, device: String(device || '').slice(0, 200) })),
      pinHash: await bcrypt.hash(b.pin, 10),
      ...(b.destination === 'own' && { destination: { phone, setAt: at } }),
    });
  } catch (e) {
    if (e.code === 11000) throw new HttpError(409, 'Payments are already on');
    throw e;
  }
  return walletView(userId);
}

export async function changePin(userId, { currentPin, pin, pinConfirm }) {
  const w = await requireWallet(userId, { withPin: true });
  await checkPin(w, currentPin, { pinOnly: true });
  const problem = pinProblem(pin);
  if (problem) throw new HttpError(400, problem);
  if (pin !== pinConfirm) throw new HttpError(400, 'The two PINs don’t match');
  await Wallet.updateOne({ _id: w._id }, { $set: { pinHash: await bcrypt.hash(pin, 10) } });
}

/** Sets or changes the withdrawal number (own number only). A change waits 24 hours (WAL-10). */
export async function setDestination(userId, { phone, pin }) {
  const w = await requireWallet(userId, { withPin: true });
  await checkPin(w, pin, { pinOnly: true }); // (always the PIN: BIO-06)
  const p = kenyan(phone);
  if (!p) throw new HttpError(400, 'Enter a Safaricom number');
  if (w.destination?.phone === p) return walletView(userId);
  const first = !w.destination?.phone && p === w.phone; // choosing your own number the first time
  await Wallet.updateOne({ _id: w._id }, { $set: { destination: { phone: p, setAt: new Date(), ...(!first && { holdUntil: new Date(Date.now() + DESTINATION_HOLD_MS) }) } } });
  return walletView(userId);
}

// ---------------------------------------------------------------- top-up

/** Top-up by M-Pesa: an STK push to the phone; the wallet is credited when M-Pesa confirms. */
export async function topUp(userId, { amount, phone, key }) {
  const w = await requireWallet(userId);
  const s = await settings();
  const amt = Number(amount);
  if (!Number.isInteger(amt) || amt < TOPUP_MIN || amt > s.topupMax) throw new HttpError(400, `Top up between ${money(TOPUP_MIN)} and ${money(s.topupMax)}`);
  const p = kenyan(phone || w.phone);
  if (!p) throw new HttpError(400, 'Enter a Safaricom number');
  const again = await once(userId, key, 'topup');
  if (again) return { txn: txnView(again, userId) };
  // One prompt at a time per person (a second one would confuse the phone).
  if (await MoneyTxn.exists({ user: userId, kind: 'topup', status: 'pending', createdAt: { $gte: new Date(Date.now() - 2 * 60_000) } })) {
    throw new HttpError(429, 'Finish the M-Pesa prompt on your phone first (or wait 2 minutes)');
  }
  const t = await MoneyTxn.create({ kind: 'topup', status: 'pending', user: userId, amount: amt, phone: p, idempotencyKey: key ? String(key).slice(0, 80) : undefined });
  try {
    const r = await requestStk({ ref: String(t._id), phone: p, amount: amt });
    return { txn: txnView(t, userId), message: r.customerMessage || 'Check your phone and enter your M-Pesa PIN' };
  } catch (e) {
    await MoneyTxn.updateOne({ _id: t._id, status: 'pending' }, { $set: { status: 'failed', resultDesc: e.message } });
    throw new HttpError(e.status === 400 ? 400 : 502, e.status === 400 ? e.message : `M-Pesa didn’t accept the request: ${e.message}`);
  }
}

// ---------------------------------------------------------------- recipients and sends

/** Who you're about to pay (WAL-04, WAL-11: the name is confirmed before paying). */
export async function recipient(userId, otherId) {
  if (!mongoose.isValidObjectId(otherId)) throw new HttpError(400, 'Invalid user');
  if (String(otherId) === String(userId)) throw new HttpError(400, 'You can’t send money to yourself');
  const [other, w] = await Promise.all([User.findById(otherId, 'phone username').lean(), walletOf(otherId)]);
  if (!other) throw new HttpError(404, 'User not found');
  if (!w) return { optedIn: false };
  return { optedIn: true, name: w.fullName, phone: `${w.phone.slice(0, 6)}•••${w.phone.slice(-3)}` };
}

async function directChat(a, b) {
  const directKey = [String(a), String(b)].sort().join(':');
  let conv = await Conversation.findOne({ directKey });
  if (!conv) {
    try {
      conv = await Conversation.create({ type: 'direct', directKey, createdBy: a, participants: [{ user: a }, { user: b }] });
      await broadcastConversation(conv._id, { join: [a, b] });
    } catch (e) {
      if (e.code !== 11000) throw e;
      conv = await Conversation.findOne({ directKey });
    }
  }
  return conv;
}

/** Sends money to another ChatApp user: free, instant, recorded in your chat with them. */
export async function send(userId, { to, amount, note, pin, key }) {
  const w = await requireWallet(userId, { withPin: true });
  const s = await settings();
  const amt = Number(amount);
  if (!Number.isInteger(amt) || amt < 1 || amt > s.sendMax) throw new HttpError(400, `Send between KES 1 and ${money(s.sendMax)} at a time`);
  const again = await once(userId, key, 'send');
  if (again) return { txn: txnView(again, userId) };
  const target = await recipient(userId, to);
  if (!target.optedIn) throw new HttpError(409, 'This person hasn’t turned on payments yet', undefined, 'recipient_not_opted_in');
  const conv = await directChat(userId, to);
  const blocks = await blockStatus(conv, userId);
  if (blocks.iBlocked || blocks.blockedMe) throw new HttpError(403, 'You can’t send money to this person');
  await checkPin(w, pin);
  const sentToday = await MoneyTxn.aggregate([
    { $match: { user: new mongoose.Types.ObjectId(String(userId)), kind: 'send', status: 'completed', createdAt: { $gte: startOfDayNairobi() } } },
    { $group: { _id: null, n: { $sum: '$amount' } } },
  ]);
  if ((sentToday[0]?.n || 0) + amt > s.sendDailyMax) throw new HttpError(400, `That’s over your daily limit of ${money(s.sendDailyMax)}`);

  const cleanNote = String(note || '').trim().slice(0, 140) || undefined;
  let t;
  try {
    await inTransaction(async (session) => {
      [t] = await MoneyTxn.create(
        [{ kind: 'send', status: 'completed', user: userId, toUser: to, amount: amt, note: cleanNote, conversation: conv._id, idempotencyKey: key ? String(key).slice(0, 80) : undefined, completedAt: new Date() }],
        { session }
      );
      await post(session, { txn: t._id, type: 'send', actor: userId, lines: [{ from: ACCOUNTS.user(userId), to: ACCOUNTS.user(to), amount: amt }] });
    });
  } catch (e) {
    if (e.code === 11000 && key) return { txn: txnView(await once(userId, key, 'send'), userId) };
    if (e instanceof InsufficientFunds) throw new HttpError(400, 'Not enough money in your wallet. Top up first.');
    throw e;
  }
  // The record in the chat (server-made, not end-to-end encrypted: PRV-02/03).
  const { message } = await createMessage({ conversation: conv, senderId: userId, type: 'payment', payment: { kind: 'send', amount: amt, currency: 'KES', from: userId, to, note: cleanNote, txn: String(t._id) } });
  await MoneyTxn.updateOne({ _id: t._id }, { $set: { message: message._id } });
  broadcastMessage(message, conv);
  pushNewMessage(message, conv);
  tell(userId);
  tell(to, { received: { amount: amt, from: String(userId) } });
  return { txn: txnView(t, userId), conversationId: String(conv._id), messageId: String(message._id) };
}

// ---------------------------------------------------------------- withdrawals

/** Withdraws to your confirmed M-Pesa number: amount + ChatApp's fee leave the wallet. */
export async function withdraw(userId, { amount, pin, key }) {
  const w = await requireWallet(userId, { withPin: true });
  const s = await settings();
  const amt = Number(amount);
  if (!Number.isInteger(amt) || amt < WITHDRAW_MIN || amt > s.withdrawMax) throw new HttpError(400, `Withdraw between ${money(WITHDRAW_MIN)} and ${money(s.withdrawMax)}`);
  const again = await once(userId, key, 'withdrawal');
  if (again) return { txn: txnView(again, userId) };
  const d = w.destination;
  if (!d?.phone) throw new HttpError(409, 'Add your M-Pesa number for withdrawals first', undefined, 'no_destination');
  if (d.holdUntil && d.holdUntil > new Date()) throw new HttpError(409, `Your new number can receive withdrawals from ${d.holdUntil.toLocaleString('en-KE', { timeZone: 'Africa/Nairobi' })}`, undefined, 'destination_hold');
  await checkPin(w, pin);
  const today = await MoneyTxn.aggregate([
    { $match: { user: new mongoose.Types.ObjectId(String(userId)), kind: 'withdrawal', status: { $in: ['processing', 'completed', 'review'] }, createdAt: { $gte: startOfDayNairobi() } } },
    { $group: { _id: null, n: { $sum: '$amount' } } },
  ]);
  if ((today[0]?.n || 0) + amt > s.withdrawDailyMax) throw new HttpError(400, `That’s over your daily limit of ${money(s.withdrawDailyMax)}`);
  if (await MoneyTxn.exists({ user: userId, kind: 'withdrawal', status: 'processing', createdAt: { $gte: new Date(Date.now() - 5 * 60_000) } })) {
    throw new HttpError(429, 'Your last withdrawal is still on its way. Try again in a moment.');
  }

  const fee = withdrawalFee(amt, s);
  let t;
  try {
    await inTransaction(async (session) => {
      [t] = await MoneyTxn.create(
        [{ kind: 'withdrawal', status: 'processing', user: userId, amount: amt, fee, phone: d.phone, dispatched: false, dispatchAttempts: 0, idempotencyKey: key ? String(key).slice(0, 80) : undefined }],
        { session }
      );
      // Amount + fee leave the wallet now and wait in the payout hold until M-Pesa answers.
      await post(session, { txn: t._id, type: 'withdrawal_hold', actor: userId, lines: [{ from: ACCOUNTS.user(userId), to: ACCOUNTS.hold, amount: amt + fee }] });
    });
  } catch (e) {
    if (e.code === 11000 && key) return { txn: txnView(await once(userId, key, 'withdrawal'), userId) };
    if (e instanceof InsufficientFunds) throw new HttpError(400, fee ? `Not enough money: ${money(amt)} plus the ${money(fee)} fee is ${money(amt + fee)}` : 'Not enough money in your wallet');
    throw e;
  }
  tell(userId);
  await dispatch(t);
  return { txn: txnView(await MoneyTxn.findById(t._id), userId) };
}

/** Commission → an M-Pesa number (admin page). */
export async function withdrawCommission(adminId, { amount, phone, key }) {
  const amt = Number(amount);
  if (!Number.isInteger(amt) || amt < WITHDRAW_MIN || amt > 250_000) throw new HttpError(400, `Withdraw between ${money(WITHDRAW_MIN)} and KES 250,000 at a time`);
  const p = kenyan(phone);
  if (!p) throw new HttpError(400, 'Enter a Safaricom number');
  const again = await once(adminId, key, 'commission_withdrawal');
  if (again) return again;
  let t;
  try {
    await inTransaction(async (session) => {
      [t] = await MoneyTxn.create(
        [{ kind: 'commission_withdrawal', status: 'processing', user: adminId, amount: amt, phone: p, dispatched: false, dispatchAttempts: 0, idempotencyKey: key ? String(key).slice(0, 80) : undefined }],
        { session }
      );
      await post(session, { txn: t._id, type: 'commission_withdrawal_hold', actor: adminId, lines: [{ from: ACCOUNTS.commission, to: ACCOUNTS.hold, amount: amt }] });
    });
  } catch (e) {
    if (e instanceof InsufficientFunds) throw new HttpError(400, 'That’s more than the commission balance');
    throw e;
  }
  await dispatch(t);
  return MoneyTxn.findById(t._id);
}

/** Where a payout's money came from (refunds go back there). */
const sourceOf = (t) => (t.kind === 'commission_withdrawal' ? ACCOUNTS.commission : t.kind === 'group_withdrawal' ? ACCOUNTS.item(t.item) : ACCOUNTS.user(t.user));
const hasFee = (t) => t.kind === 'withdrawal' || t.kind === 'group_withdrawal';
const heldFor = (t) => t.amount + (hasFee(t) ? t.fee || 0 : 0);

/**
 * Group finance listens here (groups/finance.js) without a circular import: a group payout paid
 * or refunded, and a contribution paid by M-Pesa.
 */
export const moneyHooks = { payoutSettled: null, payoutRefunded: null, contributionPaid: null, contributionFailed: null };

/** Starts a payout already moved into the hold (group withdrawals use it too). */
export const dispatchPayout = (t) => dispatch(t);

/** Gives the money back (a refused or failed payout). Once only. */
async function refund(t, reason, { from = ['processing', 'review'] } = {}) {
  let done = false;
  await inTransaction(async (session) => {
    const r = await MoneyTxn.updateOne({ _id: t._id, status: { $in: from } }, { $set: { status: 'failed', resultDesc: reason, completedAt: new Date() } }, { session });
    if (!r.modifiedCount) return;
    await post(session, { txn: t._id, type: 'refund', lines: [{ from: ACCOUNTS.hold, to: sourceOf(t), amount: heldFor(t) }] });
    done = true;
  });
  if (done && t.kind === 'withdrawal') tell(t.user, { failed: { amount: t.amount, reason } });
  if (done && t.kind === 'group_withdrawal') moneyHooks.payoutRefunded?.(t, reason);
  return done;
}

/** Pays the amount out and books the fee as ChatApp's commission. Once only. */
async function settlePayout(t, { receipt, receiverName, chargesPaidFunds }, { from = ['processing', 'review'] } = {}) {
  let done = false;
  const mpesaCost = mpesaCostOf(t.amount, (await settings()).payoutCosts, DEFAULT_PAYOUT_COSTS);
  const wallet = t.kind === 'withdrawal' ? await Wallet.findOne({ user: t.user }, 'fullName').lean() : null;
  await inTransaction(async (session) => {
    const r = await MoneyTxn.updateOne(
      { _id: t._id, status: { $in: from } },
      { $set: { status: 'completed', receipt, receiverName, mpesaCost, chargesPaidFunds, nameMismatch: wallet && receiverName ? !namesMatch(wallet.fullName, receiverName) : undefined, completedAt: new Date() } },
      { session }
    );
    if (!r.modifiedCount) return;
    const lines = [{ from: ACCOUNTS.hold, to: ACCOUNTS.mpesa, amount: t.amount, type: 'payout' }];
    if (hasFee(t) && t.fee) lines.push({ from: ACCOUNTS.hold, to: ACCOUNTS.commission, amount: t.fee, type: 'commission' });
    await post(session, { txn: t._id, type: 'payout', ref: receipt, lines });
    done = true;
  });
  if (done && t.kind === 'withdrawal') tell(t.user, { paid: { amount: t.amount, receipt } });
  if (done && t.kind === 'group_withdrawal') moneyHooks.payoutSettled?.(t, receipt);
  return done;
}

/** "2547… - JOHN K DOE" against the wallet's "John Doe": two names in common (or all of a short one). */
export function namesMatch(walletName, mpesaName) {
  const words = (s) => new Set(String(s).toUpperCase().replace(/^[\d\s+]*-\s*/, '').split(/[^A-Z']+/).filter((x) => x.length > 1));
  const a = words(walletName);
  const b = words(mpesaName);
  const common = [...a].filter((x) => b.has(x)).length;
  return common >= Math.min(2, a.size);
}

/** Hands a payout to the M-Pesa server (the dispatcher retries; the same ref never pays twice). */
async function dispatch(t) {
  await MoneyTxn.updateOne({ _id: t._id }, { $inc: { dispatchAttempts: 1 } });
  try {
    await requestPayout({ ref: String(t._id), phone: t.phone, amount: t.amount, remarks: { commission_withdrawal: 'ChatApp commission', group_withdrawal: 'ChatApp group payout' }[t.kind] || 'ChatApp withdrawal' });
    await MoneyTxn.updateOne({ _id: t._id }, { $set: { dispatched: true } });
  } catch (e) {
    if (!(e instanceof MpesaServiceError)) throw e;
    if (e.code === 'refused') {
      // Safaricom (or the M-Pesa server) said no: nothing was paid.
      await refund(t, `M-Pesa refused the payout: ${e.message}`);
    } else if (e.code === 'uncertain') {
      await MoneyTxn.updateOne({ _id: t._id, status: 'processing' }, { $set: { status: 'review', dispatched: true, reviewReason: e.message } });
    }
    // unreachable / other: left for the dispatcher to try again.
  }
}

/** Payouts not yet handed over (the M-Pesa server was away): tried again every 30 seconds. */
export function startPayoutDispatcher() {
  setInterval(async () => {
    try {
      const stuck = await MoneyTxn.find({ status: 'processing', dispatched: false }).limit(20);
      for (const t of stuck) {
        if ((t.dispatchAttempts || 0) >= 20) {
          await MoneyTxn.updateOne({ _id: t._id, status: 'processing' }, { $set: { status: 'review', reviewReason: 'The M-Pesa server could not be reached' } });
          continue;
        }
        await dispatch(t);
      }
    } catch (e) {
      console.error('[payouts]', e.message);
    }
  }, 30_000);
}

// ---------------------------------------------------------------- results from M-Pesa

/**
 * A result from the M-Pesa server (POST /api/internal/mpesa). Every branch only acts on a
 * transaction still waiting for it, so repeats change nothing.
 */
export async function onMpesaResult(ev) {
  if (ev.kind === 'balance') {
    await MpesaBalance.updateOne({ ref: ev.ref }, { $set: { status: ev.status, desc: ev.resultDesc, balances: ev.balances || null } }, { upsert: true });
    return;
  }
  if (!mongoose.isValidObjectId(ev.ref)) return;
  const t = await MoneyTxn.findById(ev.ref);
  if (!t) return;

  if (ev.kind === 'stk' && t.kind === 'contribution') {
    // A contribution paid straight from M-Pesa: it goes into the item, not the wallet.
    if (ev.status !== 'success') {
      const r = await MoneyTxn.updateOne({ _id: t._id, status: 'pending' }, { $set: { status: 'failed', resultDesc: ev.resultDesc || 'Not paid', completedAt: new Date() } });
      if (r.modifiedCount) moneyHooks.contributionFailed?.(t, ev.resultDesc);
      return;
    }
    if (Number(ev.amount) !== t.amount) {
      await MoneyTxn.updateOne({ _id: t._id, status: 'pending' }, { $set: { status: 'review', receipt: ev.receipt, reviewReason: `Paid ${ev.amount} instead of ${t.amount}` } });
      return;
    }
    let credited = false;
    await inTransaction(async (session) => {
      const r = await MoneyTxn.updateOne({ _id: t._id, status: 'pending' }, { $set: { status: 'completed', receipt: ev.receipt, mpesaCost: mpesaCostOf(t.amount, (await settings()).topupCosts, []), completedAt: new Date() } }, { session });
      if (!r.modifiedCount) return;
      await post(session, { txn: t._id, type: 'contribution', ref: ev.receipt, actor: t.user, lines: [{ from: ACCOUNTS.mpesa, to: ACCOUNTS.item(t.item), amount: t.amount }] });
      credited = true;
    });
    if (credited) await moneyHooks.contributionPaid?.(t, ev.receipt);
    return;
  }

  if (ev.kind === 'stk' && t.kind === 'topup') {
    if (ev.status !== 'success') {
      await MoneyTxn.updateOne({ _id: t._id, status: 'pending' }, { $set: { status: 'failed', resultDesc: ev.resultDesc || 'Not paid', completedAt: new Date() } });
      tell(t.user, { topupFailed: { amount: t.amount, reason: ev.resultDesc } });
      return;
    }
    if (Number(ev.amount) !== t.amount) {
      await MoneyTxn.updateOne({ _id: t._id, status: 'pending' }, { $set: { status: 'review', receipt: ev.receipt, reviewReason: `Paid ${ev.amount} instead of ${t.amount}` } });
      return;
    }
    let credited = false;
    await inTransaction(async (session) => {
      const r = await MoneyTxn.updateOne({ _id: t._id, status: 'pending' }, { $set: { status: 'completed', receipt: ev.receipt, mpesaCost: mpesaCostOf(t.amount, (await settings()).topupCosts, []), completedAt: new Date() } }, { session });
      if (!r.modifiedCount) return;
      await post(session, { txn: t._id, type: 'topup', ref: ev.receipt, lines: [{ from: ACCOUNTS.mpesa, to: ACCOUNTS.user(t.user), amount: t.amount }] });
      credited = true;
    });
    if (credited) {
      // The person typed their M-Pesa PIN on this phone: it can receive their withdrawals.
      const paidFrom = normalizePhone(ev.phone || t.phone);
      if (paidFrom) await Wallet.updateOne({ user: t.user }, { $addToSet: { verifiedPhones: paidFrom } });
      tell(t.user, { toppedUp: { amount: t.amount, receipt: ev.receipt } });
    }
    return;
  }

  if (ev.kind === 'b2c' && PAYOUT_KINDS.includes(t.kind)) {
    if (ev.status === 'success') await settlePayout(t, { receipt: ev.receipt, receiverName: ev.receiverName, chargesPaidFunds: Number.isFinite(ev.chargesPaidFunds) ? ev.chargesPaidFunds : undefined });
    else if (ev.status === 'failed') await refund(t, ev.resultDesc || 'M-Pesa could not pay it');
    else if (ev.status === 'timeout') {
      // Unknown: the money stays held until an admin checks with M-Pesa.
      await MoneyTxn.updateOne({ _id: t._id, status: 'processing' }, { $set: { status: 'review', reviewReason: ev.resultDesc || 'M-Pesa timed out' } });
    }
    return;
  }

  if (ev.kind === 'status' && PAYOUT_KINDS.includes(t.kind)) {
    const said = ev.balances?.transactionStatus || ev.status;
    await MoneyTxn.updateOne({ _id: t._id }, { $set: { statusCheck: { at: new Date(), status: said, desc: ev.resultDesc } } });
    // M-Pesa confirms it was paid: settle it (the money did leave). A failed check proves nothing.
    if (ev.status === 'success' && /complete/i.test(said)) await settlePayout(t, { receipt: ev.receipt || t.receipt, receiverName: ev.receiverName || t.receiverName }, { from: ['processing', 'review'] });
  }
}

/** Admin decision on a payout under review: it was paid, or it wasn't (money goes back). */
export async function resolvePayout(adminId, txnId, { outcome, note }) {
  const t = await MoneyTxn.findById(txnId);
  if (!t || !PAYOUT_KINDS.includes(t.kind)) throw new HttpError(404, 'Payout not found');
  if (t.status !== 'review') throw new HttpError(409, 'Only payouts under review can be resolved by hand');
  const ok = outcome === 'paid' ? await settlePayout(t, { receipt: t.receipt, receiverName: t.receiverName }, { from: ['review'] }) : await refund(t, `Refunded after review: ${note}`, { from: ['review'] });
  if (!ok) throw new HttpError(409, 'It changed meanwhile. Reload.');
  await MoneyTxn.updateOne({ _id: t._id }, { $set: { resolution: { outcome, note, by: adminId, at: new Date() } } });
  return MoneyTxn.findById(t._id);
}

export async function myTransactions(userId, { before } = {}) {
  const uid = new mongoose.Types.ObjectId(String(userId));
  const filter = {
    $and: [
      { $or: [{ user: uid, kind: { $in: ['topup', 'send', 'withdrawal', 'contribution'] } }, { toUser: uid, kind: { $in: ['send', 'group_send', 'group_refund'] } }] },
      // (A top-up waiting for its M-Pesa prompt shows for a few minutes, then only once answered.)
      { $or: [{ status: { $ne: 'pending' } }, { createdAt: { $gte: new Date(Date.now() - 10 * 60_000) } }] },
    ],
  };
  if (before) filter.createdAt = { $lt: new Date(before) };
  const list = await MoneyTxn.find(filter).sort({ createdAt: -1 }).limit(30).lean();
  const ids = list.flatMap((t) => [t.user, t.toUser]).filter(Boolean);
  const wallets = await Wallet.find({ user: { $in: ids } }, 'user fullName').lean();
  const names = new Map(wallets.map((w) => [String(w.user), w.fullName]));
  return { transactions: list.map((t) => txnView(t, userId, names)), hasMore: list.length === 30 };
}
