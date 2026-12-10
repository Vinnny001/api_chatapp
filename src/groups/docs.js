import crypto from 'node:crypto';
import multer from 'multer';
import { config } from '#shared';
import { HttpError } from '../middleware/errors.js';
import { SecureDoc } from './models.js';

// Private documents (ID photos, selfies, registration papers, dispute evidence): encrypted with
// AES-256-GCM before they reach the database, never given a public link (PRV-04, spec 16).
// The key comes from DOCS_ENCRYPTION_KEY (64 hex characters), or is derived from JWT_SECRET.

const MB = 1024 * 1024;
const LIMITS = { id_front: 5 * MB, id_back: 5 * MB, selfie: 5 * MB, registration: 10 * MB, dispute: 10 * MB, withdrawal: 10 * MB };
export const DOC_PURPOSES = Object.keys(LIMITS);
const TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);

let key;
function docKey() {
  if (key) return key;
  const hex = (process.env.DOCS_ENCRYPTION_KEY || '').trim();
  key = /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, 'hex') : Buffer.from(crypto.hkdfSync('sha256', config.jwtSecret, 'chatapp-docs', 'secure-docs-v1', 32));
  return key;
}

/** Looks at the first bytes: the file must really be a JPG, PNG, WebP or PDF. */
function sniff(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return null;
}

export const docUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * MB, files: 1 } }).single('file');

export async function saveDoc(userId, purpose, file) {
  if (!DOC_PURPOSES.includes(purpose)) throw new HttpError(400, 'Unknown document type');
  if (!file?.buffer?.length) throw new HttpError(400, 'Choose a file');
  const mime = sniff(file.buffer);
  if (!mime || !TYPES.has(mime)) throw new HttpError(400, 'Use a JPG, PNG or PDF file');
  if (purpose === 'selfie' && mime === 'application/pdf') throw new HttpError(400, 'The selfie must be a photo');
  if (file.size > LIMITS[purpose]) throw new HttpError(413, `Too large: up to ${LIMITS[purpose] / MB} MB`);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', docKey(), iv);
  const data = Buffer.concat([c.update(file.buffer), c.final()]);
  const doc = await SecureDoc.create({ owner: userId, purpose, name: String(file.originalname || purpose).slice(0, 200), mime, size: file.size, iv, tag: c.getAuthTag(), data });
  return { id: String(doc._id), purpose, name: doc.name, mime, size: doc.size };
}

/** The decrypted file (callers check who may see it). */
export async function readDoc(id) {
  const doc = await SecureDoc.findById(id).select('+data');
  if (!doc) throw new HttpError(404, 'Document not found');
  const d = crypto.createDecipheriv('aes-256-gcm', docKey(), doc.iv);
  d.setAuthTag(doc.tag);
  return { doc, data: Buffer.concat([d.update(doc.data), d.final()]) };
}

export function sendDoc(res, { doc, data }) {
  res.setHeader('Content-Type', doc.mime);
  res.setHeader('Content-Length', String(data.length));
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(doc.name || 'document')}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
  res.end(data);
}

/** Documents someone may attach: only their own. */
export async function ownDocs(userId, ids, purpose) {
  const list = [...new Set((ids || []).filter(Boolean).map(String))];
  if (!list.length) return [];
  const n = await SecureDoc.countDocuments({ _id: { $in: list }, owner: userId, ...(purpose && { purpose }) });
  if (n !== list.length) throw new HttpError(400, 'Upload the document again');
  return list;
}
