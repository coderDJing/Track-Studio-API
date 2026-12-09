const path = require('path');
const DefaultSnapshot = require('../models/UserSetLibrarySnapshot');
const DefaultBlob = require('../models/UserSetLibraryBlob');
const { createBlobStore } = require('./curatedLibraryBlobStore');
const { CURATED_LIBRARY_SYNC, LIMITS } = require('../config/constants');
const {
  validateSnapshot,
  snapshotAssets,
  validAsset
} = require('./setLibrarySyncValidation');

function createSetLibrarySyncService(options = {}) {
  const Snapshot = options.Snapshot || DefaultSnapshot;
  const Blob = options.Blob || DefaultBlob;
  // Separate storage and grants: resetting the curated library cannot invalidate a SET.
  const blobStore =
    options.blobStore ||
    createBlobStore(
      () =>
        process.env.SET_LIBRARY_BLOB_ROOT ||
        path.join(
          path.dirname(CURATED_LIBRARY_SYNC.BLOB_ROOT),
          'set-library-blobs'
        )
    );
  const quotaBytes =
    options.quotaBytes ||
    (() =>
      Number(process.env.DEFAULT_MAX_SET_BLOB_BYTES_PER_USER) ||
      LIMITS.DEFAULT_MAX_CURATED_BLOB_BYTES_PER_USER);
  const locks = new Map();
  async function withUserLock(userKey, fn) {
    const previous = locks.get(userKey) || Promise.resolve();
    const pending = previous.then(fn, fn);
    locks.set(userKey, pending);
    try {
      return await pending;
    } finally {
      if (locks.get(userKey) === pending) locks.delete(userKey);
    }
  }
  const fail = (message, status = 400) => {
    throw Object.assign(new Error(message), { status });
  };
  const publicSnapshot = (s, supportsAnalysisLocks) => ({
    protocolVersion: 1,
    revision: s?.revision || 0,
    nodes: s?.nodes || [],
    items: (s?.items || []).map(({ analysisLocked, ...item }) => ({
      ...item,
      ...(supportsAnalysisLocks
        ? { analysisLocked: analysisLocked === true }
        : {}),
      blockId: item?.blockId ?? null
    }))
  });

  async function collectUnusedBlobs(userKey) {
    const current = await pull(userKey);
    const referenced = new Set(snapshotAssets(current).map((a) => a.sha256));
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const refs = await Blob.find({ userKey }).lean();
    for (const ref of refs) {
      if (
        !ref.updatedAt ||
        new Date(ref.updatedAt) >= cutoff ||
        referenced.has(ref.sha256)
      )
        continue;
      await blobStore.withBlobLock(ref.sha256, async () => {
        const removed = await Blob.deleteOne({
          userKey,
          sha256: ref.sha256,
          updatedAt: { $lt: cutoff }
        });
        if (
          removed.deletedCount &&
          !(await Blob.exists({ sha256: ref.sha256 }))
        )
          await blobStore.unlinkBlobIfOrphan(ref.sha256, false);
      });
    }
  }

  async function pull(userKey, supportsAnalysisLocks = false) {
    return publicSnapshot(
      await Snapshot.findOne({ userKey }).lean(),
      supportsAnalysisLocks
    );
  }
  async function push(userKey, payload) {
    if (!Number.isSafeInteger(payload.baseRevision) || payload.baseRevision < 0)
      fail('SET_SYNC_INVALID_REVISION');
    const next = validateSnapshot(payload);
    return withUserLock(userKey, async () => {
      const previous = await Snapshot.findOne({ userKey }).lean();
      if ((previous?.revision || 0) !== payload.baseRevision)
        fail('SET_SYNC_REVISION_CONFLICT', 409);
      const previousItems = new Map(
        (previous?.items || []).map((item) => [item.id, item])
      );
      for (const item of next.items) {
        const old = previousItems.get(item.id);
        if (payload.supportsAnalysisLocks === true) {
          if (typeof item.analysisLocked !== 'boolean')
            fail('SET_SYNC_INVALID_SNAPSHOT');
        } else {
          item.analysisLocked =
            old?.audio.sha256 === item.audio.sha256 && old.analysisLocked === true;
        }
      }
      const assets = snapshotAssets(next);
      if (assets.reduce((n, a) => n + a.size, 0) > quotaBytes())
        fail('SET_SYNC_QUOTA_EXCEEDED');
      // Pin requested assets before validation so another worker cannot collect them mid-commit.
      await Blob.updateMany(
        { userKey, ready: true, sha256: { $in: assets.map((a) => a.sha256) } },
        { $set: { updatedAt: new Date() } }
      );
      const grants = await Blob.find({
        userKey,
        ready: true,
        sha256: { $in: assets.map((a) => a.sha256) }
      }).lean();
      const sizes = new Map(grants.map((g) => [g.sha256, g.size]));
      for (const a of assets) {
        if (
          sizes.get(a.sha256) !== a.size ||
          !(await blobStore.blobExists(a.sha256))
        )
          fail('SET_SYNC_BLOB_NOT_READY', 409);
      }
      // Compare-and-swap also protects against writers in a second server process.
      let saved;
      if (previous) {
        saved = await Snapshot.findOneAndUpdate(
          { userKey, revision: payload.baseRevision },
          { $set: next, $inc: { revision: 1 } },
          { new: true }
        ).lean();
        if (!saved) fail('SET_SYNC_REVISION_CONFLICT', 409);
      } else {
        try {
          saved = await Snapshot.create({ ...next, userKey, revision: 1 });
        } catch (e) {
          if (e.code === 11000) fail('SET_SYNC_REVISION_CONFLICT', 409);
          throw e;
        }
      }
      return publicSnapshot(saved, payload.supportsAnalysisLocks === true);
    });
  }
  async function beginBlob(userKey, sha256, size) {
    if (!validAsset({ sha256, size })) fail('SET_SYNC_INVALID_BLOB');
    return withUserLock(userKey, async () => {
      await collectUnusedBlobs(userKey);
      return blobStore.withBlobLock(sha256, async () => {
        const refs = await Blob.find({ userKey }).lean();
        const reserved = refs
          .filter((r) => r.sha256 !== sha256)
          .reduce((n, r) => n + r.size, 0);
        if (reserved + size > quotaBytes()) fail('SET_SYNC_QUOTA_EXCEEDED');
        const exists = await blobStore.blobExists(sha256);
        if (exists && (await blobStore.statBlob(sha256)).size !== size)
          fail('SET_SYNC_HASH_MISMATCH');
        if (exists && !(await blobStore.verifyBlob(sha256)))
          fail('SET_SYNC_HASH_MISMATCH');
        let uploadedBytes = await blobStore.getUploadedBytes(sha256);
        let ready = exists;
        if (!exists && uploadedBytes === size) {
          await blobStore.promotePartFile(sha256, size);
          ready = true;
        }
        if (uploadedBytes > size) fail('SET_SYNC_INVALID_BLOB_SIZE');
        await Blob.updateOne(
          { userKey, sha256 },
          { $set: { size, ready } },
          { upsert: true }
        );
        return {
          needed: !ready,
          uploadedBytes,
          chunkSize: CURATED_LIBRARY_SYNC.CHUNK_SIZE_BYTES
        };
      });
    });
  }
  async function appendBlob(userKey, sha256, size, offset, stream) {
    if (!validAsset({ sha256, size })) fail('SET_SYNC_INVALID_BLOB');
    const grant = await Blob.findOne({ userKey, sha256, size }).lean();
    if (!grant) fail('SET_SYNC_BLOB_SESSION_MISSING', 409);
    const result = await blobStore.appendBlobChunk(
      sha256,
      size,
      offset,
      stream
    );
    if (result.ready)
      await Blob.updateOne(
        { userKey, sha256, size },
        { $set: { ready: true } }
      );
    return result;
  }
  async function readable(userKey, sha256) {
    if (!/^[a-f0-9]{64}$/.test(sha256)) fail('SET_SYNC_INVALID_BLOB');
    if (!(await Blob.exists({ userKey, sha256, ready: true })))
      fail('SET_SYNC_BLOB_NOT_FOUND', 404);
    return blobStore.statBlob(sha256);
  }

  return { pull, push, beginBlob, appendBlob, readable, blobStore, quotaBytes };
}
module.exports = createSetLibrarySyncService();
module.exports.createSetLibrarySyncService = createSetLibrarySyncService;
