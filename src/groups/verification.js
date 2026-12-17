import { HttpError } from '../middleware/errors.js';
import { emitToUser } from '../realtime.js';
import { idHash, walletOf } from '../money/service.js';
import { Wallet } from '../money/models.js';
import { ownDocs } from './docs.js';
import { RoleVerification } from './models.js';

// ID verification for group money roles (WAL-03, input table 12.2). A personal wallet only needs
// a name and date of birth; an officiating admin, treasurer or signatory must also send their ID
// (photos of both sides and a selfie) and be approved by the platform team, even if payments are
// already on. Group members who only contribute never need this.

export const COUNTIES = [
  'Baringo', 'Bomet', 'Bungoma', 'Busia', 'Elgeyo-Marakwet', 'Embu', 'Garissa', 'Homa Bay', 'Isiolo', 'Kajiado', 'Kakamega', 'Kericho',
  'Kiambu', 'Kilifi', 'Kirinyaga', 'Kisii', 'Kisumu', 'Kitui', 'Kwale', 'Laikipia', 'Lamu', 'Machakos', 'Makueni', 'Mandera', 'Marsabit',
  'Meru', 'Migori', 'Mombasa', "Murang'a", 'Nairobi', 'Nakuru', 'Nandi', 'Narok', 'Nyamira', 'Nyandarua', 'Nyeri', 'Samburu', 'Siaya',
  'Taita-Taveta', 'Tana River', 'Tharaka-Nithi', 'Trans Nzoia', 'Turkana', 'Uasin Gishu', 'Vihiga', 'Wajir', 'West Pokot',
];
export const ADMIN_AGREEMENT_VERSION = '1.0';
export const VERIFICATION_UPDATE = 'verification:update';

export function verificationView(v) {
  if (!v) return { status: 'none' };
  return {
    status: v.status,
    fullName: v.fullName,
    idType: v.idType,
    idLast: v.idLast,
    permitNumber: v.permitNumber || '',
    dateOfBirth: v.dateOfBirth,
    county: v.county,
    town: v.town,
    kraPin: v.kraPin || '',
    pep: v.pep,
    pepDetails: v.pepDetails || '',
    documents: { idFront: !!v.documents?.idFront, idBack: !!v.documents?.idBack, selfie: !!v.documents?.selfie },
    submittedAt: v.submittedAt,
    reviewedAt: v.reviewedAt || null,
    reviewNote: v.status === 'rejected' || v.status === 'needs_info' ? v.reviewNote || '' : '',
  };
}

/** Set by finance.js (no circular import): tells groups whose admin in charge just got verified. */
export const verificationHooks = { approved: null };

export const isVerified = async (userId) => !!(await RoleVerification.exists({ user: userId, status: 'approved' }));

export async function verifiedSet(userIds) {
  const list = await RoleVerification.find({ user: { $in: userIds }, status: 'approved' }, 'user').lean();
  return new Set(list.map((v) => String(v.user)));
}

export async function myVerification(userId) {
  return verificationView(await RoleVerification.findOne({ user: userId }).lean());
}

/**
 * Sends (or edits and re-sends) the verification. Fields left out keep their saved value, so a
 * person can change only what's wrong. Any change goes back to the platform team.
 */
export async function submitVerification(userId, b) {
  const wallet = await walletOf(userId);
  if (!wallet) throw new HttpError(403, 'Turn on payments first', undefined, 'not_opted_in');
  const old = await RoleVerification.findOne({ user: userId }).select('+idNumber');
  const pick = (k) => (b[k] !== undefined ? b[k] : old?.[k]);

  const fullName = String(pick('fullName') ?? wallet.fullName ?? '').trim().replace(/\s+/g, ' ');
  if (fullName.length < 2 || fullName.length > 80 || fullName.split(' ').length < 2 || !/^[\p{L}][\p{L} .'-]*$/u.test(fullName)) throw new HttpError(400, 'Enter your full legal name as on your ID');
  const idType = pick('idType') === 'passport' ? 'passport' : 'national_id';
  const idNumber = String(b.idNumber !== undefined && b.idNumber !== '' ? b.idNumber : old?.idNumber || '').trim().toUpperCase().replace(/\s+/g, '');
  if (idType === 'national_id' ? !/^\d{7,9}$/.test(idNumber) : !/^[A-Z0-9]{6,12}$/.test(idNumber)) {
    throw new HttpError(400, idType === 'national_id' ? 'A Kenyan ID number has 7 to 9 digits' : 'A passport number has 6 to 12 letters or digits');
  }
  const permitNumber = String(pick('permitNumber') || '').trim().slice(0, 30);
  if (idType === 'passport' && !permitNumber) throw new HttpError(400, 'With a passport, also give your residence or work permit number');
  const dob = new Date(pick('dateOfBirth') ?? wallet.dateOfBirth);
  const eighteen = new Date(dob);
  eighteen.setFullYear(eighteen.getFullYear() + 18);
  if (Number.isNaN(+dob) || dob.getFullYear() < 1900) throw new HttpError(400, 'Enter your date of birth');
  if (eighteen > new Date()) throw new HttpError(400, 'You must be 18 or over');
  const county = String(pick('county') || '');
  if (!COUNTIES.includes(county)) throw new HttpError(400, 'Choose your county');
  const town = String(pick('town') || '').trim();
  if (town.length < 2 || town.length > 60) throw new HttpError(400, 'Enter your town');
  const kraPin = String(pick('kraPin') || '').trim().toUpperCase();
  if (kraPin && !/^[A-Z]\d{9}[A-Z]$/.test(kraPin)) throw new HttpError(400, 'A KRA PIN looks like A000000000A');
  const pep = pick('pep');
  if (typeof pep !== 'boolean') throw new HttpError(400, 'Answer the politically exposed person question');
  const pepDetails = String(pick('pepDetails') || '').trim().slice(0, 300);
  if (pep && pepDetails.length < 5) throw new HttpError(400, 'Tell us your public role (politically exposed person)');

  const docs = { ...(old?.documents?.toObject?.() || {}) };
  for (const [field, purpose] of [['idFront', 'id_front'], ['idBack', 'id_back'], ['selfie', 'selfie']]) {
    if (b.documents?.[field]) docs[field] = (await ownDocs(userId, [b.documents[field]], purpose))[0];
    if (!docs[field]) throw new HttpError(400, field === 'selfie' ? 'Add a selfie' : `Add a photo of the ${field === 'idFront' ? 'front' : 'back'} of your ID`);
  }
  const typedName = String(b.typedName || '').trim().replace(/\s+/g, ' ');
  if (b.consent !== true || typedName.toLowerCase() !== fullName.toLowerCase()) throw new HttpError(400, 'Tick the box and type your full name exactly as above to sign');

  // One ID per person across ChatApp.
  const hash = idHash(idType, idNumber);
  if (await Wallet.exists({ idHash: hash, user: { $ne: userId } })) throw new HttpError(409, 'This ID number is already used by another account');

  const at = new Date();
  const set = {
    status: 'submitted',
    fullName,
    idType,
    idNumber,
    idLast: idNumber.slice(-3),
    permitNumber: permitNumber || undefined,
    dateOfBirth: dob,
    county,
    town,
    kraPin: kraPin || undefined,
    pep,
    pepDetails: pep ? pepDetails : undefined,
    documents: docs,
    consent: { typedName, version: ADMIN_AGREEMENT_VERSION, at },
    submittedAt: at,
    reviewNote: undefined,
  };
  await RoleVerification.updateOne({ user: userId }, { $set: set, $unset: { reviewedBy: 1, reviewedAt: 1 } }, { upsert: true });
  emitToUser(userId, VERIFICATION_UPDATE, {});
  return myVerification(userId);
}

/** Platform decision. Approval also updates the wallet's name and date of birth to the verified ones. */
export async function reviewVerification(staffId, userId, { decision, note }) {
  const v = await RoleVerification.findOne({ user: userId }).select('+idNumber');
  if (!v) throw new HttpError(404, 'No verification for this person');
  if (v.status !== 'submitted') throw new HttpError(409, 'Only a verification waiting for review can be decided');
  const status = { approve: 'approved', reject: 'rejected', more_info: 'needs_info' }[decision];
  if (!status) throw new HttpError(400, 'Choose approve, reject or ask for more information');
  if (status !== 'approved' && String(note || '').trim().length < 5) throw new HttpError(400, 'Give the person a reason (at least 5 characters)');
  await RoleVerification.updateOne({ _id: v._id }, { $set: { status, reviewedBy: staffId, reviewedAt: new Date(), reviewNote: String(note || '').trim().slice(0, 300) || undefined } });
  if (status === 'approved') {
    await Wallet.updateOne({ user: userId }, { $set: { fullName: v.fullName, dateOfBirth: v.dateOfBirth, idType: v.idType, idHash: idHash(v.idType, v.idNumber), idLast: v.idLast } }).catch((e) => {
      if (e.code !== 11000) throw e;
    });
  }
  emitToUser(userId, VERIFICATION_UPDATE, {});
  if (status === 'approved') await verificationHooks.approved?.(userId).catch((e) => console.error('[verification] hook', e.message));
  return v;
}
