const mongoose = require('mongoose');

const TenantSchema = new mongoose.Schema({
  clientId: { type: String, required: true, unique: true }, // Ej: CLI-01, ADMIN, SUPERVISOR
  apiKey: { type: String, required: true, unique: true },   // Ej: srx_live_...
  name: { type: String, default: '' },
  plan: {
    type: String,
    enum: ['ADMIN', 'SUPERVISOR', 'CONSULTORIA_450', 'SERYX_1500', 'SERYX_2750'],
    default: 'SERYX_1500'
  },
  allowedDomain: { type: String, default: '' },
  slackWebhook: { type: String, default: '' },
  supportEmail: { type: String, default: '' },
  pushSubscriptions: { type: [Object], default: [] }, // Suscripciones aisladas SOLO de este cliente
  active: { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('Tenant', TenantSchema);
