import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

// A user reported by another user, for the admin page to review.
const reportSchema = new mongoose.Schema(
  {
    reporter: { type: ObjectId, ref: 'User', required: true },
    reported: { type: ObjectId, ref: 'User', required: true },
    reason: { type: String, enum: ['spam', 'harassment', 'scam', 'inappropriate', 'impersonation', 'other'], default: 'other' },
    details: { type: String, maxlength: 500 },
    conversation: { type: ObjectId, ref: 'Conversation' },
    // Their last messages in that chat when the report was made.
    // Encrypted ones (fromReporter): as decrypted and sent by the reporter's app.
    messages: [{ _id: false, type: { type: String }, text: String, mediaUrl: String, at: Date, fromReporter: Boolean }],
    status: { type: String, enum: ['open', 'dismissed', 'actioned'], default: 'open' },
    reviewedBy: { type: ObjectId, ref: 'User' },
    reviewedAt: Date,
    // How it was handled: dismissed | handled | warned | suspended | disabled (+ days for a
    // suspension), the admins' own note, and whether the reporter was told.
    resolution: {
      _id: false,
      action: { type: String, enum: ['dismissed', 'handled', 'warned', 'suspended', 'disabled'] },
      days: Number,
      note: { type: String, maxlength: 1000 },
      reporterTold: Boolean,
    },
  },
  { timestamps: true }
);

reportSchema.index({ status: 1, createdAt: -1 });

export const Report = mongoose.models.Report || mongoose.model('Report', reportSchema);
