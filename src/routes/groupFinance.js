import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { HttpError, handle } from '../middleware/errors.js';
import { docUpload, readDoc, saveDoc, sendDoc } from '../groups/docs.js';
import {
  DISPUTE_TYPES,
  GROUP_TYPES,
  TERMINATION_REASONS,
  acceptChama,
  activeCounts,
  contribute,
  createItem,
  decideHistory,
  decideWithdrawal,
  financeView,
  groupFor,
  proposeRoles,
  raiseDispute,
  requestFinance,
  requestHistory,
  requestWithdrawal,
  respondVote,
  terminateItem,
} from '../groups/finance.js';
import { COUNTIES, myVerification, submitVerification } from '../groups/verification.js';
import { checkPin, requireWallet } from '../money/service.js';
import { myDepartures, proposeHandover, requestLeadExit, requestRoleExit, requestRoleRemoval, respondHandover, respondToDispute, stepDownToActing } from '../groups/membership.js';
import { emailStatement, groupStatement, sendPdf } from '../money/statements.js';

// Group payments (signed in), mounted at /api/group-finance:
//   GET  /active                       "n active" tags for the chat list
//   GET  /verification                 my ID verification for money roles
//   PUT  /verification                 send or edit it
//   POST /documents                    upload a private document (ID photo, selfie, evidence)
//   GET  /documents/:id                one of my own documents
//   GET  /groups/:id                   the group's money screen
//   POST /groups/:id/finance-request   officiating admin: turn on payments
//   POST /groups/:id/roles             officiating admin: propose treasurer and signatories
//   POST /groups/:id/items             officiating admin: harambee, chama or bill split
//   POST /groups/:id/withdrawals       treasurer: a withdrawal or send
//   POST /groups/:id/disputes          anyone in the group
//   POST /groups/:id/history-requests  a later member asking for older history
//   GET  /groups/:id/statement         treasurer: the group's statement (PDF) to share in the group
//   POST /groups/:id/statement/email   treasurer: email it (PIN)
//   POST /groups/:id/lead/step-down      officiating admin → acting admin
//   POST /groups/:id/handover            admin in charge: { to } another group admin
//   POST /groups/:id/handover/respond    group admins: { accept }
//   POST /groups/:id/lead/exit           admin in charge asks to leave: { reason, documents }
//   POST /groups/:id/roles/step-down     treasurer or signatory: { reason, documents, leaveGroup }
//   POST /groups/:id/roles/remove        admin in charge: { user, reason, documents, leaveGroup }
//   POST /disputes/:id/respond           the people involved add their side: { text, documents }
//   GET  /departures                     groups I left recently (72 hours to raise a dispute)
//   POST /votes/:id/respond            allow | disallow | cancel
//   POST /items/:id/accept             chama members
//   POST /items/:id/contribute         members with payments on
//   POST /items/:id/terminate          officiating admin
//   POST /withdrawals/:id/decide       approvers: approve | reject
//   POST /history-requests/:id/decide  officiating admin

const router = Router();
const keyOf = (req) => req.get('Idempotency-Key') || req.body?.idempotencyKey || undefined;
const limit = (n, message) => rateLimit({ windowMs: 60_000, limit: n, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => req.userId, message: { message } });
const moneyLimit = limit(20, 'Too many payment requests. Wait a minute.');
const uploadLimit = limit(15, 'Too many uploads. Wait a minute.');
const disputeLimit = limit(3, 'Too many disputes. Wait a minute.');

router.get('/options', (_req, res) => res.json({ counties: COUNTIES, groupTypes: GROUP_TYPES, terminationReasons: TERMINATION_REASONS, disputeTypes: DISPUTE_TYPES }));
router.get('/active', handle(async (req, res) => res.json({ active: await activeCounts(req.userId) })));
router.get('/verification', handle(async (req, res) => res.json({ verification: await myVerification(req.userId) })));
router.put('/verification', moneyLimit, handle(async (req, res) => res.json({ verification: await submitVerification(req.userId, req.body || {}) })));

router.post(
  '/documents',
  uploadLimit,
  docUpload,
  handle(async (req, res) => res.status(201).json({ document: await saveDoc(req.userId, String(req.body?.purpose || ''), req.file) }))
);
router.get(
  '/documents/:id',
  handle(async (req, res) => {
    const file = await readDoc(req.params.id);
    if (String(file.doc.owner) !== String(req.userId)) throw new HttpError(404, 'Document not found');
    sendDoc(res, file);
  })
);

router.get('/groups/:id', handle(async (req, res) => res.json({ finance: await financeView(await groupFor(req.params.id, req.userId), req.userId) })));
router.post('/groups/:id/finance-request', moneyLimit, handle(async (req, res) => res.status(201).json({ finance: await requestFinance(req.userId, req.params.id, req.body || {}) })));
router.post('/groups/:id/roles', moneyLimit, handle(async (req, res) => res.status(201).json({ finance: await proposeRoles(req.userId, req.params.id, req.body || {}) })));
router.post(
  '/groups/:id/items',
  moneyLimit,
  handle(async (req, res) => {
    const item = await createItem(req.userId, req.params.id, req.body || {});
    res.status(201).json({ item: { id: String(item._id) } });
  })
);
router.post(
  '/groups/:id/withdrawals',
  moneyLimit,
  handle(async (req, res) => {
    const w = await requestWithdrawal(req.userId, req.params.id, { ...req.body, key: keyOf(req) });
    res.status(201).json({ withdrawal: { id: String(w._id), status: w.status } });
  })
);
router.post(
  '/groups/:id/disputes',
  disputeLimit,
  handle(async (req, res) => {
    const d = await raiseDispute(req.userId, req.params.id, req.body || {});
    res.status(201).json({ dispute: { id: String(d._id) } });
  })
);
router.post('/groups/:id/history-requests', moneyLimit, handle(async (req, res) => (await requestHistory(req.userId, req.params.id, req.body || {}), res.status(201).json({ ok: true }))));

router.get('/groups/:id/statement', moneyLimit, handle(async (req, res) => sendPdf(res, await groupStatement(req.userId, await groupFor(req.params.id, req.userId), req.query))));
router.post(
  '/groups/:id/statement/email',
  moneyLimit,
  handle(async (req, res) => {
    const conv = await groupFor(req.params.id, req.userId);
    await checkPin(await requireWallet(req.userId, { withPin: true }), req.body?.pin);
    res.json({ ok: true, sentTo: await emailStatement(await groupStatement(req.userId, conv, req.body || {}), req.body?.email) });
  })
);

router.post('/groups/:id/lead/step-down', moneyLimit, handle(async (req, res) => (await stepDownToActing(req.userId, req.params.id), res.json({ ok: true }))));
router.post('/groups/:id/handover', moneyLimit, handle(async (req, res) => (await proposeHandover(req.userId, req.params.id, req.body || {}), res.status(201).json({ ok: true }))));
router.post('/groups/:id/handover/respond', moneyLimit, handle(async (req, res) => (await respondHandover(req.userId, req.params.id, { accept: req.body?.accept === true }), res.json({ ok: true }))));
router.post('/groups/:id/lead/exit', disputeLimit, handle(async (req, res) => (await requestLeadExit(req.userId, req.params.id, req.body || {}), res.status(201).json({ ok: true }))));
router.post('/groups/:id/roles/step-down', disputeLimit, handle(async (req, res) => (await requestRoleExit(req.userId, req.params.id, req.body || {}), res.status(201).json({ ok: true }))));
router.post('/groups/:id/roles/remove', disputeLimit, handle(async (req, res) => (await requestRoleRemoval(req.userId, req.params.id, req.body || {}), res.status(201).json({ ok: true }))));
router.post('/disputes/:id/respond', disputeLimit, handle(async (req, res) => (await respondToDispute(req.userId, req.params.id, req.body || {}), res.json({ ok: true }))));
router.get('/departures', handle(async (req, res) => res.json({ departures: await myDepartures(req.userId) })));

router.post('/votes/:id/respond', moneyLimit, handle(async (req, res) => res.json(await respondVote(req.userId, req.params.id, req.body?.response))));
router.post('/items/:id/accept', moneyLimit, handle(async (req, res) => (await acceptChama(req.userId, req.params.id), res.json({ ok: true }))));
router.post('/items/:id/contribute', moneyLimit, handle(async (req, res) => res.status(201).json(await contribute(req.userId, req.params.id, { ...req.body, key: keyOf(req) }))));
router.post('/items/:id/terminate', moneyLimit, handle(async (req, res) => (await terminateItem(req.userId, req.params.id, req.body || {}), res.json({ ok: true }))));
router.post(
  '/withdrawals/:id/decide',
  moneyLimit,
  handle(async (req, res) => (await decideWithdrawal(req.userId, req.params.id, { ...req.body, device: req.get('User-Agent') }), res.json({ ok: true })))
);
router.post('/history-requests/:id/decide', moneyLimit, handle(async (req, res) => (await decideHistory(req.userId, req.params.id, { approve: req.body?.approve === true }), res.json({ ok: true }))));

export default router;
