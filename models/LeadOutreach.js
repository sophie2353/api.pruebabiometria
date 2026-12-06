const mongoose = require('mongoose');

const LeadOutreachSchema = new mongoose.Schema({
  leadId: { type: String, required: true, unique: true }, // ADM-001..750 | SUP-001..750
  owner: { type: String, enum: ['ADMIN', 'SUPERVISOR'], required: true },
  name: { type: String, default: '' },
  company: { type: String, default: '' },
  email: { type: String, default: '' },
  linkedin: { type: String, default: '' },
  instagram: { type: String, default: '' },
  website: { type: String, default: '' },
  type: { type: String, enum: ['PRODUCTO', 'CONSULTORIA'], default: 'CONSULTORIA' },
  status: {
    type: String,
    enum: ['PENDING', 'EMAIL_SENT', 'POSITIVE', 'LINK_SENT', 'CONVERTED', 'DISCARDED'],
    default: 'PENDING'
  },
  progress: { type: Number, default: 0 }, // 50, 70, 80, 100
  loomViewed: { type: Boolean, default: false },
  viewsCount: { type: Number, default: 0 },
  lastViewedAt: { type: Date, default: null },
  emailSentAt: { type: Date, default: null },
  linkSentAt: { type: Date, default: null },
  followUp72hNotified: { type: Boolean, default: false },
  followUp7dNotified: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('LeadOutreach', LeadOutreachSchema);
