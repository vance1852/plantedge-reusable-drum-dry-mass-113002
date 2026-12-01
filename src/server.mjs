// 本地 HTTP 联调控制面（仅回环/本机）：
//   GET  /api/health            健康检查
//   GET  /api/state             班长完整看板快照（JSON）
//   GET  /api/ledger            余料账
//   GET  /api/eligible          当前三闸通过且未被占用的 订单←桶
//   POST /api/ingest            投递单条设备记录 {record} 或批量 {records:[...]}
//   POST /api/command           班长命令 {name, args}
//   POST /api/wire-replay       经回环 TCP 回放 fixtures/wire.json 两连接报文
//
// 设备侧的真实 TCP 接入在 src/wire.mjs；HTTP 只是班长/联调脚本的操作入口。

import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { replayWireToEngine } from './wire.mjs';
import { BusinessError, Workshop } from './engine.mjs';
import { readInput } from '../input.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const FIXTURES_DIR = join(REPO_ROOT, 'fixtures');

const MAX_BODY = 4 * 1024 * 1024;

function sendJson(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new BusinessError('BODY_TOO_LARGE', '请求体超过 4MiB');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createApiServer(engine, { wirePath = null } = {}) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    try {
      if (req.method === 'GET' && path === '/api/health') {
        return sendJson(res, 200, { ok: true, seq: engine.state.seq });
      }
      if (req.method === 'GET' && path === '/api/state') {
        return sendJson(res, 200, engine.snapshot());
      }
      if (req.method === 'GET' && path === '/api/ledger') {
        return sendJson(res, 200, engine.snapshot().ledger);
      }
      if (req.method === 'GET' && path === '/api/eligible') {
        return sendJson(res, 200, engine.eligiblePairs());
      }
      if (req.method === 'POST' && path === '/api/ingest') {
        const body = await readBody(req);
        const records = Array.isArray(body.records) ? body.records : body.record ? [body.record] : [];
        if (!records.length) throw new BusinessError('BAD_REQUEST', '需要 {record} 或 {records:[]}');
        const outcomes = [];
        for (const record of records) outcomes.push(await engine.ingest(record, { source: 'http-api' }));
        return sendJson(res, 200, { outcomes, snapshot: engine.snapshot() });
      }
      if (req.method === 'POST' && path === '/api/command') {
        const body = await readBody(req);
        const name = body.name ?? body.command?.name;
        const args = body.args ?? body.command?.args ?? {};
        if (!name) throw new BusinessError('BAD_REQUEST', '需要 {name, args}');
        const result = await engine.execute(name, args);
        return sendJson(res, 200, { ok: true, result });
      }
      if (req.method === 'POST' && path === '/api/wire-replay') {
        const path0 = wirePath ?? join(process.cwd(), 'fixtures', 'wire.json');
        const wire = JSON.parse(await readFile(path0, 'utf8'));
        const envelopes = await replayWireToEngine(engine, wire);
        return sendJson(res, 200, {
          delivered: envelopes.length,
          outcomes: envelopes.map((e) => ({ session: e.envelope.session, kind: e.envelope.record.kind, status: e.outcome?.status, code: e.outcome?.code })),
          snapshot: engine.snapshot(),
        });
      }
      sendJson(res, 404, { error: 'not-found', path });
    } catch (err) {
      const status = err instanceof BusinessError && ['NOT_ELIGIBLE', 'DRUM_ALREADY_CLAIMED', 'ORDER_ALREADY_ASSIGNED', 'STATION_FULL', 'ADAPTER_MISMATCH', 'UNKNOWN_ORDER', 'UNKNOWN_DRUM'].includes(err.code)
        ? 409
        : err.code === 'BAD_REQUEST' || err.code === 'BAD_RECORD' ? 400 : 500;
      sendJson(res, status, { error: err.code ?? 'INTERNAL', message: err.message, details: err.details ?? null });
    }
  });
  return server;
}

export function startApiServer(engine, options = {}) {
  const { host = '127.0.0.1', port = 8787, wirePath = null } = options;
  const server = createApiServer(engine, { wirePath });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({ server, host: address.address, port: address.port, url: `http://${address.address}:${address.port}` });
    });
  });
}

// 直接 `node src/server.mjs [--port 8787] [--host 127.0.0.1] [--state DIR] [--folder DIR]`。
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const opts = { port: 8787, host: '127.0.0.1', stateDir: join(REPO_ROOT, '.runtime', 'workshop'), folder: FIXTURES_DIR };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (!key) continue;
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    if (key === 'port') opts.port = Number(value);
    else if (key === 'host') opts.host = String(value);
    else if (key === 'state') opts.stateDir = String(value);
    else if (key === 'folder') opts.folder = String(value);
  }
  const { records } = await readInput(opts.folder);
  const engine = await Workshop.fromFixtures({ stateDir: opts.stateDir, folder: opts.folder });
  if (engine.state.seq === 0) await engine.seedFixtureEvents(records);
  const started = await startApiServer(engine, { host: opts.host, port: opts.port, wirePath: join(opts.folder, 'wire.json') });
  console.log(`退收业务 API 已启动：${started.url}（state=${opts.stateDir}，Ctrl+C 停止）`);
  console.log('  GET /api/state | /api/ledger | /api/eligible；POST /api/ingest | /api/command | /api/wire-replay');
  const shutdown = () => started.server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
