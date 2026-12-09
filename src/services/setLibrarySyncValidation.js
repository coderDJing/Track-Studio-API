const ROOT = '00000000-0000-4000-8000-000000000001';
const uuid = (v) =>
  typeof v === 'string' &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const safeName = (v) =>
  typeof v === 'string' &&
  v.length > 0 &&
  v.length <= 255 &&
  v !== '.' &&
  v !== '..' &&
  !/[<>:"/\\|?*\x00-\x1f]/.test(v) &&
  !/[. ]$/.test(v) &&
  !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(v);
const validAsset = (v) =>
  v &&
  /^[a-f0-9]{64}$/.test(v.sha256) &&
  Number.isSafeInteger(v.size) &&
  v.size > 0;
const validBlockId = (v) =>
  typeof v === 'string' &&
  v.length > 0 &&
  v.length <= 128 &&
  v.trim() === v &&
  !/[\x00-\x1f]/.test(v);

function validateSnapshot(payload) {
  const fail = () => {
    throw Object.assign(new Error('SET_SYNC_INVALID_SNAPSHOT'), {
      status: 400
    });
  };
  if (
    payload.protocolVersion !== 1 ||
    !Array.isArray(payload.nodes) ||
    !Array.isArray(payload.items) ||
    payload.nodes.length > 20000 ||
    payload.items.length > 100000 ||
    Buffer.byteLength(JSON.stringify(payload)) > 8 * 1024 * 1024
  )
    fail();
  const nodes = new Map();
  const siblings = new Set();
  for (const n of payload.nodes) {
    if (
      !n ||
      !uuid(n.id) ||
      n.id === ROOT ||
      !uuid(n.parentId) ||
      !safeName(n.name) ||
      !['dir', 'setList'].includes(n.type) ||
      nodes.has(n.id) ||
      (n.order !== null && !Number.isFinite(n.order))
    )
      fail();
    const sibling = `${n.parentId}/${n.name.toLowerCase()}`;
    if (siblings.has(sibling)) fail();
    siblings.add(sibling);
    nodes.set(n.id, {
      id: n.id,
      parentId: n.parentId,
      name: n.name,
      type: n.type,
      order: n.order
    });
  }
  for (const n of nodes.values()) {
    let parent = n.parentId;
    const seen = new Set([n.id]);
    while (parent !== ROOT) {
      if (
        seen.has(parent) ||
        !nodes.has(parent) ||
        nodes.get(parent).type !== 'dir'
      )
        fail();
      seen.add(parent);
      parent = nodes.get(parent).parentId;
    }
  }
  const ids = new Set();
  const items = payload.items.map((i) => {
    if (
      !i ||
      !uuid(i.id) ||
      nodes.has(i.id) ||
      ids.has(i.id) ||
      nodes.get(i.playlistId)?.type !== 'setList' ||
      !Number.isFinite(i.order) ||
      !Number.isSafeInteger(i.createdAtMs) ||
      i.createdAtMs < 0 ||
      !safeName(i.fileName) ||
      !validAsset(i.audio) ||
      !validAsset(i.analysis) ||
      i.analysis.size > 8 * 1024 * 1024 ||
      (i.waveform !== null &&
        (!validAsset(i.waveform) || i.waveform.size > 256 * 1024 * 1024)) ||
      (i.blockId !== undefined && i.blockId !== null && !validBlockId(i.blockId)) ||
      (i.analysisLocked !== undefined && typeof i.analysisLocked !== 'boolean')
    )
      fail();
    ids.add(i.id);
    const asset = (a) => (a ? { sha256: a.sha256, size: a.size } : null);
    return {
      id: i.id,
      playlistId: i.playlistId,
      order: i.order,
      createdAtMs: i.createdAtMs,
      fileName: i.fileName,
      audio: asset(i.audio),
      analysis: asset(i.analysis),
      waveform: asset(i.waveform),
      ...(i.analysisLocked !== undefined ? { analysisLocked: i.analysisLocked } : {}),
      blockId: i.blockId ?? null
    };
  });
  return { protocolVersion: 1, nodes: [...nodes.values()], items };
}

function snapshotAssets(snapshot) {
  const assets = new Map();
  for (const item of snapshot.items) {
    for (const a of [item.audio, item.analysis, item.waveform].filter(
      Boolean
    )) {
      if (assets.has(a.sha256) && assets.get(a.sha256).size !== a.size)
        throw Object.assign(new Error('SET_SYNC_INVALID_SNAPSHOT'), {
          status: 400
        });
      assets.set(a.sha256, a);
    }
  }
  return [...assets.values()];
}

module.exports = {
  ROOT,
  safeName,
  validAsset,
  validateSnapshot,
  snapshotAssets
};
