import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { LedgerEntry, LedgerHead, MoneyAccount } from './models.js';

// The money ledger: every shilling moves from one account to another inside a database
// transaction, so a balance and its ledger entries always change together (or not at all).
// Accounts that hold real money (people's wallets, commission, payouts on their way) can never
// go below zero; external:mpesa is the outside world (it goes negative by what M-Pesa holds
// for us).

export const ACCOUNTS = {
  user: (id) => `user:${id}`,
  commission: 'commission',
  hold: 'hold:payout',
  mpesa: 'external:mpesa',
  item: (id) => `item:${id}`, // a group contribution item (the group pot is the sum of its items)
};
const canGoNegative = (account) => account.startsWith('external:');

export class InsufficientFunds extends Error {
  constructor(message = 'Not enough money in the wallet') {
    super(message);
    this.status = 400;
  }
}

const hashOf = (prevHash, e) =>
  crypto
    .createHash('sha256')
    .update([prevHash, e.seq, e.txn, e.type, e.from, e.to, e.amount, e.ref || '', e.at.toISOString()].join('|'))
    .digest('hex');

/**
 * Runs `fn(session)` in a database transaction, retried on write conflicts (two payments at
 * once). Everything money-related goes through here.
 */
export function inTransaction(fn) {
  return mongoose.connection.transaction(fn);
}

/**
 * Moves money (inside inTransaction). lines: [{ from, to, amount }], each a whole number of
 * shillings above 0. Throws InsufficientFunds (and nothing changes) if any account would go
 * below zero.
 */
export async function post(session, { txn, type, actor, ref, lines }) {
  for (const l of lines) {
    if (!Number.isInteger(l.amount) || l.amount <= 0) throw new Error(`Invalid ledger amount ${l.amount}`);
    if (l.from === l.to) throw new Error('Ledger line to the same account');
  }
  for (const l of lines) {
    if (canGoNegative(l.from)) {
      await MoneyAccount.updateOne({ _id: l.from }, { $inc: { balance: -l.amount } }, { upsert: true, session });
    } else {
      const r = await MoneyAccount.updateOne({ _id: l.from, balance: { $gte: l.amount } }, { $inc: { balance: -l.amount } }, { session });
      if (!r.modifiedCount) throw new InsufficientFunds(l.from.startsWith('user:') ? undefined : `Not enough in ${l.from}`);
    }
    await MoneyAccount.updateOne({ _id: l.to }, { $inc: { balance: l.amount } }, { upsert: true, session });
  }
  // The chain: claim the next sequence numbers and the previous hash in one step.
  const head = await LedgerHead.findOneAndUpdate({ _id: 'main' }, { $inc: { seq: lines.length } }, { upsert: true, new: false, session });
  let seq = head?.seq || 0;
  let prev = head?.hash || 'GENESIS';
  const at = new Date();
  const entries = lines.map((l) => {
    const e = { seq: ++seq, txn: String(txn), type: l.type || type, from: l.from, to: l.to, amount: l.amount, actor, ref, at };
    e.prevHash = prev;
    e.hash = hashOf(prev, e);
    prev = e.hash;
    return e;
  });
  await LedgerEntry.insertMany(entries, { session });
  await LedgerHead.updateOne({ _id: 'main' }, { $set: { hash: prev } }, { session });
  return entries;
}

export async function balanceOf(account) {
  return (await MoneyAccount.findById(account).lean())?.balance || 0;
}

/**
 * Checks the whole ledger: every hash, the chain, and that each account's balance equals the
 * sum of its entries. → { ok, entries, problems: [] }
 */
export async function verifyLedger() {
  const problems = [];
  const sums = new Map();
  let prev = 'GENESIS';
  let expectSeq = 1;
  let count = 0;
  for await (const e of LedgerEntry.find().sort({ seq: 1 }).lean().cursor()) {
    count++;
    if (e.seq !== expectSeq) problems.push(`Entry ${expectSeq} is missing (next is ${e.seq})`);
    expectSeq = e.seq + 1;
    if (e.prevHash !== prev) problems.push(`Entry ${e.seq}: chain broken (previous hash doesn't match)`);
    if (hashOf(e.prevHash, e) !== e.hash) problems.push(`Entry ${e.seq}: contents changed (hash doesn't match)`);
    prev = e.hash;
    sums.set(e.from, (sums.get(e.from) || 0) - e.amount);
    sums.set(e.to, (sums.get(e.to) || 0) + e.amount);
  }
  const head = await LedgerHead.findById('main').lean();
  if (count && head?.hash !== prev) problems.push('The newest entry is not the one the ledger head points to');
  for (const a of await MoneyAccount.find().lean()) {
    const expected = sums.get(a._id) || 0;
    if (a.balance !== expected) problems.push(`${a._id}: balance ${a.balance} but the ledger adds up to ${expected}`);
    sums.delete(a._id);
  }
  for (const [account, sum] of sums) if (sum) problems.push(`${account}: has entries (${sum}) but no balance`);
  return { ok: !problems.length, entries: count, problems: problems.slice(0, 50) };
}
