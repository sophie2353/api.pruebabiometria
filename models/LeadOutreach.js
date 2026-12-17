const mongoose = require('mongoose');

const LeadOutreachSchema = new mongoose.Schema({
  leadId: { type: String, required: true, unique: true }, // ADM-... | SUP-...
  owner: { type: String, enum: ['ADMIN', 'SUPERVISOR'], required: true },
  name: { type: String, default: '' },
  company: { type: String, default: '' },
  email: { type: String, default: '' },
  linkedin: { type: String, default: '' },
  instagram: { type: String, default: '' },
  website: { type: String, default: '' },

  // Clasificación de auditoría (Admin: solo gmail | Supervisor: instagram o instagram_linkedin)
  niche: { type: String, default: '' },
  country: { type: String, default: '' },
  city: { type: String, default: '' },
  outreachChannel: {
    type: String,
    enum: ['gmail', 'instagram', 'instagram_linkedin', ''],
    default: ''
  },

  // Datos técnicos guardados desde calculadora / scan
  auditSummary: { type: String, default: '' },
  auditDetails: { type: mongoose.Schema.Types.Mixed, default: null },
  progressPct: { type: Number, default: null },
  exitPct: { type: Number, default: null },
  monthlyLoss: { type: Number, default: 0 },

  // Generados por el CRON al liberar el lote (8:00 AM)
  leadUrl: { type: String, default: '' },
  coldMessage: { type: String, default: '' },
  coldMessageIg: { type: String, default: '' },
  coldMessageLinkedin: { type: String, default: '' },

  type: { type: String, enum: ['PRODUCTO', 'CONSULTORIA'], default: 'CONSULTORIA' },
  status: {
    type: String,
    enum: [
      'PENDING',
      'EMAIL_SENT',
      'POSITIVE',
      'LINK_SENT',
      'CONVERTED',
      'DISCARDED',
      'AUDIT_PENDING', // Falló en calculadora -> espera que Supervisor/Admin llene la tabla
      'AUDIT_QUEUED',  // Tabla enviada -> espera el corte CRON 8:00 AM
      'AUDIT_READY'    // Liberado por CRON con link + mensaje en frío listo
    ],
    default: 'PENDING'
  },

  progress: { type: Number, default: 0 }, // 50, 70, 80, 100
  loomViewed: { type: Boolean, default: false },
  viewsCount: { type: Number, default: 0 },
  lastViewedAt: { type: Date, default: null },
  emailSentAt: { type: Date, default: null },
  linkSentAt: { type: Date, default: null },
  queuedAt: { type: Date, default: null },
  releasedAt: { type: Date, default: null },
  followUp72hNotified: { type: Boolean, default: false },
  followUp7dNotified: { type: Boolean, default: false }
}, { timestamps: true });

LeadOutreachSchema.index({ owner: 1, status: 1 });

module.exports = mongoose.model('LeadOutreach', LeadOutreachSchema);
