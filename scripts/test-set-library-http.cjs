// node scripts/test-set-library-http.cjs --mongod <executable> --client <client repository>
// Starts isolated MongoDB + the real server.js, then runs client HTTP integration tests.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const args = process.argv.slice(2);
const argument = (key) => args[args.indexOf(key) + 1];
const mongodPath = args.includes('--mongod')
  ? argument('--mongod')
  : process.env.FRKB_TEST_MONGOD_PATH;
const clientRoot = args.includes('--client')
  ? path.resolve(argument('--client'))
  : null;
const backendRoot = path.resolve(__dirname, '..');
const children = new Set();
const report = {
  startedAt: new Date().toISOString(),
  checks: [],
  success: false
};
let root;
let proxy;
let server;
let mongo;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function freePort() {
  const socket = net.createServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return port;
}
function child(file, argv, options, logName) {
  const process = spawn(file, argv, {
    ...options,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  children.add(process);
  let output = '';
  process.stdout.on('data', (data) => {
    output += data;
  });
  process.stderr.on('data', (data) => {
    output += data;
  });
  process.on('error', (error) => {
    output += error.message;
  });
  process.on('exit', () => {
    children.delete(process);
  });
  process.log = async () => fs.writeFile(path.join(root, logName), output);
  return process;
}
async function stop(process) {
  if (!process || process.exitCode !== null) return;
  const exited = once(process, 'exit');
  process.kill();
  await Promise.race([exited, delay(4000)]);
  await process.log();
}
async function waitFor(operation, name, process) {
  let last;
  for (let n = 0; n < 150; n++) {
    if (process?.exitCode !== null && process?.exitCode !== undefined)
      throw new Error(`${name} exited (${process.exitCode})`);
    try {
      return await operation();
    } catch (error) {
      last = error;
      await delay(100);
    }
  }
  throw new Error(`${name} did not become ready: ${last?.message}`);
}

async function main() {
  assert(
    mongodPath && clientRoot,
    'Pass --mongod and --client. No existing database is used.'
  );
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'frkb-set-http-'));
  console.log(`Isolated test artifacts: ${root}`);
  const mongoPort = await freePort();
  const apiPort = await freePort();
  await fs.mkdir(path.join(root, 'mongo'));
  mongo = child(
    mongodPath,
    [
      '--dbpath',
      path.join(root, 'mongo'),
      '--port',
      String(mongoPort),
      '--bind_ip',
      '127.0.0.1',
      '--quiet',
      '--logpath',
      path.join(root, 'mongod.log')
    ],
    {},
    'mongo-process.log'
  );
  const database = `frkb_set_http_${crypto.randomBytes(6).toString('hex')}`;
  const uri = `mongodb://127.0.0.1:${mongoPort}/`;
  await waitFor(
    async () => {
      const connection = await mongoose
        .createConnection(uri + database, { serverSelectionTimeoutMS: 300 })
        .asPromise();
      await connection.close();
    },
    'isolated MongoDB',
    mongo
  );
  const apiKey = crypto.randomBytes(24).toString('hex');
  const username = 'set_http_test';
  const password = crypto.randomBytes(24).toString('hex');
  await mongoose.connect(uri + database);
  await mongoose.connection.db.command({
    createUser: username,
    pwd: password,
    roles: [{ role: 'readWrite', db: database }]
  });
  const userKey = crypto.randomUUID();
  const otherKey = crypto.randomUUID();
  const Authorized = require('../src/models/AuthorizedUserKey');
  await Authorized.create([
    { userKey, description: 'isolated HTTP client A/B' },
    { userKey: otherKey, description: 'isolation check' }
  ]);
  await Promise.all([
    require('../src/models/UserSetLibrarySnapshot').init(),
    require('../src/models/UserSetLibraryBlob').init()
  ]);
  await mongoose.disconnect();
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    PORT: String(apiPort),
    API_PREFIX: '/frkbapi/v1',
    API_SECRET_KEY: apiKey,
    MONGODB_URI: uri,
    MONGODB_DATABASE: database,
    MONGODB_USERNAME: username,
    MONGODB_PASSWORD: password,
    SET_LIBRARY_BLOB_ROOT: path.join(root, 'set-blobs'),
    CURATED_LIBRARY_BLOB_ROOT: path.join(root, 'curated-blobs'),
    DEFAULT_MAX_SET_BLOB_BYTES_PER_USER: String(256 * 1024 * 1024),
    RATE_LIMIT_MAX: '100',
    RATE_LIMIT_WINDOW_MS: '60000',
    LOG_DIR: path.join(root, 'logs'),
    LOG_LEVEL: 'error',
    LOG_MINIMAL: 'true'
  };
  const actualBase = `http://127.0.0.1:${apiPort}`;
  const start = async () => {
    server = child(
      process.execPath,
      ['server.js'],
      { cwd: backendRoot, env },
      'api-process.log'
    );
    await waitFor(
      async () => {
        const res = await fetch(`${actualBase}/health`);
        assert.equal(res.status, 200);
      },
      'real API server',
      server
    );
  };
  await start();
  const fault = {
    stallNext: false,
    stalled: false,
    bytes: 0,
    resumedRanges: [],
    requests: 0
  };
  proxy = http.createServer(async (req, res) => {
    if (req.url === '/__test/stall-next-download') {
      fault.stallNext = true;
      fault.stalled = false;
      fault.bytes = 0;
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/__test/state') {
      res.end(JSON.stringify(fault));
      return;
    }
    fault.requests++;
    const isBlob =
      req.method === 'GET' && req.url.includes('/set-library-sync/blob/');
    if (isBlob && req.headers.range)
      fault.resumedRanges.push(req.headers.range);
    const stall = isBlob && fault.stallNext;
    if (stall) fault.stallNext = false;
    const upstream = http.request(
      `${actualBase}${req.url}`,
      { method: req.method, headers: req.headers },
      (incoming) => {
        res.writeHead(incoming.statusCode, incoming.headers);
        if (!stall) {
          incoming.pipe(res);
          return;
        }
        incoming.once('data', (chunk) => {
          res.write(chunk);
          incoming.pause();
          fault.stalled = true;
          fault.bytes = chunk.length;
        });
        res.on('close', () => incoming.destroy());
      }
    );
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${proxy.address().port}`;
  const prefix = '/frkbapi/v1/set-library-sync';
  const post = async (
    endpoint,
    body,
    key = userKey,
    authorization = apiKey
  ) => {
    const res = await fetch(actualBase + prefix + endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authorization}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ ...body, userKey: key })
    });
    return { status: res.status, json: await res.json() };
  };
  assert.equal((await post('/pull', {}, userKey, 'invalid')).status, 401);
  assert.equal((await post('/pull', {}, crypto.randomUUID())).status, 404);
  assert.equal((await post('/pull', {})).json.data.revision, 0);
  report.checks.push('real HTTP authentication and empty MongoDB snapshot');

  // Keep a partial upload on disk, restart the actual API process, then resume through client code.
  const resumeBytes = crypto.randomBytes(9 * 1024 * 1024 + 123);
  const resumeFile = path.join(root, 'resume-audio.bin');
  await fs.writeFile(resumeFile, resumeBytes);
  const resumeSha = crypto
    .createHash('sha256')
    .update(resumeBytes)
    .digest('hex');
  assert.equal(
    (await post('/blob/begin', { sha256: resumeSha, size: resumeBytes.length }))
      .status,
    200
  );
  const first = 1024 * 1024;
  const partial = await fetch(
    `${actualBase}${prefix}/blob/${resumeSha}?userKey=${userKey}&size=${resumeBytes.length}`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(first),
        'Content-Range': `bytes 0-${first - 1}/${resumeBytes.length}`
      },
      body: resumeBytes.subarray(0, first)
    }
  );
  assert.equal(partial.status, 200);
  await stop(server);
  await start();
  assert.equal(
    (await post('/blob/begin', { sha256: resumeSha, size: resumeBytes.length }))
      .json.data.uploadedBytes,
    first
  );
  report.checks.push('partial upload survives a real API process restart');

  const clientEnv = {
    ...process.env,
    FRKB_TEST_HTTP_BASE_URL: base,
    FRKB_TEST_HTTP_API_KEY: apiKey,
    FRKB_TEST_HTTP_USER_KEY: userKey,
    FRKB_TEST_HTTP_OTHER_KEY: otherKey,
    FRKB_TEST_HTTP_ROOT: path.join(root, 'clients'),
    FRKB_TEST_RESUME_FILE: resumeFile,
    FRKB_TEST_RESUME_SHA: resumeSha,
    CLOUD_SYNC_BASE_URL_PROD: base,
    CLOUD_SYNC_BASE_URL_DEV: base,
    CLOUD_SYNC_DISCOVERY_URL: '',
    CLOUD_SYNC_API_SECRET_KEY: apiKey
  };
  const client = child(
    process.execPath,
    [
      path.join(clientRoot, 'node_modules', 'vitest', 'vitest.mjs'),
      'run',
      'src/main/setLibrarySync/http.integration.spec.ts'
    ],
    { cwd: clientRoot, env: clientEnv },
    'client-integration.log'
  );
  const [exitCode] = await once(client, 'exit');
  await client.log();
  const clientOutput = await fs.readFile(
    path.join(root, 'client-integration.log'),
    'utf8'
  );
  console.log(clientOutput);
  assert.equal(
    exitCode,
    0,
    'real client / HTTP / MongoDB integration failed; inspect client-integration.log'
  );
  report.checks.push(
    'actual client sync engine and transfer functions against real HTTP / MongoDB'
  );
  report.checks.push(
    ...JSON.parse(
      await fs.readFile(path.join(root, 'clients', 'http-checks.json'), 'utf8')
    )
  );
  report.network = {
    requests: fault.requests,
    interruptedDownloadBytes: fault.bytes,
    resumedDownloads: fault.resumedRanges.filter((r) => r !== 'bytes=0-0'),
    rangeProbes: fault.resumedRanges.filter((r) => r === 'bytes=0-0').length
  };
  report.success = true;
}
main()
  .catch((error) => {
    report.error = error.message;
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (proxy) {
      proxy.closeAllConnections();
      await new Promise((resolve) => proxy.close(resolve));
    }
    await stop(server);
    if (mongo && mongo.exitCode === null) {
      let client;
      try {
        client = new mongoose.mongo.MongoClient(
          `mongodb://127.0.0.1:${mongo.spawnargs[mongo.spawnargs.indexOf('--port') + 1]}/`,
          { serverSelectionTimeoutMS: 500 }
        );
        await client.connect();
        await client.db('admin').command({ shutdown: 1 });
      } catch {
        /* MongoDB closes the socket when shutdown is accepted. */
      } finally {
        if (client) await client.close();
      }
      await Promise.race([once(mongo, 'exit'), delay(4000)]);
    }
    for (const process of children) await stop(process);
    if (root) {
      report.finishedAt = new Date().toISOString();
      await fs.writeFile(
        path.join(root, 'report.json'),
        JSON.stringify(report, null, 2)
      );
      console.log(`Report: ${path.join(root, 'report.json')}`);
    }
    await mongoose.disconnect();
  });
