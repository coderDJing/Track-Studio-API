// Run: node --test test/curatedLibraryHiddenEntries.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const service = require('../src/services/curatedLibrarySyncService');
const events = require('../src/services/curatedLibraryEvents');
const Snapshot = require('../src/models/UserCuratedLibrarySnapshot');
const Blob = require('../src/models/UserCuratedLibraryBlob');

const root = '00000000-0000-4000-8000-000000000000';
const node = (name, parentUuid = root) => ({
  uuid: randomUUID(), parentUuid, name, nodeType: 'dir', updatedAtMs: 1
});
const file = (fileName, parentUuid = root, hash = 'a') => ({
  fileId: randomUUID(), parentUuid, fileName, sha256: hash.repeat(64), size: 4096, updatedAtMs: 1
});

function fixture(t, initial = {}) {
  const account = randomUUID();
  const snapshot = {
    revision: 5, snapshotReady: true, files: [], nodes: [], tombstones: [], ...initial
  };
  const save = t.mock.method(Snapshot, 'findOneAndUpdate', async (where, update) => {
    assert.equal(where.userKey, account);
    assert.equal(where.revision, snapshot.revision);
    return Object.assign(snapshot, update.$set);
  });
  t.mock.method(Snapshot, 'getOrCreate', async () => structuredClone(snapshot));
  const notify = t.mock.method(events, 'notifyCuratedLibraryRevision', () => {});
  t.mock.method(Blob, 'find', async () => []);
  t.mock.method(Blob, 'findOne', () => ({ lean: async () => ({ ready: true }) }));
  t.mock.method(Blob, 'findOneAndUpdate', async () => {});
  const remove = t.mock.method(Blob, 'deleteOne', async () => ({ deletedCount: 1 }));
  t.mock.method(Blob, 'exists', async ({ sha256 }) => sha256 === 'c'.repeat(64));
  const unlink = t.mock.method(service.blobStore, 'unlinkBlobIfOrphan', async () => {});
  t.mock.method(service.blobStore, 'blobExists', async (hash) => hash === 'a'.repeat(64));
  t.mock.method(service.blobStore, 'statBlob', async () => ({ size: 4096 }));
  const push = (ops, baseRevision = snapshot.revision) =>
    service.pushOps(account, { protocolVersion: 1, baseRevision, ops });
  const commit = (fields) =>
    service.commitSnapshot(account, { protocolVersion: 1, nodes: [], files: [], ...fields });
  return { account, snapshot, save, notify, remove, unlink, push, commit };
}

test('first snapshot and replacement omit hidden files and descendants before blob checks', async (t) => {
  const { commit } = fixture(t, {
    revision: 0, snapshotReady: false, firstSnapshotSessionId: 'first'
  });
  const hidden = node('.cache');
  const nested = node('music', hidden.uuid);
  const regular = node('Mix.v1');
  const song = file('01.Track.mp3', regular.uuid);
  const sidecar = file('._01.Track.mp3', regular.uuid, 'b');
  const input = {
    nodes: [nested, hidden, regular],
    files: [song, sidecar, file('test.wav', nested.uuid, 'b')]
  };
  const first = await commit({ ...input, sessionId: 'first' });
  assert.deepEqual(first.files.map((entry) => entry.fileId), [song.fileId]);
  assert.deepEqual(first.nodes.map((entry) => entry.uuid), [regular.uuid]);
  const next = await commit({ ...input, replaceExisting: true });
  assert.deepEqual(next.files.map((entry) => entry.fileName), ['01.Track.mp3']);
  assert.equal(next.tombstones.length, 0);
});

test('a filtered replacement cannot wipe existing visible tracks', async (t) => {
  const song = file('Song.wav');
  const { commit, save } = fixture(t, { files: [song] });
  await assert.rejects(commit({ replaceExisting: true, files: [file('.temp.wav')] }));
  await assert.rejects(commit({
    replaceExisting: true, files: [{ ...song, fileName: '.hidden.wav' }, file('other.wav')]
  }));
  assert.equal(save.mock.callCount(), 0);
});

test('mixed push keeps ordinary operations, including explicit cleanup of legacy records', async (t) => {
  const old = file('._old.wav', root, 'b');
  const hidden = node('.cache');
  const child = node('tracks', hidden.uuid);
  const { push, notify } = fixture(t, { files: [old] });
  const out = await push([
    { type: 'upsertFile', file: file('nested.mp3', child.uuid, 'b') },
    { type: 'upsertFile', file: file(' ._track.mp3', root, 'b') },
    { type: 'upsertNode', node: child },
    { type: 'upsertNode', node: hidden },
    { type: 'upsertFile', file: file('01.Track.mp3') },
    { type: 'deleteFile', fileId: old.fileId }
  ]);
  assert.equal(out.revision, 6);
  assert.deepEqual(out.nodes, []);
  assert.deepEqual(out.files.map((entry) => entry.fileName), ['01.Track.mp3']);
  assert.deepEqual(out.tombstones.map((entry) => entry.id), [old.fileId]);
  assert.equal(notify.mock.callCount(), 1);
});

test('hidden-only retries preserve tombstones, revision, live tracks and shared blobs', async (t) => {
  const song = file('real.wav');
  const hidden = node('.old');
  const sidecar = file('._real.wav', root, 'b');
  const deleted = { kind: 'file', id: sidecar.fileId, deletedAtMs: 1, revision: 5 };
  const { push, save, notify, remove, unlink, account } = fixture(t, {
    files: [song], nodes: [hidden], tombstones: [deleted]
  });
  const ops = [
    { type: 'undeleteFile', file: sidecar },
    { type: 'upsertFile', file: { ...song, fileName: '.hidden.wav' } },
    { type: 'upsertFile', file: file('second.wav', hidden.uuid, 'b') },
    { type: 'upsertFile', file: file('._shared.wav', root, 'c') }
  ];
  await assert.rejects(push(ops, 4), (err) => err.status === 409);
  assert.equal(remove.mock.callCount(), 0);
  const result = await push(ops);
  assert.equal(result.revision, 5);
  assert.deepEqual(result.files, [song]);
  assert.deepEqual(result.tombstones, [deleted]);
  assert.equal(save.mock.callCount(), 0);
  assert.equal(notify.mock.callCount(), 0);
  assert.deepEqual(remove.mock.calls.map((call) => call.arguments[0]), [
    { userKey: account, sha256: 'b'.repeat(64), ready: true },
    { userKey: account, sha256: 'c'.repeat(64), ready: true }
  ]);
  assert.deepEqual(unlink.mock.calls.map((call) => call.arguments), [
    ['b'.repeat(64), false], ['c'.repeat(64), true]
  ]);
});
