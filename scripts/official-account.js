// Creates (or resets) the ChatApp team's own account: shown to people with an official badge,
// used to talk to members and run polls in groups with a dispute. Staff can also send as it from
// the admin page.
//
//   node scripts/official-account.js --email team@example.com [--yes]
//
// Without --yes it only shows what it would do. With --yes it writes to the database in MONGO_URI
// (api/.env) and prints a new random password ONCE. Running it again resets the password.
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { config, User } from '#shared';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};
const email = String(arg('email', 'team@chatapp.invalid')).toLowerCase();
const phone = arg('phone', '+000000000'); // not a real number: nobody else can register it
const write = process.argv.includes('--yes');

await mongoose.connect(config.mongoUri);
const db = mongoose.connection.db.databaseName;
const existing = await User.findOne({ $or: [{ official: true }, { email }, { username: 'chatapp' }] }).lean();
console.log(`Database: ${db}`);
console.log(existing ? `Existing account found (${existing.email}): it will be updated and get a new password.` : 'No ChatApp account yet: it will be created.');
if (!write) {
  console.log('Dry run. Add --yes to write.');
  await mongoose.disconnect();
  process.exit(0);
}
// Readable but strong: 4 groups of 5 (no look-alike characters).
const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
const password = [0, 1, 2, 3].map(() => [...crypto.randomBytes(5)].map((b) => chars[b % chars.length]).join('')).join('-');
const fields = {
  name: 'ChatApp',
  username: 'chatapp', // reserved: nobody else can take it
  email,
  phone,
  passwordHash: await bcrypt.hash(password, 10),
  emailVerified: true,
  official: true,
  about: 'The ChatApp team. We only message you about your account, payments or a dispute.',
  sessionsValidAfter: new Date(), // a reset signs out any older sessions
};
if (existing) await User.updateOne({ _id: existing._id }, { $set: fields });
else await User.create(fields);
console.log('\nChatApp account ready. Sign in with:');
console.log(`  Email:    ${email}`);
console.log(`  Password: ${password}`);
console.log('\nKeep it safe; run this again to reset it.');
await mongoose.disconnect();
