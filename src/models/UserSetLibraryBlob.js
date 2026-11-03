const mongoose = require('mongoose');

const schema = new mongoose.Schema(
  {
    userKey: { type: String, required: true },
    sha256: { type: String, required: true },
    size: { type: Number, required: true, min: 0 },
    ready: { type: Boolean, default: false }
  },
  { collection: 'user_set_library_blobs', timestamps: true, versionKey: false }
);
schema.index({ userKey: 1, sha256: 1 }, { unique: true });
module.exports = mongoose.model('UserSetLibraryBlob', schema);
