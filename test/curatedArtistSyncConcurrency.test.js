// Set FRKB_TEST_MONGOD_PATH to run against a fresh, isolated MongoDB instance.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const Snapshot = require('../src/models/UserCuratedArtistSnapshot');
const service = require('../src/services/curatedArtistSyncService');

async function startMongo(t) {
  const dbpath = await fs.mkdtemp(path.join(os.tmpdir(), 'frkb-artist-sync-'));
  let mongo;
  t.after(async () => {
    await mongoose.disconnect();
    if (mongo?.pid && mongo.exitCode === null && mongo.signalCode === null) {
      const stopped = once(mongo, 'exit');
      mongo.kill();
      await stopped;
    }
    await fs.rm(dbpath, { recursive: true, force: true, maxRetries: 3 });
  });
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  mongo = spawn(process.env.FRKB_TEST_MONGOD_PATH, [
    '--bind_ip', '127.0.0.1', '--port', String(port), '--dbpath', dbpath
  ], { windowsHide: true, stdio: 'ignore' });
  await once(mongo, 'spawn');
  await mongoose.connect(`mongodb://127.0.0.1:${port}/artist_test`, {
    serverSelectionTimeoutMS: 15000
  });
  await Snapshot.init();
}

// Make both requests reach the actual Mongo write with the same starting state.
function pairFirstWrites(t, method) {
  const write = Snapshot.collection[method].bind(Snapshot.collection);
  let release;
  const paired = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  t.mock.method(Snapshot.collection, method, async (...args) => {
    if (++calls === 2) release();
    await paired;
    return write(...args);
  });
}

test('concurrent artist sync preserves both devices and handles legacy snapshots', {
  skip: !process.env.FRKB_TEST_MONGOD_PATH,
  timeout: 40000
}, async (t) => {
  await startMongo(t);
  pairFirstWrites(t, 'insertOne');
  pairFirstWrites(t, 'updateOne');
  const userKey = randomUUID();
  const devices = ['a', 'b'].map((id) => [
    { name: id, count: 1 },
    { name: 'Shared', count: 1, fingerprints: [id.repeat(64)] }
  ]);
  const responses = await Promise.all(devices.map((items) => service.syncSnapshot(userKey, items)));
  assert.deepEqual(responses.map((r) => r.serverSnapshotBefore.artistCount).sort(), [0, 2]);
  assert.deepEqual(responses.map((r) => r.mergedSnapshot.artistCount).sort(), [2, 3]);
  const saved = await Snapshot.findOne({ userKey }).lean();
  assert.equal(await Snapshot.countDocuments({ userKey }), 1);
  assert.equal(saved.syncStats.totalSyncs, 2);
  assert.equal(saved.totalArtists, 3);
  assert.equal(saved.totalCount, 4);
  assert.equal(saved.totalFingerprints, 2);
  const shared = saved.items.find((i) => i.name === 'Shared');
  assert.deepEqual(shared.fingerprints, ['a'.repeat(64), 'b'.repeat(64)]);
  assert.equal(shared.count, 2);
  const replay = await service.syncSnapshot(userKey, devices[0]);
  assert.equal(replay.reason, 'client_outdated');
  assert.equal(replay.changed, false);
  assert.equal(replay.mergedSnapshot.hash, saved.collectionHash);
  assert.equal((await Snapshot.findById(saved._id)).syncStats.totalSyncs, 2);

  await Snapshot.collection.updateOne({ _id: saved._id }, { $unset: { collectionHash: 1 } });
  const legacy = await service.syncSnapshot(userKey, [{ name: 'C' }]);
  assert.equal(legacy.mergedSnapshot.artistCount, 4);
  assert.equal((await Snapshot.findById(saved._id)).collectionHash, legacy.mergedSnapshot.hash);
});
