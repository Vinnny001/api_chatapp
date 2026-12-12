// The three documents a person accepts to turn on payments (LEG-01..06), served by type and
// version so they can change without an app release. DRAFTS from the product spec's Appendix A:
// a lawyer must review and approve them before launch. Changing one materially means a new
// version, and people are asked to accept it again (WAL-07, LEG-05).

const EFFECTIVE = '2026-12-10';

export const LEGAL = {
  tos: {
    type: 'tos',
    title: 'Terms of Service',
    version: '1.0',
    effectiveAt: EFFECTIVE,
    sections: [
      ['1. What ChatApp is', 'ChatApp is a chat app with optional payment features. Chatting works without payments.'],
      ['2. Who can use it', 'You must be 18 or over and have a Kenyan phone number to use payments. One account per person.'],
      ['3. Your account', 'Keep your PIN and phone safe. You are responsible for activity on your account. Tell us at once if your phone is lost or stolen.'],
      ['4. Messaging', 'Chats are end-to-end encrypted. Do not use ChatApp for unlawful, abusive or misleading content.'],
      ['5. Acceptable use', 'No fraud, fake fundraisers, money laundering or attempts to get around our rules and limits.'],
      ['6. Fees', 'Sending money to another ChatApp user is free. A fee applies when money leaves ChatApp to M-Pesa, and it is always shown before you confirm. Nothing is charged without notice.'],
      ['7. Suspension and closing', 'We may pause an account for suspected fraud, a dispute or a legal request. You can close your wallet at any time once its balance is zero.'],
      ['8. Changes', 'If we change these terms in a way that matters, we will tell you and ask for your consent again.'],
      ['9. Liability', 'We are responsible for what the law makes us responsible for. We are not liable for losses caused by decisions people make among themselves, except where the law says otherwise.'],
      ['10. Governing law', 'The laws of Kenya apply. Disputes go to the courts of Kenya.'],
      ['11. Contact', 'Use Help → Contact support in the app.'],
    ],
  },
  agreement: {
    type: 'agreement',
    title: 'Wallet and Payments Agreement',
    version: '1.0',
    effectiveAt: EFFECTIVE,
    sections: [
      ['1. What a wallet is', 'A ChatApp wallet is not a bank account and earns no interest. Money is held through M-Pesa, separate from ChatApp’s own money.'],
      ['2. Opting in', 'You must consent and accept this agreement before you can have a wallet, send money or receive money. Until then you can only chat.'],
      ['3. Identity checks', 'We check your name and date of birth. The name must match your M-Pesa registered name. Group money roles (officiating admin, treasurer, signatory) also need ID verification.'],
      ['4. Top-up and withdrawals', 'You top up by M-Pesa. You withdraw only to an M-Pesa number in your own name. Changing the number needs your PIN, and withdrawals to the new number start 24 hours later.'],
      ['5. Sending money', 'You can send only to people who have turned on payments. Check the name shown before you pay. Sending to another ChatApp user is free. Payments are final once accepted. Limits apply.'],
      ['6. Fees', 'Withdrawals to M-Pesa below KES 100 are free. From KES 100 a fee applies, as shown in the app’s withdrawal fees. The fee is shown before you confirm. Sending to another ChatApp user is free.'],
      ['7. Limits', 'Up to KES 70,000 per transaction and KES 250,000 per day for sends and withdrawals. We tell you before limits change.'],
      ['8. Security', 'Use your PIN. We will never ask for your PIN. Report any payment you did not make immediately.'],
      ['9. Payment records', 'Records of payments are not end-to-end encrypted, so that money can be accounted for and disputes resolved.'],
      ['10. Closing your wallet', 'You can close your wallet when the balance is zero. We keep records as the law requires.'],
    ],
  },
  privacy: {
    type: 'privacy',
    title: 'Privacy notice',
    version: '1.0',
    effectiveAt: EFFECTIVE,
    sections: [
      ['1. Your chats are private', 'Messages, voice notes, photos and files in chats are end-to-end encrypted. Only you and the people in the chat can read them. ChatApp cannot read them.'],
      ['2. Payment records are different', 'Anything about money is not end-to-end encrypted: payments, requests and their records. We must keep an accurate record of money, resolve disputes, prevent fraud and meet legal duties. A message you type yourself stays encrypted even if it mentions money.'],
      ['3. What we collect', 'Your phone number and name. If you turn on payments: your ID details, date of birth and transaction records. Basic device information for security.'],
      ['4. Who can see what', 'The person you pay sees the payment. ChatApp staff open payment records only to review disputes, investigate fraud or answer a lawful request, and every access is logged.'],
      ['5. Sharing', 'We share data with Safaricom (M-Pesa), with regulators and with law enforcement when the law requires it. We do not sell your data.'],
      ['6. Metadata', 'End-to-end encryption does not hide who you chat with or when. We keep this information to run the service.'],
      ['7. How long we keep it', 'Payment records are kept for the period the law requires. Other data is deleted when you close your account, unless we must keep it.'],
      ['8. Your rights', 'Under Kenya’s Data Protection Act, 2019 you can ask to see, correct or delete your data where allowed, and object to some uses. Use Help in the app to ask.'],
    ],
  },
};

/** The two consents that aren't documents (identity check, data processing for payments). */
export const CONSENT_VERSION = '1.0';
export const CONSENT_TYPES = ['tos', 'agreement', 'privacy', 'identity_check', 'data_processing'];
export const versionOf = (type) => LEGAL[type]?.version || CONSENT_VERSION;
