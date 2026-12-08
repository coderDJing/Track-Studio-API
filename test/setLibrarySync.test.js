const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const crypto = require('node:crypto');
const {
  validateSnapshot,
  snapshotAssets,
  ROOT
} = require('../src/services/setLibrarySyncValidation');
const { createBlobStore } = require('../src/services/curatedLibraryBlobStore');
const id = '11111111-1111-4111-8111-111111111111';
const itemId = '22222222-2222-4222-8222-222222222222';
const asset = { sha256: 'a'.repeat(64), size: 10 };
const payload = () => ({
  protocolVersion: 1,
  nodes: [{ id, parentId: ROOT, name: 'SET', type: 'setList', order: 1 }],
  items: [
    {
      id: itemId,
      playlistId: id,
      order: 1,
      createdAtMs: 10,
      fileName: 'song.mp3',
      audio: asset,
      analysis: asset,
      waveform: null
    }
  ]
});

test('SET contract preserves repeated rows but de-duplicates asset accounting', () => {
  const raw = payload();
  raw.items.push({
    ...raw.items[0],
    id: '33333333-3333-4333-8333-333333333333',
    order: 2,
    blockId: 'block-pair-1'
  });
  const parsed = validateSnapshot(raw);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].blockId, null);
  assert.equal(parsed.items[1].blockId, 'block-pair-1');
  assert.equal(snapshotAssets(parsed).length, 1);
});
test('SET contract rejects traversal, duplicate IDs, cycles, orphan rows and invalid protocol', () => {
  for (const change of [
    (p) => (p.nodes[0].name = '..'),
    (p) => p.nodes.push(p.nodes[0]),
    (p) => (p.nodes[0].parentId = id),
    (p) => (p.items[0].playlistId = ROOT),
    (p) => (p.protocolVersion = 2),
    (p) => (p.items[0].analysis = { ...asset, size: 9e6 }),
    (p) => (p.items[0].blockId = ''),
    (p) => (p.items[0].blockId = ' padded '),
    (p) => (p.items[0].blockId = 'bad\nblock'),
    (p) => (p.items[0].blockId = 'x'.repeat(129)),
    (p) => (p.items[0].blockId = 123)
  ]) {
    const raw = payload();
    change(raw);
    assert.throws(() => validateSnapshot(raw), /INVALID_SNAPSHOT/);
  }
});
test('isolated SET blobs resume interrupted uploads, verify hashes and do not affect curated blobs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'set-sync-blobs-'));
  try {
    const set = createBlobStore(() => path.join(dir, 'set'));
    const curated = createBlobStore(() => path.join(dir, 'curated'));
    const data = Buffer.from('a track with a grid and cues');
    const hash = crypto.createHash('sha256').update(data).digest('hex');
    const first = await set.appendBlobChunk(
      hash,
      data.length,
      0,
      Readable.from(data.subarray(0, 8))
    );
    assert.equal(first.ready, false);
    assert.equal(await set.getUploadedBytes(hash), 8);
    await assert.rejects(
      () => set.appendBlobChunk(hash, data.length, 0, Readable.from(data)),
      /OFFSET_MISMATCH/
    );
    const last = await set.appendBlobChunk(
      hash,
      data.length,
      8,
      Readable.from(data.subarray(8))
    );
    assert.equal(last.ready, true);
    assert.equal(await set.verifyBlob(hash), true);
    assert.equal(await curated.blobExists(hash), false);
    const bad = 'b'.repeat(64);
    await assert.rejects(
      () => set.appendBlobChunk(bad, data.length, 0, Readable.from(data)),
      /HASH_MISMATCH/
    );
    assert.equal(await set.blobExists(bad), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
