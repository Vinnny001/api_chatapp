import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

// Group finance (Changa spec sections 6 to 13). Everything about a group's money lives here, next
// to the chat (Conversation) it belongs to. The chat itself stays end-to-end encrypted; these
// records are readable by the server on purpose (PRV-02).

/**
 * Identity documents (ID front/back, selfie, registration papers, dispute evidence). Never a
 * public URL: stored encrypted (AES-256-GCM) and only shown to the owner and platform staff,
 * every staff view logged (PRV-04, PRV-05).
 */
const secureDocSchema = new mongoose.Schema(
  {
    owner: { type: ObjectId, ref: 'User', required: true, index: true },
    purpose: { type: String, required: true }, // id_front | id_back | selfie | registration | dispute | withdrawal
    name: { type: String, maxlength: 200 },
    mime: { type: String, required: true },
    size: { type: Number, required: true },
    iv: { type: Buffer, required: true },
    tag: { type: Buffer, required: true },
    data: { type: Buffer, required: true, select: false },
  },
  { timestamps: true }
);

/**
 * A person's ID verification for group money roles (officiating admin, treasurer, signatory):
 * WAL-03 and input table 12.2. One per person, reused in every group. They can edit it; an edit
 * after approval goes back to review (their financial powers pause until it's approved again).
 */
const roleVerificationSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true, unique: true },
    status: { type: String, enum: ['submitted', 'approved', 'rejected', 'needs_info'], required: true },
    fullName: { type: String, required: true, maxlength: 80 },
    idType: { type: String, enum: ['national_id', 'passport'], required: true },
    idNumber: { type: String, required: true, select: false }, // staff compare it with the photo
    idLast: String,
    permitNumber: String, // foreign nationals: residence or work permit
    dateOfBirth: { type: Date, required: true },
    county: { type: String, required: true },
    town: { type: String, required: true, maxlength: 60 },
    kraPin: String,
    pep: { type: Boolean, required: true }, // politically exposed person
    pepDetails: { type: String, maxlength: 300 },
    documents: {
      _id: false,
      idFront: { type: ObjectId, ref: 'SecureDoc' },
      idBack: { type: ObjectId, ref: 'SecureDoc' },
      selfie: { type: ObjectId, ref: 'SecureDoc' },
    },
    consent: { _id: false, typedName: String, version: String, at: Date },
    submittedAt: Date,
    reviewedBy: { type: ObjectId, ref: 'User' },
    reviewedAt: Date,
    reviewNote: { type: String, maxlength: 300 }, // reason shown to the person (reject / more info)
  },
  { timestamps: true }
);

const destinationSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ['mpesa'], default: 'mpesa' }, // (till, paybill and bank: later)
    phone: { type: String, required: true },
    accountName: { type: String, required: true, maxlength: 80 },
    label: { type: String, maxlength: 60 },
    addedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

/**
 * A group's finance state (spec 18: Group finance):
 *   off → member_vote → platform_review → active_locked → (roles approved) active
 * "Paused" isn't stored: it's worked out from the member count, open votes and open disputes.
 */
const groupFinanceSchema = new mongoose.Schema(
  {
    conversation: { type: ObjectId, ref: 'Conversation', required: true, unique: true },
    officiatingAdmin: { type: ObjectId, ref: 'User' },
    state: { type: String, enum: ['off', 'member_vote', 'platform_review', 'active_locked', 'active'], default: 'off' },
    // The activation request (12.3) and the group details from 12.2.
    request: {
      type: {
        _id: false,
        groupType: String,
        purpose: String,
        sourceOfFunds: String,
        registrationDoc: { type: ObjectId, ref: 'SecureDoc' },
        signatories: Number, // including the officiating admin
        threshold: Number, // 0.51 … 0.9: role votes need more than this share of eligible members
        statement: String,
        agreement: { _id: false, typedName: String, version: String, at: Date },
        submittedAt: Date,
        vote: { type: ObjectId, ref: 'GroupVote' },
      },
      default: undefined,
    },
    destinations: { type: [destinationSchema], default: [] }, // registered at activation (MNY-04)
    review: { type: { _id: false, by: ObjectId, at: Date, decision: String, note: String }, default: undefined },
    rolesState: { type: String, enum: ['none', 'voting', 'done'], default: 'none' },
    treasurer: { type: ObjectId, ref: 'User', default: null },
    signatories: { type: [ObjectId], default: [] }, // approved, not counting the officiating admin
    proposal: {
      type: { _id: false, treasurer: ObjectId, signatories: [ObjectId], reason: String, at: Date, votes: [ObjectId] },
      default: undefined,
    },
    historyStartedAt: Date, // when finance first became active (HIS-01)
    // The admin in charge (officiatingAdmin) is 'acting' until payments are approved, then
    // 'officiating'. An officiating admin can step down to acting, then hand over.
    leadTitle: { type: String, enum: ['acting', 'officiating'], default: undefined },
    // Handing the lead to another group admin: every other group admin (the new one included) accepts.
    handover: { type: { _id: false, to: ObjectId, by: ObjectId, at: Date, accepted: [ObjectId], expiresAt: Date }, default: undefined },
    lastWithdrawalAt: Date, // the interval between requests (MNY-07)
  },
  { timestamps: true }
);

/** A vote (spec 10). Eligible voters are fixed when it opens (VOT-01). */
const groupVoteSchema = new mongoose.Schema(
  {
    conversation: { type: ObjectId, ref: 'Conversation', required: true, index: true },
    type: { type: String, enum: ['activation', 'role', 'dispute'], required: true },
    // role: { user, role: treasurer | signatory }; dispute: { dispute, action }
    subject: { type: mongoose.Schema.Types.Mixed, default: undefined },
    title: String,
    threshold: { type: Number, required: true }, // passes when allows / eligible > threshold
    eligible: { type: [ObjectId], required: true },
    responses: { type: [{ _id: false, user: ObjectId, response: { type: String, enum: ['allow', 'disallow'] }, at: Date }], default: [] },
    opensAt: { type: Date, default: Date.now },
    closesAt: { type: Date, required: true },
    status: { type: String, enum: ['open', 'passed', 'failed', 'expired', 'cancelled'], default: 'open', index: true },
    result: { type: { _id: false, allow: Number, disallow: Number, eligible: Number, percent: Number, at: Date }, default: undefined },
  },
  { timestamps: true }
);

/**
 * A contribution item (spec 7): a harambee, chama or bill split. Its money sits in the ledger
 * account item:<id> (the group pot is the sum of its items).
 */
const groupItemSchema = new mongoose.Schema(
  {
    conversation: { type: ObjectId, ref: 'Conversation', required: true, index: true },
    // wallet: the group wallet, one per group (members send to it any time payments are on)
    type: { type: String, enum: ['harambee', 'chama', 'bill', 'wallet'], required: true },
    // chama: pending (waiting for every member to accept) → active
    status: { type: String, enum: ['pending', 'active', 'completed', 'terminated'], default: 'active', index: true },
    title: { type: String, required: true, maxlength: 50 },
    createdBy: { type: ObjectId, ref: 'User', required: true },
    // harambee
    purpose: String,
    target: Number,
    deadline: Date,
    // Where the money goes (harambee and bill split), shown to everyone who pays:
    //   wallet: the group wallet · member: a member's ChatApp wallet · destination: a registered M-Pesa number
    beneficiary: { type: { _id: false, kind: String, user: ObjectId, destination: ObjectId, name: String }, default: undefined },
    // Move it there automatically once complete (group wallet or a member's wallet only). Otherwise
    // the treasurer pays it out (admin + signatories approve), or moves it to the group wallet
    // (treasurer and the admin in charge agree; signatories aren't needed, the money stays in the group).
    autoTransfer: { type: Boolean, default: undefined },
    transfer: { type: { _id: false, status: String, at: Date, amount: Number, txn: ObjectId, note: String }, default: undefined }, // waiting | done | failed
    mode: { type: String, enum: ['all_or_nothing', 'keep'], default: undefined },
    // chama
    amount: Number, // per member per round
    frequency: { type: String, enum: ['weekly', 'monthly'], default: undefined },
    members: { type: [ObjectId], default: undefined }, // in payout order once started
    accepted: { type: [ObjectId], default: undefined },
    orderMethod: { type: String, enum: ['fixed', 'random'], default: undefined },
    drawSeed: String, // the recorded random draw
    startDate: Date,
    round: { type: Number, default: undefined }, // 0-based current round
    // bill split
    total: Number,
    share: Number, // each participant's share (rounded up)
    rounding: Number, // shares × participants − total
    participants: { type: [ObjectId], default: undefined },
    // running totals
    raised: { type: Number, default: 0 },
    // bill: unpaid shares of people who left, open to anyone in the group
    openBalance: { type: Number, default: undefined },
    contributors: { type: Number, default: 0 },
    // termination (spec 7.3)
    termination: {
      type: { _id: false, by: ObjectId, at: Date, reason: String, explanation: String, held: Number },
      default: undefined,
    },
    refund: { type: { _id: false, status: String, after: Date, done: Number }, default: undefined }, // notice → processing → done | held
    completedAt: Date,
  },
  { timestamps: true }
);

groupItemSchema.index({ conversation: 1 }, { unique: true, partialFilterExpression: { type: 'wallet' }, name: 'one_wallet_per_group' });

const contributionSchema = new mongoose.Schema(
  {
    item: { type: ObjectId, ref: 'GroupItem', required: true, index: true },
    conversation: { type: ObjectId, ref: 'Conversation', required: true },
    user: { type: ObjectId, ref: 'User', required: true },
    amount: { type: Number, required: true },
    source: { type: String, enum: ['wallet', 'mpesa'], required: true },
    visibility: { type: String, enum: ['public', 'admin_only', 'anonymous'], default: 'public' },
    round: Number, // chama
    shared: { type: Boolean, default: undefined }, // bill: paid towards the shared balance (not a share)
    status: { type: String, enum: ['pending', 'completed', 'failed', 'refunded'], required: true },
    txn: { type: ObjectId, ref: 'MoneyTxn' },
    receipt: String,
  },
  { timestamps: true }
);
contributionSchema.index({ conversation: 1, createdAt: -1 });
contributionSchema.index({ item: 1, user: 1, round: 1 });

/** A withdrawal or send from the pot (spec 9.2). */
const groupWithdrawalSchema = new mongoose.Schema(
  {
    conversation: { type: ObjectId, ref: 'Conversation', required: true, index: true },
    item: { type: ObjectId, ref: 'GroupItem', required: true },
    requestedBy: { type: ObjectId, ref: 'User', required: true },
    amount: { type: Number, required: true },
    fee: { type: Number, default: 0 }, // ChatApp's commission when money leaves ChatApp
    destination: {
      _id: false,
      kind: { type: String, enum: ['member', 'mpesa', 'wallet'], required: true }, // wallet: moved into the group wallet
      user: ObjectId,
      phone: String,
      name: String,
      registered: Boolean, // false: a new number (extra delay, MNY-04)
    },
    reason: { type: String, required: true },
    document: { type: ObjectId, ref: 'SecureDoc' },
    approvers: { type: [ObjectId], required: true }, // who must approve (admin + signatories; for a move to the group wallet, the treasurer or the admin in charge)
    approvals: { type: [{ _id: false, user: ObjectId, decision: String, at: Date, device: String }], default: [] },
    // requested → approved → (waiting: new number delay) → executing → done; rejected | expired | failed
    status: { type: String, enum: ['requested', 'waiting', 'executing', 'done', 'rejected', 'expired', 'failed'], default: 'requested', index: true },
    executeAfter: Date,
    expiresAt: { type: Date, required: true },
    txn: { type: ObjectId, ref: 'MoneyTxn' },
    resultNote: String,
    idempotencyKey: String,
  },
  { timestamps: true }
);
groupWithdrawalSchema.index({ requestedBy: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });

/** A dispute (spec 11). Raising one freezes withdrawals for the group. */
const groupDisputeSchema = new mongoose.Schema(
  {
    conversation: { type: ObjectId, ref: 'Conversation', required: true, index: true },
    raisedBy: { type: ObjectId, ref: 'User', required: true, index: true },
    // role_exit / role_removal / admin_exit / member_removal are opened by the system (see membership.js)
    type: { type: String, enum: ['change_admin', 'change_roles', 'misuse', 'wrong_withdrawal', 'termination', 'other', 'role_exit', 'role_removal', 'admin_exit', 'member_removal'], required: true },
    // who it's about: { user, role (treasurer | signatory | lead), by (who asked), leaveGroup }
    subject: { type: { _id: false, user: ObjectId, role: String, by: ObjectId, leaveGroup: Boolean }, default: undefined },
    // statements from the people involved (the remaining admin, the person removed...)
    responses: { type: [{ _id: false, user: ObjectId, text: String, documents: [ObjectId], at: Date }], default: [] },
    dueAt: Date, // dropped if not decided by then (member_removal: 5 days)
    item: { type: ObjectId, ref: 'GroupItem' },
    withdrawal: { type: ObjectId, ref: 'GroupWithdrawal' },
    description: { type: String, required: true },
    requestedOutcome: String,
    documents: { type: [ObjectId], default: [] },
    status: { type: String, enum: ['open', 'needs_info', 'member_vote', 'resolved', 'dismissed'], default: 'open', index: true },
    resolution: { type: { _id: false, outcome: String, note: String, action: mongoose.Schema.Types.Mixed, by: ObjectId, at: Date }, default: undefined },
    vote: { type: ObjectId, ref: 'GroupVote' },
  },
  { timestamps: true }
);

/** A later member asking to see the group's earlier money history (spec 13). */
/**
 * Someone who left a group with payments, or was removed. For 72 hours after leaving they can
 * still raise a dispute about the group's money; a removal opens one automatically.
 */
const groupDepartureSchema = new mongoose.Schema(
  {
    conversation: { type: ObjectId, ref: 'Conversation', required: true },
    user: { type: ObjectId, ref: 'User', required: true },
    kind: { type: String, enum: ['left', 'removed'], required: true },
    by: { type: ObjectId, ref: 'User' },
    note: { type: String, maxlength: 300 },
    disputeUntil: Date,
    dispute: { type: ObjectId, ref: 'GroupDispute' },
  },
  { timestamps: true }
);
groupDepartureSchema.index({ user: 1, createdAt: -1 });
groupDepartureSchema.index({ conversation: 1, user: 1 });

const historyRequestSchema = new mongoose.Schema(
  {
    conversation: { type: ObjectId, ref: 'Conversation', required: true },
    user: { type: ObjectId, ref: 'User', required: true },
    reason: { type: String, maxlength: 200 },
    status: { type: String, enum: ['pending', 'approved', 'denied'], default: 'pending' },
    decidedBy: ObjectId,
    decidedAt: Date,
  },
  { timestamps: true }
);
historyRequestSchema.index({ conversation: 1, user: 1 });

const model = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);
export const SecureDoc = model('SecureDoc', secureDocSchema);
export const RoleVerification = model('RoleVerification', roleVerificationSchema);
export const GroupFinance = model('GroupFinance', groupFinanceSchema);
export const GroupVote = model('GroupVote', groupVoteSchema);
export const GroupItem = model('GroupItem', groupItemSchema);
export const Contribution = model('Contribution', contributionSchema);
export const GroupWithdrawal = model('GroupWithdrawal', groupWithdrawalSchema);
export const GroupDispute = model('GroupDispute', groupDisputeSchema);
export const HistoryRequest = model('HistoryRequest', historyRequestSchema);
export const GroupDeparture = model('GroupDeparture', groupDepartureSchema);
