const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');

test('错误日志路由接受桌面端和旧版 Node 客户端，拒绝未认证和不支持的请求', async (t) => {
  const reportDir = await fs.mkdtemp(path.join(os.tmpdir(), 'frkb-error-reports-'));
  t.after(() => fs.rm(reportDir, { recursive: true, force: true }));
  process.env.ERROR_REPORT_DIR = reportDir;
  process.env.API_SECRET_KEY = 'local-error-report-test';

  const app = express();
  app.use('/frkbapi/v1/error-report', require('../src/routes/errorReport'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/frkbapi/v1/error-report/upload`;
  const body = '本地回归测试\n第二行';
  const upload = (userAgent, token = process.env.API_SECRET_KEY) => fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain',
      'User-Agent': userAgent,
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body
  });

  for (const userAgent of ['undici', 'node', 'node/22']) {
    const res = await upload(userAgent);
    assert.equal(res.status, 201);
    const { id } = await res.json();
    const filename = (await fs.readdir(reportDir)).find(name => name.endsWith(`_${id}.log`));
    assert.ok(filename);
    const saved = await fs.readFile(path.join(reportDir, filename), 'utf8');
    assert.ok(saved.endsWith(` ua=${userAgent}\n${body}`));
  }

  assert.equal((await upload('undici', '')).status, 401);
  const unsupported = await upload('undici-browser');
  assert.equal(unsupported.status, 403);
  assert.equal((await unsupported.json()).error, 'INVALID_CLIENT');
  assert.equal((await fs.readdir(reportDir)).length, 3);
});
