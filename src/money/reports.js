import { Conversation, User } from '#shared';
import { HttpError } from '../middleware/errors.js';
import { Contribution, GroupFinance, GroupItem } from '../groups/models.js';
import { MoneyAccount, MoneyTxn, Wallet } from './models.js';
import { renderPdf } from './pdf.js';
import { kes, parseRange } from './statements.js';

// Admin reports (Admin → Money → Reports), for any period, as PDF or CSV (spreadsheets):
//   summary       totals, income against M-Pesa's charges, by withdrawal size, by day
//   transactions  every money transaction started in the period
//   groups        every group with payments: state, pot, money in and out in the period

const MAX_PDF_ROWS = 5000;
const MAX_CSV_ROWS = 100_000;
export const REPORT_TYPES = ['summary', 'transactions', 'groups'];

const KIND = {
  topup: 'Top-up',
  send: 'Send',
  withdrawal: 'Withdrawal',
  commission_withdrawal: 'Commission withdrawal',
  contribution: 'Group contribution',
  group_withdrawal: 'Group payout (M-Pesa)',
  group_send: 'Group send (wallet)',
  group_refund: 'Group refund',
  group_move: 'Moved to the group wallet',
};
const STATE = { off: 'Off', member_vote: 'Members voting', platform_review: 'Waiting for review', active_locked: 'On (roles pending)', active: 'On', rejected: 'Rejected' };
const fmtTime = (d) => (d ? new Date(d).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '');
const iso = (d) => (d ? new Date(d).toISOString() : '');
const fmtDay = (d) => new Date(d).toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short', year: 'numeric' });

const cell = (v) => {
  const s = String(v ?? '');
  // (a leading = + - @ would run as a formula in a spreadsheet)
  const safe = /^[=+\-@]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const csv = (header, rows) => '﻿' + [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';

async function nameMap(ids) {
  const list = [...new Set(ids.filter(Boolean).map(String))];
  const [users, wallets] = await Promise.all([User.find({ _id: { $in: list } }, 'name').lean(), Wallet.find({ user: { $in: list } }, 'user fullName').lean()]);
  const w = new Map(wallets.map((x) => [String(x.user), x.fullName]));
  return new Map(users.map((u) => [String(u._id), w.get(String(u._id)) || u.name]));
}

/** → { body: Buffer|string, name, type } */
export async function adminReport(q, { summarize }) {
  const type = REPORT_TYPES.includes(q.type) ? q.type : null;
  if (!type) throw new HttpError(400, 'Choose a report');
  const format = q.format === 'csv' ? 'csv' : 'pdf';
  const { from, to, fromDay, toDay } = parseRange(q.from, q.to, 0);
  const period = `${fmtDay(from)} to ${fmtDay(new Date(to - 1))}`;
  const name = `ChatApp-${type}-${fromDay}-to-${toDay}.${format}`;
  const made = `Made on ${fmtTime(new Date())} (Kenya time)`;
  const out = (body) => ({ body, name, type: format === 'csv' ? 'text/csv; charset=utf-8' : 'application/pdf' });

  if (type === 'summary') {
    const s = await summarize(from, to, { dailyAll: true });
    const p = s.period;
    const kinds = [
      ['Top-ups', p.topups],
      ['Sends between people', p.sends],
      ['Withdrawals', p.withdrawals],
      ['Group contributions', p.contributions],
      ['Group payouts (M-Pesa)', p.groupWithdrawals],
      ['Group sends (wallet)', p.groupSends],
      ['Group refunds', p.groupRefunds],
      ['Commission withdrawals', p.commissionWithdrawals],
    ];
    const bandLabel = (b) => (b.to ? `${kes(b.from)} to ${kes(b.to - 1)}` : `${kes(b.from)} and above`);
    if (format === 'csv') {
      const rows = [
        ['Section', 'Item', 'Count', 'Amount (KES)', 'Fees (KES)', 'M-Pesa charges (KES)', 'People'],
        ...kinds.map(([k, v]) => ['Activity', k, v.count, v.amount, v.fees, v.cost, v.people]),
        ['Income', 'Commission earned', '', s.profit.earned, '', '', ''],
        ['Income', 'M-Pesa charges on payouts', '', s.profit.payoutCost, '', '', ''],
        ['Income', 'M-Pesa charges on top-ups', '', s.profit.topupCost, '', '', ''],
        ['Income', 'Net', '', s.profit.net, '', '', ''],
        ['Held now', 'In wallets', '', s.balances.inWallets, '', '', ''],
        ['Held now', 'In group pots', '', s.balances.inGroupPots, '', '', ''],
        ['Held now', 'ChatApp commission', '', s.balances.commission, '', '', ''],
        ['Held now', 'Payouts on their way', '', s.balances.onTheWay, '', '', ''],
        ['Held now', 'Should be at M-Pesa', '', s.balances.expectedAtMpesa, '', '', ''],
        ...s.bands.map((b) => ['By withdrawal size', bandLabel(b), b.count, b.amount, b.fees, b.cost, '']),
        ...s.daily.map((d) => ['By day', d.day, d.count, d.topups + d.sends + d.withdrawals + d.contributions + d.groupPayouts, d.fees, d.cost, '']),
      ];
      return out(csv(rows[0], rows.slice(1)));
    }
    return out(
      await renderPdf({
        title: 'Money report',
        subtitle: period,
        info: [
          ['Wallets (active)', String(s.wallets)],
          ['New wallets in the period', String(s.newWallets)],
          ['Commission earned', `KES ${kes(s.profit.earned)}`],
          ['Net after M-Pesa charges', `KES ${kes(s.profit.net)}`],
        ],
        blocks: [
          {
            heading: 'Activity',
            table: {
              columns: [{ label: 'What', width: 2.4 }, { label: 'Count', width: 0.8, align: 'right' }, { label: 'Amount (KES)', width: 1.3, align: 'right' }, { label: 'Fees', width: 1, align: 'right' }, { label: 'M-Pesa charges', width: 1.1, align: 'right' }, { label: 'People', width: 0.8, align: 'right' }],
              rows: kinds.map(([k, v]) => [k, String(v.count), kes(v.amount), kes(v.fees), kes(v.cost), String(v.people)]),
            },
          },
          {
            heading: 'Income and M-Pesa charges',
            kv: [
              ['Commission earned (withdrawal fees)', `KES ${kes(s.profit.earned)}`],
              ['M-Pesa charges on payouts (estimate)', `KES ${kes(s.profit.payoutCost)}`],
              ['M-Pesa charges on top-ups and contributions (estimate)', `KES ${kes(s.profit.topupCost)}`],
              ['Net', `KES ${kes(s.profit.net)}`, true],
              ['Payouts where the fee didn’t cover M-Pesa’s charge', String(s.profit.losingPayouts)],
            ],
          },
          {
            heading: 'Money held now',
            kv: [
              ['In people’s wallets', `KES ${kes(s.balances.inWallets)}`],
              ['In group pots', `KES ${kes(s.balances.inGroupPots)}`],
              ['ChatApp commission', `KES ${kes(s.balances.commission)}`],
              ['Payouts on their way', `KES ${kes(s.balances.onTheWay)}`],
              ['Should be at M-Pesa', `KES ${kes(s.balances.expectedAtMpesa)}`, true],
            ],
          },
          {
            heading: 'By withdrawal size',
            table: {
              columns: [{ label: 'Amount (KES)', width: 1.8 }, { label: 'Count', width: 0.8, align: 'right' }, { label: 'Withdrawn', width: 1.2, align: 'right' }, { label: 'Fees', width: 1, align: 'right' }, { label: 'M-Pesa', width: 1, align: 'right' }, { label: 'Net', width: 1, align: 'right' }, { label: 'Losing', width: 0.8, align: 'right' }],
              rows: s.bands.map((b) => [bandLabel(b), String(b.count), kes(b.amount), kes(b.fees), kes(b.cost), kes(b.fees - b.cost), String(b.losing)]),
              empty: 'No withdrawals in this period.',
            },
          },
          {
            heading: 'By day',
            table: {
              columns: [{ label: 'Day', width: 1.2 }, { label: 'Top-ups', width: 1, align: 'right' }, { label: 'Sends', width: 1, align: 'right' }, { label: 'Withdrawals', width: 1.1, align: 'right' }, { label: 'Contributions', width: 1.1, align: 'right' }, { label: 'Group payouts', width: 1.1, align: 'right' }, { label: 'Fees', width: 0.8, align: 'right' }, { label: 'M-Pesa', width: 0.8, align: 'right' }],
              rows: s.daily.map((d) => [d.day, kes(d.topups), kes(d.sends), kes(d.withdrawals), kes(d.contributions), kes(d.groupPayouts), kes(d.fees), kes(d.cost)]),
            },
          },
          { text: 'Completed transactions only. M-Pesa charges are estimates from the charges tables in the money settings, or the amounts recorded when each payout was made. “Money held now” is today’s position, not the end of the period.' },
        ],
        footer: `ChatApp money report · ${period} · ${made}`,
      })
    );
  }

  if (type === 'transactions') {
    const max = format === 'csv' ? MAX_CSV_ROWS : MAX_PDF_ROWS;
    const list = await MoneyTxn.find({ createdAt: { $gte: from, $lt: to } }).sort({ createdAt: 1 }).limit(max + 1).lean();
    if (list.length > max) throw new HttpError(400, `More than ${max.toLocaleString()} transactions: choose a shorter period${format === 'pdf' ? ' or CSV' : ''}.`);
    const [names, groups] = await Promise.all([nameMap(list.flatMap((t) => [t.user, t.toUser])), Conversation.find({ _id: { $in: [...new Set(list.map((t) => t.group).filter(Boolean).map(String))] } }, 'name').lean()]);
    const g = new Map(groups.map((x) => [String(x._id), x.name]));
    const n = (id) => (id ? names.get(String(id)) || 'Deleted account' : '');
    if (format === 'csv') {
      return out(
        csv(
          ['Created', 'Completed', 'ChatApp reference', 'M-Pesa receipt', 'Kind', 'Status', 'Amount', 'Fee', 'M-Pesa charge', 'By', 'To', 'Phone', 'Group', 'Note', 'M-Pesa result'],
          list.map((t) => [iso(t.createdAt), iso(t.completedAt), t.ref || String(t._id), t.receipt || '', KIND[t.kind] || t.kind, t.status, t.amount, t.fee || 0, t.mpesaCost ?? '', n(t.user), n(t.toUser), t.phone || '', g.get(String(t.group)) || '', t.note || '', t.resultDesc || ''])
        )
      );
    }
    const done = list.filter((t) => t.status === 'completed');
    return out(
      await renderPdf({
        title: 'Transactions report',
        subtitle: period,
        info: [
          ['Transactions', String(list.length)],
          ['Completed', String(done.length)],
          ['Amount completed', `KES ${kes(done.reduce((s, t) => s + t.amount, 0))}`],
          ['Fees completed', `KES ${kes(done.reduce((s, t) => s + (t.fee || 0), 0))}`],
        ],
        blocks: [
          {
            heading: 'Transactions',
            table: {
              columns: [{ label: 'Created', width: 1.25 }, { label: 'Kind', width: 1.2 }, { label: 'Status', width: 0.9 }, { label: 'By / to', width: 1.75 }, { label: 'Ref / M-Pesa', width: 1.35 }, { label: 'Amount', width: 0.95, align: 'right' }, { label: 'Fee', width: 0.65, align: 'right' }],
              rows: list.map((t) => [
                fmtTime(t.createdAt),
                KIND[t.kind] || t.kind,
                t.status,
                [n(t.user), t.toUser && String(t.toUser) !== String(t.user) ? `to ${n(t.toUser)}` : '', t.phone ? `(${t.phone})` : '', t.group ? `(${g.get(String(t.group)) || 'group'})` : ''].filter(Boolean).join(' '),
                [t.ref || String(t._id), t.receipt].filter(Boolean).join('\n'),
                kes(t.amount),
                t.fee ? kes(t.fee) : '',
              ]),
            },
          },
        ],
        footer: `ChatApp transactions report · ${period} · ${made}`,
      })
    );
  }

  // groups: ?groups=all|on|pending|off|money (default all) and ?q= (name contains)
  const which = GROUP_FILTERS[q.groups] ? q.groups : 'all';
  const convFilter = { type: 'group' };
  const search = String(q.q || '').trim().slice(0, 60);
  if (search) convFilter.name = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const convs = await Conversation.find(convFilter, 'name participants createdAt createdBy').lean();
  const fins = await GroupFinance.find({ conversation: { $in: convs.map((c) => c._id) } }).lean();
  const finOf = new Map(fins.map((f) => [String(f.conversation), f]));
  // A finance record in state "off" is only someone having opened the money screen: payments are off.
  const stateOf = (c) => finOf.get(String(c._id))?.state || 'off';
  const convIds = convs.map((c) => c._id);
  const items = await GroupItem.find({ conversation: { $in: convIds } }, 'conversation status').lean();
  const [pots, flows] = await Promise.all([
    MoneyAccount.find({ _id: { $in: items.map((i) => `item:${i._id}`) } }, 'balance').lean(),
    MoneyTxn.aggregate([
      { $match: { group: { $in: convIds }, status: 'completed', completedAt: { $gte: from, $lt: to } } },
      { $group: { _id: { g: '$group', k: '$kind' }, amount: { $sum: '$amount' }, fees: { $sum: '$fee' }, count: { $sum: 1 } } },
    ]),
  ]);
  const potOf = new Map(pots.map((a) => [a._id.slice(5), a.balance]));
  const all = convs.map((c) => {
    const id = String(c._id);
    const f = finOf.get(id);
    const state = stateOf(c);
    const mine = items.filter((i) => String(i.conversation) === id);
    const flow = (k) => flows.find((x) => String(x._id.g) === id && x._id.k === k) || { amount: 0, fees: 0, count: 0 };
    return {
      id,
      stateKey: state,
      name: c.name || 'Group',
      members: c.participants?.length || 0,
      created: c.createdAt,
      creator: c.createdBy,
      state: STATE[state] || state,
      // (money roles only once payments were asked for: before that the officiating admin is just the default)
      officiating: state !== 'off' ? f?.officiatingAdmin : null,
      treasurer: state !== 'off' ? f?.treasurer : null,
      signatories: state !== 'off' ? (f?.signatories || []).length : 0,
      items: mine.length,
      active: mine.filter((i) => i.status === 'active').length,
      pot: mine.reduce((s, i) => s + (potOf.get(String(i._id)) || 0), 0),
      in: flow('contribution').amount,
      out: flow('group_withdrawal').amount + flow('group_send').amount,
      refunds: flow('group_refund').amount,
      fees: flow('group_withdrawal').fees,
    };
  });
  const rows = all.filter(GROUP_FILTERS[which].keep).sort((a, b) => b.pot - a.pot || b.in - a.in || b.members - a.members || a.name.localeCompare(b.name));
  const max = format === 'csv' ? MAX_CSV_ROWS : MAX_PDF_ROWS;
  if (rows.length > max) throw new HttpError(400, `More than ${max.toLocaleString()} groups: narrow the filter${format === 'pdf' ? ' or use CSV' : ''}.`);
  const names = await nameMap(rows.flatMap((r) => [r.officiating, r.treasurer, r.creator]));
  const nm = (id) => (id ? names.get(String(id)) || 'Deleted account' : '');
  const filterText = `${GROUP_FILTERS[which].label}${search ? ` named “${search}”` : ''}`;
  const count = (k) => all.filter((r) => GROUP_FILTERS[k].keep(r)).length;
  // Optional (?withTxns=1): each group's transactions in the period, every status.
  const txns = q.withTxns === '1' ? await groupTransactions(rows, from, to, max) : null;
  if (format === 'csv') {
    const groupsCsv = csv(
      ['Group', 'Members', 'Created', 'Created by', 'Payments', 'Officiating admin', 'Treasurer', 'Signatories', 'Items', 'Active items', 'Pot now (KES)', 'Contributions in period', 'Paid out in period', 'Refunded in period', 'Fees in period'],
      rows.map((r) => [r.name, r.members, iso(r.created), nm(r.creator), r.state, nm(r.officiating), nm(r.treasurer), r.signatories, r.items, r.active, r.pot, r.in, r.out, r.refunds, r.fees])
    );
    if (!txns) return out(groupsCsv);
    // (a second table under the first, after an empty line: spreadsheets open both)
    const txCsv = csv(
      ['Group', 'Date', 'Item', 'What', 'Who', 'ChatApp reference', 'M-Pesa receipt', 'In (KES)', 'Out (KES)', 'Fee (KES)', 'Status', 'Note'],
      txns.list.map((t) => [t.group, iso(t.at), t.item, t.what, t.who, t.ref, t.receipt, t.in || '', t.out || '', t.fee || '', t.status, t.note])
    ).replace(/^﻿/, '');
    return out(`${groupsCsv}\r\nTRANSACTIONS\r\n${txCsv}`);
  }
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  return out(
    await renderPdf({
      title: 'Groups report',
      subtitle: `${period} · ${filterText}`,
      info: [
        ['Groups in this report', String(rows.length)],
        ['Payments on / in progress / off', `${count('on')} / ${count('pending')} / ${count('off')}${search ? ' (matching the name)' : ''}`],
        ['In these groups’ pots now', `KES ${kes(sum('pot'))}`],
        ['Contributions / paid out in the period', `KES ${kes(sum('in'))} / KES ${kes(sum('out'))}`],
      ],
      blocks: [
        {
          heading: 'Groups',
          table: {
            columns: [{ label: 'Group', width: 1.9 }, { label: 'Members', width: 0.75, align: 'right' }, { label: 'Payments', width: 1.25 }, { label: 'Officiating / treasurer', width: 1.6 }, { label: 'Pot now', width: 0.95, align: 'right' }, { label: 'In', width: 0.9, align: 'right' }, { label: 'Out', width: 0.9, align: 'right' }, { label: 'Refunds', width: 0.85, align: 'right' }],
            rows: rows.map((r) => [r.name, String(r.members), r.state, [nm(r.officiating), nm(r.treasurer) && `Treasurer: ${nm(r.treasurer)}`].filter(Boolean).join('\n') || '-', kes(r.pot), kes(r.in), kes(r.out), kes(r.refunds)]),
            totals: ['Totals', String(sum('members')), '', '', kes(sum('pot')), kes(sum('in')), kes(sum('out')), kes(sum('refunds'))],
            empty: 'No groups match this filter.',
          },
        },
        { text: 'Payments: On (and roles pending) = money can come in; In progress = members voting or waiting for ChatApp’s review; Off = never asked for, or turned down. Money roles are shown once a group has asked for payments.' },
        ...(txns
          ? [
              { heading: 'Transactions by group', text: `Every group payment started in the period, any status. Groups without any are left out. Anonymous gifts show the giver’s name for ChatApp staff only, marked “anonymous”.${txns.list.length ? '' : ' None in this period.'}` },
              ...rows
                .filter((r) => txns.byGroup.has(r.id))
                .map((r) => {
                  const list = txns.byGroup.get(r.id);
                  const done = list.filter((t) => t.done);
                  return {
                    heading: `${r.name} · ${list.length} transaction${list.length === 1 ? '' : 's'}`,
                    table: {
                      columns: [{ label: 'Date', width: 1.25 }, { label: 'Item', width: 1.15 }, { label: 'What / who', width: 2.2 }, { label: 'Ref / M-Pesa', width: 1.35 }, { label: 'In', width: 0.8, align: 'right' }, { label: 'Out', width: 0.8, align: 'right' }, { label: 'Status', width: 0.95 }],
                      rows: list.map((t) => [fmtTime(t.at), t.item, [t.what, t.who].filter(Boolean).join('\n') + (t.note ? `\n“${t.note}”` : ''), [t.ref, t.receipt].filter(Boolean).join('\n'), t.in ? kes(t.in) : '', t.out ? kes(t.out) : '', t.status]),
                      totals: ['Completed', '', '', '', kes(done.reduce((s, t) => s + t.in, 0)), kes(done.reduce((s, t) => s + t.out, 0)), ''],
                    },
                  };
                }),
            ]
          : []),
      ],
      footer: `ChatApp groups report · ${period} · ${filterText} · ${made}`,
    })
  );
}

/**
 * The groups' money transactions started in [from, to) (contributions, payouts, sends to wallets,
 * refunds): → { list, byGroup: Map(groupId → list) }, oldest first within each group.
 */
async function groupTransactions(groups, from, to, max) {
  const nameOfGroup = new Map(groups.map((g) => [g.id, g.name]));
  const list = await MoneyTxn.find({ group: { $in: groups.map((g) => g.id) }, createdAt: { $gte: from, $lt: to } })
    .sort({ group: 1, createdAt: 1 })
    .limit(max + 1)
    .lean();
  if (list.length > max) throw new HttpError(400, `More than ${max.toLocaleString()} group transactions: choose a shorter period or fewer groups.`);
  const [names, items, gifts] = await Promise.all([
    nameMap(list.flatMap((t) => [t.user, t.toUser])),
    GroupItem.find({ _id: { $in: [...new Set(list.map((t) => String(t.item)).filter(Boolean))] } }, 'title').lean(),
    Contribution.find({ txn: { $in: list.filter((t) => t.kind === 'contribution').map((t) => t._id) } }, 'txn visibility').lean(),
  ]);
  const itemName = new Map(items.map((i) => [String(i._id), i.title]));
  const hidden = new Set(gifts.filter((c) => c.visibility !== 'public').map((c) => String(c.txn)));
  const n = (id) => (id ? names.get(String(id)) || 'Deleted account' : '');
  const STATUS_WORD = { completed: 'Completed', pending: 'Waiting for M-Pesa', processing: 'On its way', failed: 'Failed', review: 'Being checked' };
  const out = list.map((t) => {
    const row = { group: nameOfGroup.get(String(t.group)) || 'Group', groupId: String(t.group), at: t.createdAt, item: itemName.get(String(t.item)) || '', ref: t.ref || String(t._id), receipt: t.receipt || '', status: STATUS_WORD[t.status] || t.status, done: t.status === 'completed', note: t.note || '', in: 0, out: 0, fee: t.fee || 0, what: '', who: '' };
    if (t.kind === 'contribution') Object.assign(row, { what: `Contribution${t.source === 'mpesa' ? ' (M-Pesa)' : ' (wallet)'}`, who: `${n(t.user)}${hidden.has(String(t._id)) ? ' (anonymous)' : ''}`, in: t.amount, note: '' });
    else if (t.kind === 'group_withdrawal') Object.assign(row, { what: `Paid to M-Pesa${t.fee ? ` (+ fee ${kes(t.fee)})` : ''}`, who: `${t.phone || ''} · by ${n(t.user)} (treasurer)`, out: t.amount + (t.fee || 0) });
    else if (t.kind === 'group_send') Object.assign(row, { what: 'Sent to a member’s wallet', who: `${n(t.toUser)} · by ${n(t.user)} (treasurer)`, out: t.amount });
    else if (t.kind === 'group_refund') Object.assign(row, { what: 'Refund', who: n(t.user), out: t.amount, note: '' });
    else if (t.kind === 'group_move') Object.assign(row, { what: 'Moved to the group wallet (stays in the group)', who: n(t.user) });
    else Object.assign(row, { what: KIND[t.kind] || t.kind, who: n(t.user) });
    return row;
  });
  const byGroup = new Map();
  for (const t of out) byGroup.set(t.groupId, [...(byGroup.get(t.groupId) || []), t]);
  return { list: out, byGroup };
}

/** The groups report's filters. */
export const GROUP_FILTERS = {
  all: { label: 'All groups', keep: () => true },
  on: { label: 'Payments on', keep: (r) => r.stateKey === 'active' || r.stateKey === 'active_locked' },
  pending: { label: 'Payments in progress (voting or review)', keep: (r) => r.stateKey === 'member_vote' || r.stateKey === 'platform_review' },
  off: { label: 'Payments off', keep: (r) => r.stateKey === 'off' },
  money: { label: 'Groups holding money', keep: (r) => r.pot > 0 },
};
