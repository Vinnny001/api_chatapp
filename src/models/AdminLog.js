import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

// What admins did on the admin page (reviewed a report, suspended an account...), newest first.
const adminLogSchema = new mongoose.Schema(
  {
    admin: { type: ObjectId, ref: 'User', required: true },
    action: { type: String, required: true }, // e.g. report.dismissed, user.suspended
    user: { type: ObjectId, ref: 'User' }, // the account it was about
    report: { type: ObjectId, ref: 'Report' },
    details: { type: String, maxlength: 500 },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

adminLogSchema.index({ createdAt: -1 });
adminLogSchema.index({ user: 1, createdAt: -1 });

export const AdminLog = mongoose.models.AdminLog || mongoose.model('AdminLog', adminLogSchema);
