const mongoose = require('mongoose');

const IncidentSchema = new mongoose.Schema({
  clientId: { type: String, required: true, index: true },
  leadId: { type: String, required: true, index: true },
  reason: {
    type: String,
    enum: ['BOTON_ERROR', 'DISPOSITIVO', 'FORMULARIO_EXTENSO', 'CHATBOT', 'IDIOMA'],
    required: true
  },
  detail: { type: String, default: '' },
  url: { type: String, default: '' },
  device: { type: String, default: '' },
  lang: { type: String, default: '' },
  visitorPushSub: { type: Object, default: null },
  resolved: { type: Boolean, default: false },
  resolvedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('Incident', IncidentSchema);
