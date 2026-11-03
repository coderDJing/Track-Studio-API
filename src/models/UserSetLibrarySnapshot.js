const mongoose = require('mongoose');

const schema = new mongoose.Schema(
  {
    userKey: { type: String, required: true, unique: true },
    protocolVersion: { type: Number, default: 1 },
    revision: { type: Number, default: 0 },
    nodes: { type: [mongoose.Schema.Types.Mixed], default: [] },
    items: { type: [mongoose.Schema.Types.Mixed], default: [] }
  },
  {
    collection: 'user_set_library_snapshots',
    timestamps: true,
    versionKey: false
  }
);

module.exports = mongoose.model('UserSetLibrarySnapshot', schema);
