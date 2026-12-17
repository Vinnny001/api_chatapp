import crypto from 'node:crypto';
import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

/**
 * A person's ChatApp wallet. A new account has none (chat only); it's made when they opt in,
 * with their consents, identity, transaction PIN and withdrawal number (WAL-01..10).
 */
const walletSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true, unique: true },
    status: { type: String, enum: ['active', 'closed'], default: 'active' },
    fullName: { type: String, required: true, maxlength: 80 }, // as on the ID (and on M-Pesa)
    // A personal wallet doesn't ask for the ID number any more (older wallets have one). Group
    // roles need full ID verification instead (RoleVerification).
    idType: { type: String, enum: ['national_id', 'passport'], default: undefined },
    // The ID number itself isn't kept readable: a keyed hash and its end.
    idHash: { type: String, default: undefined },
    idLast: { type: String, default: undefined },
    dateOfBirth: { type: Date, required: true },
    phone: { type: String, required: true }, // the account's number at opt-in (+2547…)
    // Every document accepted: which version, when, from where (WAL-07, PRV-06).
    consents: [
      {
        _id: false,
        type: { type: String, required: true }, // tos | agreement | privacy | identity_check | data_processing
        version: { type: String, required: true },
        acceptedAt: { type: Date, required: true },
        ip: String,
        device: String,
      },
    ],
    pinHash: { type: String, required: true, select: false },
    pinFails: { type: Number, default: 0 },
    pinLockedUntil: { type: Date, default: undefined },
    // Where withdrawals go (own number only). A changed number waits 24 hours (WAL-10).
    destination: {
      _id: false,
      phone: String,
      setAt: Date,
      holdUntil: Date,
    },
    verifiedPhones: { type: [String], default: [] }, // numbers that have topped up (information only)
    // Fingerprint confirmation (BIO-04): one public key per phone; the private key never leaves
    // the phone's keystore and only works after a fingerprint. Never the fingerprint itself.
    biometricKeys: {
      type: [{ _id: false, keyId: String, publicKey: String, label: String, createdAt: Date }],
      default: undefined,
    },
    // The one-time challenge a fingerprint signs (2 minutes, used once).
    bioChallenge: { type: { _id: false, value: String, expiresAt: Date }, default: undefined, select: false },
    closedAt: Date,
  },
  { timestamps: true }
);
walletSchema.index({ idHash: 1 }, { unique: true, partialFilterExpression: { idHash: { $type: 'string' } } });

/** The first wallets had a unique index on idHash for every wallet: replace it with the partial one. */
export async function fixWalletIndexes() {
  const indexes = await Wallet.collection.indexes().catch(() => []);
  const old = indexes.find((i) => i.name === 'idHash_1' && !i.partialFilterExpression);
  if (old) await Wallet.collection.dropIndex('idHash_1');
  await Wallet.createIndexes();
}

/** A balance: user:<id>, commission, hold:payout (money on its way out), external:mpesa. */
const moneyAccountSchema = new mongoose.Schema(
  {
    _id: { type: String },
    balance: { type: Number, default: 0 }, // KES, whole shillings
  },
  { timestamps: true }
);

/**
 * The ledger (LED-01, LED-02): append only. Each entry moves an amount from one account to
 * another; every entry carries the previous entry's hash and its own, so editing or removing
 * anything breaks the chain (POST /admin/money/verify checks it).
 */
const ledgerEntrySchema = new mongoose.Schema(
  {
    seq: { type: Number, required: true, unique: true },
    txn: { type: String, required: true, index: true }, // the money transaction it belongs to
    type: { type: String, required: true }, // topup | send | withdrawal_hold | payout | commission | refund | commission_withdrawal_hold
    from: { type: String, required: true },
    to: { type: String, required: true },
    amount: { type: Number, required: true, min: 1 },
    actor: { type: ObjectId, ref: 'User' },
    ref: String, // M-Pesa receipt, when there is one
    prevHash: { type: String, required: true },
    hash: { type: String, required: true },
    at: { type: Date, required: true },
  },
  { versionKey: false }
);
ledgerEntrySchema.index({ from: 1, seq: 1 });
ledgerEntrySchema.index({ to: 1, seq: 1 });
// Statements: an account's entries by date.
ledgerEntrySchema.index({ from: 1, at: 1 });
ledgerEntrySchema.index({ to: 1, at: 1 });

const ledgerHeadSchema = new mongoose.Schema({ _id: String, seq: { type: Number, default: 0 }, hash: { type: String, default: 'GENESIS' } }, { versionKey: false });

/**
 * One money movement as people see it: a top-up, a send, a withdrawal or a commission
 * withdrawal, with its state:
 *   pending (waiting for M-Pesa) → completed | failed
 *   processing (payout under way) → completed | failed | review (unknown: an admin checks)
 */
const moneyTxnSchema = new mongoose.Schema(
  {
    // contribution: into a group item (from the wallet, or straight from M-Pesa)
    // group_withdrawal: from a group item to an M-Pesa number; group_send: to a member's wallet
    // group_refund: an item's money back to a contributor's wallet (termination)
    // group_move: from a harambee or bill split into the group wallet (the money stays in the group)
    kind: { type: String, enum: ['topup', 'send', 'withdrawal', 'commission_withdrawal', 'contribution', 'group_withdrawal', 'group_send', 'group_refund', 'group_move'], required: true },
    group: { type: ObjectId, ref: 'Conversation' },
    item: { type: ObjectId, ref: 'GroupItem' },
    source: { type: String, enum: ['wallet', 'mpesa'], default: undefined },
    status: { type: String, enum: ['pending', 'processing', 'completed', 'failed', 'review'], required: true, index: true },
    user: { type: ObjectId, ref: 'User', required: true }, // who started it (the admin, for commission)
    toUser: { type: ObjectId, ref: 'User' }, // sends
    amount: { type: Number, required: true }, // what's paid / received (KES)
    fee: { type: Number, default: 0 }, // commission on withdrawals
    phone: String, // M-Pesa number
    note: { type: String, maxlength: 140 },
    conversation: { type: ObjectId, ref: 'Conversation' },
    message: { type: ObjectId, ref: 'Message' },
    idempotencyKey: String,
    // M-Pesa
    dispatched: { type: Boolean, default: undefined }, // payout handed to the M-Pesa server
    dispatchAttempts: { type: Number, default: undefined },
    receipt: String,
    receiverName: String,
    nameMismatch: { type: Boolean, default: undefined }, // M-Pesa's name doesn't match the wallet's
    resultDesc: String,
    statusCheck: { type: { _id: false, at: Date, status: String, desc: String }, default: undefined },
    reviewReason: String,
    resolution: { type: { _id: false, outcome: String, note: String, by: ObjectId, at: Date }, default: undefined },
    // What M-Pesa charges ChatApp for it, from the charges table in money settings (an estimate),
    // and, for payouts, the charges account balance M-Pesa reported right after it.
    mpesaCost: { type: Number, default: undefined },
    chargesPaidFunds: { type: Number, default: undefined },
    completedAt: Date,
  },
  { timestamps: true }
);
/**
 * ChatApp's own reference for a transaction ("TX" + 10 letters/digits, without look-alikes such
 * as 0/O and 1/I): printed on statements and reports and searchable on the admin page, whatever
 * M-Pesa's receipt is (or when there's none: sends, group payments).
 */
const REF_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const newTxnRef = () => `TX${[...crypto.randomBytes(10)].map((b) => REF_CHARS[b % REF_CHARS.length]).join('')}`;
moneyTxnSchema.add({ ref: { type: String } });
moneyTxnSchema.pre('validate', function setRef(next) {
  if (!this.ref) this.ref = newTxnRef();
  next();
});
moneyTxnSchema.index({ ref: 1 }, { unique: true, partialFilterExpression: { ref: { $type: 'string' } } });
moneyTxnSchema.index({ status: 1, completedAt: -1 });
moneyTxnSchema.index({ user: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });
moneyTxnSchema.index({ user: 1, createdAt: -1 });
moneyTxnSchema.index({ toUser: 1, createdAt: -1 });
moneyTxnSchema.index({ kind: 1, createdAt: -1 });

/** Fees and limits, set on the admin page (one document). */
const moneySettingsSchema = new mongoose.Schema(
  {
    _id: { type: String, default: 'main' },
    // The withdrawal fee table ([{ upTo, fee }], like M-Pesa's). Empty: the built-in table
    // (DEFAULT_WITHDRAW_FEES in service.js). feeRate/feeMin: the percentage rule. feeFreeBelow:
    // withdrawals below it are free (the 'cover' and 'percent' rules).
    withdrawFees: { type: [{ _id: false, upTo: Number, fee: Number }], default: undefined },
    // Which rule applies: 'cover' (M-Pesa's charge from payoutCosts + commissionFees per range),
    // 'table' (the fixed ranges above) or 'percent' (feeRate, at least feeMin, free below feeFreeBelow).
    feeMode: { type: String, enum: ['cover', 'table', 'percent'], default: 'cover' },
    commissionFees: { type: [{ _id: false, upTo: Number, fee: Number }], default: undefined }, // empty: DEFAULT_COMMISSIONS
    // Statements: how many months back people (and group treasurers) can ask for.
    statementMonths: { type: Number, default: 6 },
    groupStatementMonths: { type: Number, default: 3 },
    // A group whose officiating admin, treasurer or signatories aren't all ID-verified can hold at most this (KES).
    groupUnverifiedCap: { type: Number, default: 10_000 },
    feeRate: { type: Number, default: 0.015 },
    feeMin: { type: Number, default: 10 }, // at least KES 10
    feeFreeBelow: { type: Number, default: 101 }, // withdrawals up to KES 100 are free (M-Pesa charges nothing for them either)
    topupMax: { type: Number, default: 70_000 },
    sendMax: { type: Number, default: 70_000 }, // per transaction (WAL-11)
    sendDailyMax: { type: Number, default: 250_000 }, // per day
    withdrawMax: { type: Number, default: 70_000 },
    withdrawDailyMax: { type: Number, default: 250_000 },
    // What M-Pesa charges ChatApp, by amount band ([{ upTo, fee }], ascending; above the last band
    // the last fee applies). An estimate for the admin page: set it to the paybill's real tariff.
    // payoutCosts: B2C (withdrawals). topupCosts: STK top-ups and M-Pesa contributions (0 when
    // the paybill is on Business Bouquet, where the customer pays).
    payoutCosts: {
      type: [{ _id: false, upTo: Number, fee: Number }],
      default: () => [
        { upTo: 100, fee: 0 },
        { upTo: 1500, fee: 5 },
        { upTo: 5000, fee: 9 },
        { upTo: 20000, fee: 11 },
        { upTo: 250000, fee: 13 },
      ],
    },
    topupCosts: { type: [{ _id: false, upTo: Number, fee: Number }], default: () => [] },
    updatedBy: ObjectId,
  },
  { timestamps: true }
);

/** The last balance M-Pesa reported for the paybill (reconciliation, LED-04). */
const mpesaBalanceSchema = new mongoose.Schema({ balances: mongoose.Schema.Types.Mixed, requestedBy: ObjectId, status: String, desc: String, ref: String }, { timestamps: true });

export const Wallet = mongoose.models.Wallet || mongoose.model('Wallet', walletSchema);
export const MoneyAccount = mongoose.models.MoneyAccount || mongoose.model('MoneyAccount', moneyAccountSchema);
export const LedgerEntry = mongoose.models.LedgerEntry || mongoose.model('LedgerEntry', ledgerEntrySchema);
export const LedgerHead = mongoose.models.LedgerHead || mongoose.model('LedgerHead', ledgerHeadSchema);
export const MoneyTxn = mongoose.models.MoneyTxn || mongoose.model('MoneyTxn', moneyTxnSchema);
export const MoneySettings = mongoose.models.MoneySettings || mongoose.model('MoneySettings', moneySettingsSchema);
export const MpesaBalance = mongoose.models.MpesaBalance || mongoose.model('MpesaBalance', mpesaBalanceSchema);

/** Transactions made before references existed get one (once, at startup). */
export async function fillTxnRefs() {
  for (;;) {
    const batch = await MoneyTxn.find({ ref: { $exists: false } }, '_id').limit(500).lean();
    if (!batch.length) return;
    await MoneyTxn.bulkWrite(batch.map((t) => ({ updateOne: { filter: { _id: t._id, ref: { $exists: false } }, update: { $set: { ref: newTxnRef() } } } })), { ordered: false }).catch((e) => {
      if (e.code !== 11000) throw e; // (a clash: those are picked up on the next pass)
    });
  }
}
