import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Conversation, User } from '#shared';
import { HttpError } from '../middleware/errors.js';
import { sendMail, validEmail } from '../mail.js';
import { Contribution, GroupFinance, GroupItem, GroupWithdrawal } from '../groups/models.js';
import { ACCOUNTS } from './ledger.js';
import { LedgerEntry, MoneyAccount, MoneyTxn, Wallet } from './models.js';
import { renderPdf } from './pdf.js';
import { settings, statementMonths } from './service.js';

// Transaction statements (PDF), made on the server from the ledger, so every figure is the real
// one and an emailed statement can't have been edited on a phone:
//   - a person's wallet: up to statementMonths back (6 by default, set on the admin page);
//   - a group's money: only its treasurer, up to groupStatementMonths back (3 by default). The
//     treasurer shares the PDF in the group (an encrypted file, like any other), so members don't
//     each make their own.
// Each one is logged with a reference printed on every page (StatementLog), and limited per hour.

const HOUR = 3600_000;
const EAT = 3 * HOUR; // Kenya time, UTC+3 all year
const MAX_ROWS = 5000;
const PER_HOUR = 10;

const statementLogSchema = new mongoose.Schema(
  {
    ref: { type: String, required: true, unique: true },
    kind: { type: String, enum: ['wallet', 'group'], required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }, // who made it
    group: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation' },
    from: Date,
    to: Date,
    rows: Number,
    opening: Number,
    closing: Number,
    sha256: String, // of the PDF
    emailedTo: String,
  },
  { timestamps: true }
);
statementLogSchema.index({ user: 1, createdAt: -1 });
export const StatementLog = mongoose.models.StatementLog || mongoose.model('StatementLog', statementLogSchema);

// ---------------------------------------------------------------- dates

const dayOf = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) throw new HttpError(400, 'Dates must look like 2026-01-31');
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  if (Number.isNaN(t) || new Date(t).getUTCDate() !== +m[3]) throw new HttpError(400, 'That date doesn’t exist');
  return t;
};
const todayEat = () => {
  const d = new Date(Date.now() + EAT);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};
const ymd = (t) => new Date(t).toISOString().slice(0, 10);
/** The earliest day a statement may start, `months` calendar months before today (Kenya time). */
export function earliestDay(months) {
  const d = new Date(todayEat());
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.getTime();
}

/**
 * ?from=YYYY-MM-DD&to=YYYY-MM-DD (whole days, Kenya time) → { from, to } as instants, `to`
 * exclusive. months: how far back it may start (0: no limit, the admin's reports).
 */
export function parseRange(fromStr, toStr, months) {
  const f = dayOf(fromStr);
  const t = dayOf(toStr);
  const today = todayEat();
  if (t > today) throw new HttpError(400, 'The end date can’t be in the future');
  if (f > t) throw new HttpError(400, 'The start date must be before the end date');
  if (months && f < earliestDay(months)) throw new HttpError(400, `Statements can go back at most ${months} month${months === 1 ? '' : 's'} (from ${ymd(earliestDay(months))})`);
  return { from: new Date(f - EAT), to: new Date(t + 24 * HOUR - EAT), fromDay: ymd(f), toDay: ymd(t) };
}

const fmtDay = (d) => new Date(d).toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short', year: 'numeric' });
const fmtTime = (d) => new Date(d).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi', day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
export const kes = (n) => `${n < 0 ? '-' : ''}${Math.abs(Math.round(n)).toLocaleString('en-KE')}`;
const maskPhone = (p) => (p ? String(p).replace(/^\+254/, '0').replace(/^(\d{4})\d{3}(\d{3})$/, '$1***$2') : '');
const local = (p) => (p ? String(p).replace(/^\+254/, '0') : '');
const shortRef = (id) => String(id).slice(-8).toUpperCase();

// ---------------------------------------------------------------- the ledger

/**
 * The entries of `accounts` from `from` to `to`, with the opening and closing balances (worked
 * back from today's balances), and each account's closing balance.
 */
async function ledgerRows(accounts, from, to) {
  const set = new Set(accounts);
  const [current, after] = await Promise.all([
    MoneyAccount.find({ _id: { $in: accounts } }, 'balance').lean(),
    LedgerEntry.find({ $or: [{ from: { $in: accounts } }, { to: { $in: accounts } }], at: { $gte: from } }, 'seq txn type from to amount ref at')
      .sort({ seq: 1 })
      .lean(),
  ]);
  const balance = new Map(accounts.map((a) => [a, 0]));
  for (const a of current) balance.set(a._id, a.balance);
  // Today's balances minus everything since `to` = the balances at the end of the period.
  const closingOf = new Map(balance);
  const rows = [];
  for (const e of after) {
    const out = set.has(e.from);
    const inn = set.has(e.to);
    if (out && inn) continue; // (between two of the same accounts: no change overall)
    const account = out ? e.from : e.to;
    const delta = out ? -e.amount : e.amount;
    if (e.at >= to) closingOf.set(account, closingOf.get(account) - delta);
    else rows.push({ ...e, account, delta });
  }
  if (rows.length > MAX_ROWS) throw new HttpError(400, `That’s more than ${MAX_ROWS.toLocaleString()} transactions. Choose a shorter period.`);
  const closing = [...closingOf.values()].reduce((n, v) => n + v, 0);
  const opening = closing - rows.reduce((n, r) => n + r.delta, 0);
  let running = opening;
  for (const r of rows) r.balance = running += r.delta;
  const openingOf = new Map(closingOf);
  for (const r of rows) openingOf.set(r.account, openingOf.get(r.account) - r.delta);
  return { rows, opening, closing, closingOf, openingOf };
}

const txnsOf = async (rows) => new Map((await MoneyTxn.find({ _id: { $in: [...new Set(rows.map((r) => r.txn))] } }).lean()).map((t) => [String(t._id), t]));
async function namesOf(ids) {
  const list = await User.find({ _id: { $in: [...new Set(ids.filter(Boolean).map(String))] } }, 'name username').lean();
  return new Map(list.map((u) => [String(u._id), u.name || u.username || 'Member']));
}

async function limitPerHour(userId) {
  const n = await StatementLog.countDocuments({ user: userId, createdAt: { $gte: new Date(Date.now() - HOUR) } });
  if (n >= PER_HOUR) throw new HttpError(429, `You can make ${PER_HOUR} statements an hour. Try again later.`);
}
const newRef = () => `ST-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;

// ---------------------------------------------------------------- a person's wallet

export async function walletStatement(userId, q) {
  const s = await settings();
  const { from, to, fromDay, toDay } = parseRange(q.from, q.to, statementMonths(s).statementMonths);
  const wallet = await Wallet.findOne({ user: userId }).lean();
  if (!wallet) throw new HttpError(404, 'Turn on payments first');
  await limitPerHour(userId);
  const { rows, opening, closing } = await ledgerRows([ACCOUNTS.user(userId)], from, to);
  const txns = await txnsOf(rows);
  const groupIds = [...txns.values()].map((t) => t.group).filter(Boolean);
  const itemIds = [...txns.values()].map((t) => t.item).filter(Boolean);
  const [names, groups, items] = await Promise.all([
    namesOf([...txns.values()].flatMap((t) => [t.user, t.toUser])),
    Conversation.find({ _id: { $in: groupIds } }, 'name').lean(),
    GroupItem.find({ _id: { $in: itemIds } }, 'title').lean(),
  ]);
  const gName = new Map(groups.map((g) => [String(g._id), g.name || 'a group']));
  const iName = new Map(items.map((i) => [String(i._id), i.title]));

  let moneyIn = 0;
  let moneyOut = 0;
  let fees = 0;
  const lines = rows.map((r) => {
    const t = txns.get(String(r.txn)) || {};
    const group = gName.get(String(t.group)) || 'a group';
    const item = iName.get(String(t.item)) || 'an item';
    const note = t.note && t.kind === 'send' ? ` · “${t.note}”` : '';
    let details;
    switch (r.type) {
      case 'topup':
        details = `Top-up from M-Pesa ${local(t.phone)}`;
        break;
      case 'send':
        details = r.delta > 0 ? `Received from ${names.get(String(t.user)) || 'someone'}${note}` : `Sent to ${names.get(String(t.toUser)) || 'someone'}${note}`;
        break;
      case 'withdrawal_hold':
        details = `Withdrawal to M-Pesa ${local(t.phone)}${t.fee ? ` (KES ${kes(t.amount)} + fee ${kes(t.fee)})` : ''}${t.status === 'processing' || t.status === 'review' ? ' · in progress' : ''}`;
        fees += t.status === 'failed' ? 0 : t.fee || 0;
        break;
      case 'refund':
        details = 'Withdrawal reversed: M-Pesa didn’t pay it';
        break;
      case 'contribution':
        details = `Contribution to ${item} · ${group}`;
        break;
      case 'group_refund':
        details = `Refund from ${item} · ${group}`;
        break;
      case 'group_send':
        details = `Payment from ${group} (${item})`;
        break;
      default:
        details = r.type;
    }
    if (r.delta > 0) moneyIn += r.delta;
    else moneyOut -= r.delta;
    return [fmtTime(r.at), details, t.ref || shortRef(r.txn), r.delta > 0 ? kes(r.delta) : '', r.delta < 0 ? kes(-r.delta) : '', kes(r.balance)];
  });

  const ref = newRef();
  const pdf = await renderPdf({
    title: 'Wallet statement',
    subtitle: `${fmtDay(from)} to ${fmtDay(new Date(to - 1))}`,
    info: [
      ['Name', wallet.fullName],
      ['Phone', local(wallet.phone)],
      ['Statement reference', ref],
      ['Made on', fmtTime(new Date())],
    ],
    blocks: [
      {
        heading: 'Summary',
        kv: [
          ['Opening balance', `KES ${kes(opening)}`],
          ['Money in', `KES ${kes(moneyIn)}`],
          ['Money out', `KES ${kes(moneyOut)}`],
          ['of which ChatApp withdrawal fees', `KES ${kes(fees)}`],
          ['Closing balance', `KES ${kes(closing)}`, true],
          ['Transactions', String(rows.length)],
        ],
      },
      {
        heading: 'Transactions',
        table: {
          columns: [
            { label: 'Date', width: 1.45 },
            { label: 'Details', width: 3.2 },
            { label: 'Reference', width: 1.3 },
            { label: 'In (KES)', width: 1, align: 'right' },
            { label: 'Out (KES)', width: 1, align: 'right' },
            { label: 'Balance', width: 1.1, align: 'right' },
          ],
          rows: lines,
          totals: ['', 'Totals', '', kes(moneyIn), kes(moneyOut), kes(closing)],
        },
      },
      { text: 'References are ChatApp’s own (quote one to support to trace a transaction). Times are Kenya time (EAT). Withdrawals show the amount plus ChatApp’s fee taken from the wallet; a reversed withdrawal returns both. Quote the statement reference to ChatApp support to confirm this statement is genuine.' },
    ],
    footer: `ChatApp wallet statement ${ref} · ${wallet.fullName}`,
  });
  const name = `ChatApp-statement-${fromDay}-to-${toDay}.pdf`;
  const log = await StatementLog.create({ ref, kind: 'wallet', user: userId, from, to, rows: rows.length, opening, closing, sha256: crypto.createHash('sha256').update(pdf).digest('hex') });
  return { pdf, name, ref, log, title: `Wallet statement ${fmtDay(from)} to ${fmtDay(new Date(to - 1))}` };
}

// ---------------------------------------------------------------- a group (treasurer only)

export async function groupStatement(userId, conv, q) {
  const f = await GroupFinance.findOne({ conversation: conv._id }).lean();
  if (!f || String(f.treasurer) !== String(userId)) throw new HttpError(403, 'Only the group’s treasurer can make its statement. They can share it in the group.');
  const s = await settings();
  const { from, to, fromDay, toDay } = parseRange(q.from, q.to, statementMonths(s).groupStatementMonths);
  await limitPerHour(userId);
  const items = await GroupItem.find({ conversation: conv._id }).lean();
  const accounts = items.map((i) => ACCOUNTS.item(i._id));
  const { rows, opening, closing, closingOf, openingOf } = accounts.length ? await ledgerRows(accounts, from, to) : { rows: [], opening: 0, closing: 0, closingOf: new Map(), openingOf: new Map() };
  const txns = await txnsOf(rows);
  const txnIds = [...txns.keys()];
  const [contribs, withdrawals] = await Promise.all([
    Contribution.find({ txn: { $in: txnIds } }, 'txn visibility source user').lean(),
    GroupWithdrawal.find({ txn: { $in: txnIds } }, 'txn destination reason approvals').lean(),
  ]);
  const cOf = new Map(contribs.map((c) => [String(c.txn), c]));
  const wOf = new Map(withdrawals.map((w) => [String(w.txn), w]));
  // Contributors who gave anonymously (or only to admins) stay unnamed in the statement, refunds included.
  const hidden = new Set((await Contribution.find({ conversation: conv._id, visibility: { $ne: 'public' } }, 'user item').lean()).map((c) => `${c.item}:${c.user}`));
  const names = await namesOf([...txns.values()].flatMap((t) => [t.user, t.toUser]).concat([userId]));
  const iName = new Map(items.map((i) => [String(i._id), i.title]));

  let moneyIn = 0;
  let moneyOut = 0;
  const lines = rows.map((r) => {
    const t = txns.get(String(r.txn)) || {};
    const item = iName.get(r.account.slice(5)) || '';
    let details;
    switch (r.type) {
      case 'contribution': {
        const c = cOf.get(String(r.txn));
        const who = c && c.visibility !== 'public' ? 'Anonymous' : names.get(String(t.user)) || 'A member';
        details = `Contribution from ${who}${(c?.source || t.source) === 'mpesa' ? ' (M-Pesa)' : ''}`;
        break;
      }
      case 'group_refund':
        details = `Refund to ${hidden.has(`${t.item}:${t.user}`) ? 'an anonymous contributor' : names.get(String(t.user)) || 'a member'}`;
        break;
      case 'group_send': {
        const w = wOf.get(String(r.txn));
        details = `Sent to ${names.get(String(t.toUser)) || w?.destination?.name || 'a member'}’s wallet · ${t.note || w?.reason || ''}`;
        break;
      }
      case 'withdrawal_hold': {
        const w = wOf.get(String(r.txn));
        details = `Paid to ${w?.destination?.name || 'M-Pesa'} ${maskPhone(t.phone)} · ${t.note || w?.reason || ''}${t.fee ? ` (KES ${kes(t.amount)} + fee ${kes(t.fee)})` : ''}${t.status === 'processing' || t.status === 'review' ? ' · in progress' : ''}`;
        break;
      }
      case 'refund':
        details = 'Payment reversed: M-Pesa didn’t pay it';
        break;
      case 'group_move':
        details = r.delta < 0 ? `Moved to the group wallet · ${t.note || ''}` : `Moved in from ${iName.get(String(t.item)) || 'a collection'}`;
        break;
      default:
        details = r.type;
    }
    // (A move into the group wallet stays in the group: not money in or out.)
    if (r.type !== 'group_move') {
      if (r.delta > 0) moneyIn += r.delta;
      else moneyOut -= r.delta;
    }
    return [fmtTime(r.at), item, details, t.ref || shortRef(r.txn), r.delta > 0 ? kes(r.delta) : '', r.delta < 0 ? kes(-r.delta) : '', kes(r.balance)];
  });

  const itemRows = items
    .filter((i) => openingOf.get(ACCOUNTS.item(i._id)) || closingOf.get(ACCOUNTS.item(i._id)) || rows.some((r) => r.account === ACCOUNTS.item(i._id)))
    .map((i) => {
      const a = ACCOUNTS.item(i._id);
      const mine = rows.filter((r) => r.account === a);
      return [
        i.title,
        { harambee: 'Harambee', chama: 'Chama', bill: 'Bill split', wallet: 'Group wallet' }[i.type] || i.type,
        { active: 'Active', pending: 'Waiting', completed: 'Completed', terminated: 'Ended' }[i.status] || i.status,
        kes(openingOf.get(a) || 0),
        kes(mine.filter((r) => r.delta > 0).reduce((n, r) => n + r.delta, 0)),
        kes(-mine.filter((r) => r.delta < 0).reduce((n, r) => n + r.delta, 0)),
        kes(closingOf.get(a) || 0),
      ];
    });

  const ref = newRef();
  const groupName = conv.name || 'Group';
  const pdf = await renderPdf({
    title: `${groupName}: group statement`,
    subtitle: `${fmtDay(from)} to ${fmtDay(new Date(to - 1))}`,
    info: [
      ['Group', groupName],
      ['Treasurer', names.get(String(userId)) || ''],
      ['Statement reference', ref],
      ['Made on', fmtTime(new Date())],
    ],
    blocks: [
      {
        heading: 'Summary',
        kv: [
          ['Opening balance (all items)', `KES ${kes(opening)}`],
          ['Money in', `KES ${kes(moneyIn)}`],
          ['Money out', `KES ${kes(moneyOut)}`],
          ['Closing balance (all items)', `KES ${kes(closing)}`, true],
          ['Transactions', String(rows.length)],
        ],
      },
      {
        heading: 'By item',
        table: {
          columns: [
            { label: 'Item', width: 2.4 },
            { label: 'Type', width: 1.1 },
            { label: 'Status', width: 1.1 },
            { label: 'Opening', width: 1, align: 'right' },
            { label: 'In', width: 1, align: 'right' },
            { label: 'Out', width: 1, align: 'right' },
            { label: 'Closing', width: 1, align: 'right' },
          ],
          rows: itemRows,
          empty: 'No items had money in this period.',
        },
      },
      {
        heading: 'Transactions',
        table: {
          columns: [
            { label: 'Date', width: 1.45 },
            { label: 'Item', width: 1.3 },
            { label: 'Details', width: 2.75 },
            { label: 'Reference', width: 1.25 },
            { label: 'In', width: 0.9, align: 'right' },
            { label: 'Out', width: 0.9, align: 'right' },
            { label: 'Balance', width: 1, align: 'right' },
          ],
          rows: lines,
          totals: ['', '', 'Totals', '', kes(moneyIn), kes(moneyOut), kes(closing)],
        },
      },
      { text: 'References are ChatApp’s own (quote one to support to trace a transaction). Times are Kenya time (EAT). Anonymous gifts stay anonymous. Every payment out was approved by the officiating admin and the signatories. Quote the statement reference to ChatApp support to confirm this statement is genuine.' },
    ],
    footer: `ChatApp group statement ${ref} · ${groupName}`,
  });
  const safe = groupName.replace(/[^\w -]+/g, '').trim().replace(/\s+/g, '-').slice(0, 40) || 'group';
  const name = `${safe}-statement-${fromDay}-to-${toDay}.pdf`;
  const log = await StatementLog.create({ ref, kind: 'group', user: userId, group: conv._id, from, to, rows: rows.length, opening, closing, sha256: crypto.createHash('sha256').update(pdf).digest('hex') });
  return { pdf, name, ref, log, title: `${groupName} statement ${fmtDay(from)} to ${fmtDay(new Date(to - 1))}` };
}

// ---------------------------------------------------------------- delivery

export function sendPdf(res, { pdf, name, ref }) {
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="${name}"`,
    'Content-Length': pdf.length,
    'Cache-Control': 'no-store',
    'X-Statement-Ref': ref,
    'X-Filename': name,
    'Access-Control-Expose-Headers': 'X-Statement-Ref, X-Filename',
  });
  res.end(pdf);
}

const esc = (s = '') => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Emails a statement just made (the PDF never comes from the phone). */
export async function emailStatement(made, email) {
  const to = validEmail(email);
  await sendMail({
    to,
    subject: `Your ChatApp ${made.title}`,
    text: `Hello,\n\nAttached is the ${made.title}, as you asked in ChatApp.\n\nStatement reference: ${made.ref}\n\nIf you didn’t ask for this, you can ignore this email.\n\nChatApp`,
    html: `<div style="font-family:Segoe UI,Roboto,Arial,sans-serif;max-width:460px;margin:auto;padding:24px;color:#111b21">
  <h2 style="color:#0b8f6a;margin:0 0 16px">ChatApp</h2>
  <p>Attached is the <strong>${esc(made.title)}</strong>, as you asked in ChatApp.</p>
  <p style="color:#54656f;font-size:14px">Statement reference: <strong>${esc(made.ref)}</strong></p>
  <p style="color:#54656f;font-size:13px">If you didn’t ask for this, you can ignore this email.</p>
</div>`,
    attachments: [{ filename: made.name, content: made.pdf }],
  });
  await StatementLog.updateOne({ _id: made.log._id }, { $set: { emailedTo: to } });
  return to;
}
