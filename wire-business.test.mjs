import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Workshop } from './src/engine.mjs';
import { MemoryJournal } from './src/journal.mjs';
import { loadWire, replayWireToEngine, feedRecordsOverTcp, decodeSessionChunks } from './src/wire.mjs';
import { readInput } from './input.mjs';
import { eqInterval } from './src/interval.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url));
const WIRE = fileURLToPath(new URL('./fixtures/wire.json', import.meta.url));

async function engineWithConfig() {
  const { records } = await readInput(FIXTURES);
  const config = { drums: records.drums, orders: records.orders, workstations: records.workstations };
  return new Workshop({ config, journal: new MemoryJournal() });
}

test('wire.json 分片拼接解码为 7 条信封，且与 records.json 事件同源', async () => {
  const wire = await loadWire(WIRE);
  assert.equal(wire.length, 2);
  const stream0 = decodeSessionChunks(wire[0]).trim().split('\n').map(JSON.parse);
  const stream1 = decodeSessionChunks(wire[1]).trim().split('\n').map(JSON.parse);
  assert.equal(stream0.length + stream1.length, 7);
  assert.deepEqual(stream0.map((e) => e.session), ['scale', 'A', 'weight-B']);
  assert.deepEqual(stream1.map((e) => e.session), ['W', 'W', 'W', 'S']);
});

test('经两次真实回环 TCP 连接回放 wire，业务状态与直接读 records 一致', async () => {
  const engine = await engineWithConfig();
  const wire = await loadWire(WIRE);
  const envelopes = await replayWireToEngine(engine, wire);

  assert.equal(envelopes.length, 7);
  const outcomeOf = (device, kind) => envelopes.find((e) => e.envelope.record.device === device && e.envelope.record.kind === kind)?.outcome;
  assert.equal(outcomeOf('scale', 'total').status, 'applied');
  assert.equal(outcomeOf('A', 'liner-read').status, 'applied');
  assert.equal(outcomeOf('weight-B', 'gross').status, 'applied');
  assert.equal(outcomeOf('W', 'received').status, 'applied');
  assert.equal(outcomeOf('W', 'drain').status, 'applied');
  assert.equal(outcomeOf('W', 'arrived').status, 'applied');
  // 最后一条 S 的旧代次 A rev1 被栅栏隔离。
  const last = envelopes.at(-1);
  assert.equal(last.envelope.record.device, 'S');
  assert.equal(last.outcome.status, 'fenced');
  assert.equal(last.outcome.code, 'STALE_GENERATION');

  const snap = engine.snapshot();
  assert.ok(eqInterval(snap.ledger.drums.find((d) => d.drum === 'A').currentResidual, [0, 1]));
  assert.ok(eqInterval(snap.ledger.drums.find((d) => d.drum === 'B').currentResidual, [0, 1]));
  assert.deepEqual(engine.eligiblePairs().map((e) => `${e.order.id}←${e.drum}`), ['Q←A']);

  // 与直接种子 records.json 的引擎做关键状态对照。
  const direct = await engineWithConfig();
  const { records } = await readInput(FIXTURES);
  await direct.seedFixtureEvents(records);
  assert.deepEqual(
    engine.snapshot().ledger.drums.map((d) => [d.drum, d.currentResidual]),
    direct.snapshot().ledger.drums.map((d) => [d.drum, d.currentResidual]),
  );
});

test('通用 TCP 推送通道可把后续设备证据送入同一引擎', async () => {
  const engine = await engineWithConfig();
  const outcomes = await feedRecordsOverTcp(engine, [
    // 先有带标签小秤读数（B 称时余料 [0,1]），卸出份额才能把当前余料收敛到 0。
    { device: 'weight-B', kind: 'gross', drum: 'B', cycle: 1, gross: [5, 5] },
    { device: 'W', kind: 'received', drum: 'B', rev: 1 },
    { device: 'W', kind: 'drain', drum: 'B', rev: 1, residue: [1, 1] },
    { device: 'W', kind: 'arrived', drum: 'B', rev: 1, intake: 'w-2' },
  ]);
  assert.equal(outcomes.length, 4);
  assert.ok(outcomes.every((o) => o.status === 'applied'));
  assert.ok(eqInterval(engine.snapshot().ledger.drums.find((d) => d.drum === 'B').currentResidual, [0, 0]));
});
