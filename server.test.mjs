import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Workshop } from './src/engine.mjs';
import { MemoryJournal } from './src/journal.mjs';
import { startApiServer } from './src/server.mjs';
import { readInput } from './input.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url));

async function withServer(fn) {
  const { records } = await readInput(FIXTURES);
  const config = { drums: records.drums, orders: records.orders, workstations: records.workstations };
  const engine = new Workshop({ config, journal: new MemoryJournal() });
  await engine.seedFixtureEvents(records);
  const started = await startApiServer(engine, { port: 0 });
  try {
    await fn(started.url, engine);
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
  }
}

test('HTTP 控制面：健康/看板/可交列表/命令/拒绝/接入', async () => {
  await withServer(async (base) => {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const state = await fetch(`${base}/api/state`).then((r) => r.json());
    assert.deepEqual(state.ledger.drums.find((d) => d.drum === 'A').currentResidual, [0, 1]);
    assert.deepEqual(state.eligible.map((e) => `${e.order.id}←${e.drum}`), ['Q←A']);

    // 班长分派 Q→A。
    const assigned = await fetch(`${base}/api/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'assign', args: { order: 'Q', drum: 'A' } }),
    }).then((r) => r.json());
    assert.equal(assigned.result.assignment.status, 'active');

    const eligible = await fetch(`${base}/api/eligible`).then((r) => r.json());
    assert.deepEqual(eligible, []);

    // 不合格分派返回 409 与稳定错误码。
    const bad = await fetch(`${base}/api/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'assign', args: { order: 'R', drum: 'B' } }),
    });
    assert.equal(bad.status, 409);
    const badBody = await bad.json();
    assert.equal(badBody.error, 'NOT_ELIGIBLE');

    // 设备记录接入端点。
    const ingest = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ record: { device: 'S', kind: 'arrived', drum: 'A', rev: 1, intake: 's-x', receivedLate: true } }),
    }).then((r) => r.json());
    assert.equal(ingest.outcomes[0].status, 'fenced');

    // 未知路由 404。
    const notFound = await fetch(`${base}/api/nope`);
    assert.equal(notFound.status, 404);
  });
});
