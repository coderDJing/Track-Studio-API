const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createSetLibrarySyncService
} = require('../src/services/setLibrarySyncService');
const { ROOT } = require('../src/services/setLibrarySyncValidation');
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
function fixture() {
  const snapshots = new Map();
  const refs = new Map();
  const physical = new Map();
  const matches = (row, query) =>
    Object.entries(query).every(([key, value]) =>
      typeof value === 'object' && value?.$in
        ? value.$in.includes(row[key])
        : value?.$lt
          ? new Date(row[key]) < value.$lt
          : row[key] === value
    );
  const Snapshot = {
    findOne: (query) => ({
      lean: async () => clone(snapshots.get(query.userKey))
    }),
    findOneAndUpdate: (query, update) => ({
      lean: async () => {
        const current = snapshots.get(query.userKey);
        if (!current || current.revision !== query.revision) return null;
        const next = {
          ...current,
          ...update.$set,
          revision: current.revision + update.$inc.revision
        };
        snapshots.set(query.userKey, clone(next));
        return clone(next);
      }
    }),
    create: async (row) => {
      if (snapshots.has(row.userKey))
        throw Object.assign(new Error('duplicate'), { code: 11000 });
      snapshots.set(row.userKey, clone(row));
      return clone(row);
    }
  };
  const Blob = {
    find: (query) => ({
      lean: async () =>
        [...refs.values()].filter((r) => matches(r, query)).map(clone)
    }),
    findOne: (query) => ({
      lean: async () => clone([...refs.values()].find((r) => matches(r, query)))
    }),
    exists: async (query) => [...refs.values()].some((r) => matches(r, query)),
    updateMany: async () => {},
    deleteOne: async (query) => {
      const match = [...refs].find(([, row]) => matches(row, query));
      if (match) refs.delete(match[0]);
      return { deletedCount: match ? 1 : 0 };
    },
    updateOne: async (query, update) => {
      const key = `${query.userKey}/${query.sha256}`;
      refs.set(key, { ...refs.get(key), ...query, ...update.$set });
    }
  };
  const blobStore = {
    withBlobLock: async (_sha, fn) => fn(),
    blobExists: async (sha) => physical.has(sha),
    verifyBlob: async (sha) => physical.has(sha),
    statBlob: async (sha) => ({ size: physical.get(sha) }),
    getUploadedBytes: async (sha) => physical.get(sha) || 0,
    unlinkBlobIfOrphan: async (sha) => {
      physical.delete(sha);
    }
  };
  return {
    service: createSetLibrarySyncService({
      Snapshot,
      Blob,
      blobStore,
      quotaBytes: () => 100
    }),
    refs,
    physical,
    snapshots
  };
}
const key = 'user-A';
const node = {
  id: '11111111-1111-4111-8111-111111111111',
  parentId: ROOT,
  name: 'SET',
  type: 'setList',
  order: 1
};
const content = () => ({
  protocolVersion: 1,
  baseRevision: 0,
  nodes: [node],
  items: []
});

test('atomic SET commits reject stale writes and keep the accepted snapshot', async () => {
  const f = fixture();
  const results = await Promise.allSettled([
    f.service.push(key, content()),
    f.service.push(key, { ...content(), nodes: [] })
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(
    results.find((r) => r.status === 'rejected').reason.message,
    'SET_SYNC_REVISION_CONFLICT'
  );
  assert.equal((await f.service.pull(key)).revision, 1);
  assert.deepEqual((await f.service.pull(key)).nodes, [node]);
});
test('missing or incomplete audio prevents publishing any SET metadata', async () => {
  const f = fixture();
  const asset = { sha256: 'a'.repeat(64), size: 10 };
  const raw = {
    ...content(),
    items: [
      {
        id: '22222222-2222-4222-8222-222222222222',
        playlistId: node.id,
        order: 1,
        createdAtMs: 1,
        fileName: 'a.mp3',
        audio: asset,
        analysis: asset,
        waveform: null
      }
    ]
  };
  await assert.rejects(() => f.service.push(key, raw), /BLOB_NOT_READY/);
  assert.equal((await f.service.pull(key)).revision, 0);
  assert.equal(f.snapshots.size, 0);
});
test('SET blob grants enforce user isolation and reserve capacity for concurrent uploads', async () => {
  const f = fixture();
  const sha = 'a'.repeat(64);
  f.physical.set(sha, 60);
  await assert.rejects(
    () => f.service.readable('other-user', sha),
    /NOT_FOUND/
  );
  assert.equal((await f.service.beginBlob(key, sha, 60)).needed, false);
  assert.equal((await f.service.readable(key, sha)).size, 60);
  const pending = await Promise.allSettled([
    f.service.beginBlob(key, 'b'.repeat(64), 30),
    f.service.beginBlob(key, 'c'.repeat(64), 30)
  ]);
  assert.equal(pending.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(
    pending.find((r) => r.status === 'rejected').reason.message,
    'SET_SYNC_QUOTA_EXCEEDED'
  );
});

test('old unreferenced uploads release quota without removing another user’s blob', async () => {
  const f = fixture();
  const old = 'a'.repeat(64);
  f.physical.set(old, 90);
  const row = {
    sha256: old,
    size: 90,
    ready: true,
    updatedAt: new Date(Date.now() - 48 * 3600000)
  };
  f.refs.set(`${key}/${old}`, { ...row, userKey: key });
  f.refs.set(`other/${old}`, { ...row, userKey: 'other' });
  const result = await f.service.beginBlob(key, 'b'.repeat(64), 60);
  assert.equal(result.needed, true);
  assert.equal(f.refs.has(`${key}/${old}`), false);
  assert.equal(f.physical.has(old), true);
});

test('pull normalizes legacy v1 snapshots without blockId and preserves pushed blockId', async () => {
  const f = fixture();
  const sha = 'a'.repeat(64);
  const asset = { sha256: sha, size: 10 };
  f.physical.set(sha, 10);
  await f.service.beginBlob(key, sha, 10);
  f.snapshots.set(key, {
    userKey: key,
    protocolVersion: 1,
    revision: 1,
    nodes: [node],
    items: [
      {
        id: '22222222-2222-4222-8222-222222222222',
        playlistId: node.id,
        order: 1,
        createdAtMs: 1,
        fileName: 'legacy.mp3',
        audio: asset,
        analysis: asset,
        waveform: null
      }
    ]
  });
  const legacy = await f.service.pull(key);
  assert.equal(legacy.items[0].blockId, null);

  const pushed = await f.service.push(key, {
    protocolVersion: 1,
    baseRevision: 1,
    nodes: [node],
    items: [
      {
        ...legacy.items[0],
        blockId: '44444444-4444-4444-8444-444444444444'
      },
      {
        ...legacy.items[0],
        id: '33333333-3333-4333-8333-333333333333',
        order: 2,
        blockId: '44444444-4444-4444-8444-444444444444'
      }
    ]
  });
  assert.equal(pushed.revision, 2);
  assert.deepEqual(
    (await f.service.pull(key)).items.map((item) => item.blockId),
    [
      '44444444-4444-4444-8444-444444444444',
      '44444444-4444-4444-8444-444444444444'
    ]
  );
});

test('legacy writes preserve analysis locks on the same audio and upgraded clients can unlock', async () => {
  const f = fixture();
  const asset = { sha256: 'a'.repeat(64), size: 10 };
  f.physical.set(asset.sha256, asset.size);
  await f.service.beginBlob(key, asset.sha256, asset.size);
  const item = {
    id: '22222222-2222-4222-8222-222222222222',
    playlistId: node.id,
    fileName: 'track.mp3',
    order: 1,
    createdAtMs: 1,
    audio: asset,
    analysis: asset,
    waveform: null,
    analysisLocked: true
  };
  await f.service.push(key, { ...content(), supportsAnalysisLocks: true, items: [item] });
  const legacy = await f.service.pull(key);
  assert.equal('analysisLocked' in legacy.items[0], false);
  await f.service.push(key, { ...legacy, baseRevision: 1 });
  const current = await f.service.pull(key, true);
  assert.equal(current.items[0].analysisLocked, true);
  await assert.rejects(
    f.service.push(key, { ...legacy, baseRevision: 2, supportsAnalysisLocks: true }),
    /SET_SYNC_INVALID_SNAPSHOT/
  );
  current.items[0].analysisLocked = false;
  const saved = await f.service.push(key, { ...current, baseRevision: 2, supportsAnalysisLocks: true });
  assert.equal(saved.items[0].analysisLocked, false);
});
