import { sendEmail } from './email.js';
import { HttpError } from './middleware/errors.js';

// Statements by email, through the app's Brevo sender (email.js: BREVO_API_KEY, BREVO_SENDER_EMAIL).
// Unlike sign-in codes, a statement that can't be sent is an error the person sees (nothing is
// only logged). MAIL_MOCK=1 sends nothing and keeps the last messages in memory (tests).

export const sentMail = []; // MAIL_MOCK only

export const validEmail = (v) => {
  const e = String(v || '').trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/.test(e)) throw new HttpError(400, 'Enter a valid email address');
  return e;
};

/** One email with attachments [{ filename, content: Buffer }]. */
export async function sendMail({ to, subject, text, html, attachments = [] }) {
  if (process.env.MAIL_MOCK === '1') {
    sentMail.push({ to, subject, text, attachments: attachments.map((a) => ({ filename: a.filename, size: a.content.length, head: a.content.subarray(0, 5).toString() })) });
    if (sentMail.length > 50) sentMail.shift();
    return;
  }
  if (!process.env.BREVO_API_KEY) throw new HttpError(503, 'Email isn’t set up on the server yet. Send it to your chat instead.');
  try {
    await sendEmail({ to, subject, text, html, attachments });
  } catch (e) {
    console.error('[mail]', e.message);
    throw new HttpError(502, 'The email couldn’t be sent. Try again later.');
  }
}
