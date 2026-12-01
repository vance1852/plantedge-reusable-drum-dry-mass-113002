import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Workshop, BusinessError } from './src/engine.mjs';
import { MemoryJournal } from './src/journal.mjs';
import { readInput } from './input.mjs';
import { eqInterval } from './src/interval.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url));

async function fixtureEngine() {
  const { records } = await readInput(FIXTURES);
  const config = { drums: records.drums, orders: records.orders, workstations: records.workstations };
  const engine = new Workshop({ config, journal: new MemoryJournal() });
  await engine.seedFixtureEvents(records);
  return { engine, records, config };
}

async function customEngine(config, events = []) {
  const engine = new Workshop({ config, journal: new MemoryJournal() });
  for (const ev of events) await engine.ingest(ev);
  return engine;
}

async function rejectsCode(promiseFactory, code) {
  await assert.rejects(promiseFactory(), (err) => err instanceof BusinessError && err.code === code,
    `期望错误码 ${code}`);
}

test('夹具全量回放：A 可交 Q，B 不可交 R，唯一可办对是 Q←A', async () => {
  const { engine } = await fixtureEngine();
  const snap = engine.snapshot();
  const a = snap.ledger.drums.find((d) => d.drum === 'A');
  const b = snap.ledger.drums.find((d) => d.drum === 'B');
  assert.ok(eqInterval(a.currentResidual, [0, 1]));
  assert.ok(eqInterval(b.currentResidual, [0, 1]));

  const qA = engine.evaluate('Q', 'A');
  assert.equal(qA.pass, true);
  assert.deepEqual(qA.blockers, []);

  const rB = engine.evaluate('R', 'B');
  assert.equal(rB.gates.clear.pass, false);
  assert.equal(rB.gates.liner.pass, true);
  assert.equal(rB.gates.authority.pass, false);
  assert.deepEqual(rB.blockers.sort(), ['CLEAR_RESIDUE_ABOVE_LIMIT', 'NO_TRANSFERABLE_CUSTODY']);

  const rA = engine.evaluate('R', 'A');
  assert.equal(rA.gates.liner.pass, false);

  const eligible = engine.eligiblePairs().map((e) => `${e.order.id}←${e.drum}`);
  assert.deepEqual(eligible, ['Q←A']);

  // 旧代次 S 补记录已隔离，且没有产生 S 对 A#1 的接管。
  assert.equal(engine.state.stale.length, 1);
  assert.equal(engine.state.stale[0].code, 'STALE_GENERATION');
  assert.equal(engine.state.custody['A#1'], undefined);
  assert.equal(engine.state.custody['A#2'].station, 'W');
});

test('三闸任一不成立都拒绝分派，且错误码可区分', async () => {
  const { engine } = await fixtureEngine();
  await rejectsCode(() => engine.execute('assign', { order: 'R', drum: 'B' }), 'NOT_ELIGIBLE');
  await rejectsCode(() => engine.execute('assign', { order: 'R', drum: 'A' }), 'NOT_ELIGIBLE');
  await rejectsCode(() => engine.execute('assign', { order: 'Q', drum: 'B' }), 'NOT_ELIGIBLE');
  // 未登记订单/桶。
  await rejectsCode(() => engine.execute('assign', { order: 'Z', drum: 'A' }), 'UNKNOWN_ORDER');
});

test('分派 Q→A 成功后独占：同单重试幂等，他单抢桶被拒，批次不可重复分派', async () => {
  const { engine } = await fixtureEngine();
  const r1 = await engine.execute('assign', { order: 'Q', drum: 'A' });
  assert.equal(r1.assignment.status, 'active');
  assert.equal(r1.assignment.key, 'A#2');
  assert.equal(engine.state.drumClaims['A#2'].order, 'Q');
  assert.equal(engine.state.orderAssignments.Q, r1.assignment.id);

  // 台位槽位随交出释放（W 中 A 变为 released）。
  assert.equal(engine.state.slots.W.items.filter((i) => i.key === 'A#2' && i.status === 'present').length, 0);

  const r2 = await engine.execute('assign', { order: 'Q', drum: 'A' });
  assert.equal(r2.assignment.id, r1.assignment.id);
  assert.equal(engine.state.assignments.filter((a) => a.order === 'Q' && a.status === 'active').length, 1);

  await rejectsCode(() => engine.execute('hold-send', { order: 'Q', drum: 'A' }), 'ORDER_ALREADY_ASSIGNED');
  await rejectsCode(() => engine.execute('assign', { order: 'R', drum: 'A' }), 'NOT_ELIGIBLE');

  // 取消分派后释放独占（班长纠错路径）。
  await engine.execute('cancel-assignment', { order: 'Q' });
  assert.equal(engine.state.assignments[0].status, 'cancelled');
  assert.equal(engine.state.drumClaims['A#2'], undefined);
});

test('两处当前代次都声称接管同一桶：产生冲突阻塞而不是第二次分派', async () => {
  const { engine } = await fixtureEngine();
  await engine.execute('assign', { order: 'Q', drum: 'A' });
  // 另一处（S）发来一条当前 rev2 的实收 + 站点“净空结论”。
  const outcome = await engine.ingest(
    { device: 'S', kind: 'arrived', drum: 'A', rev: 2, intake: 's-1' },
    { source: 'rogue-site' },
  );
  assert.equal(outcome.status, 'applied');
  assert.equal(outcome.code, 'CUSTODY_CONFLICT');
  await engine.ingest({ device: 'S', kind: 'clear-claim', drum: 'A', rev: 2, empty: true }, { source: 'rogue-site' });

  const ev = engine.evaluate('Q', 'A');
  assert.equal(ev.gates.authority.pass, false);
  assert.ok(ev.gates.authority.conflict);
  const snap = engine.snapshot();
  assert.ok(snap.blockers.some((b) => b.type === 'custody-conflict'));
  // 分派仍然只有 Q→A 一条，没有因 S 的结论再派一次。
  assert.equal(engine.state.assignments.filter((a) => a.status === 'active').length, 1);
  assert.equal(engine.state.claims.length, 1, '站点净空结论只存档');

  // 班长裁决保留 W 接管后，权威闸恢复。
  await engine.execute('resolve-custody', { key: 'A#2', keepStation: 'W' });
  assert.equal(engine.state.custody['A#2'].station, 'W');
  assert.equal(engine.evaluate('Q', 'A').gates.authority.pass, true);
});

test('只见倒空命令：份额与物权保留、余料区间不变；实卸证据到来后才核销', async () => {
  const { engine } = await fixtureEngine();
  const before = engine.snapshot().ledger.drums.find((d) => d.drum === 'B').currentResidual;
  const cmd = await engine.ingest({ device: 'W', kind: 'drain-command', drum: 'B', rev: 1, amount: [4, 4], by: 'leader' });
  assert.equal(cmd.code, 'DRAIN_COMMAND_HELD');
  const afterCmd = engine.snapshot().ledger.drums.find((d) => d.drum === 'B').currentResidual;
  assert.deepEqual(afterCmd, before, '命令不得改变实测余料区间');

  const holdRow = engine.state.shareRows.find((r) => r.kind === 'drain-hold');
  assert.ok(holdRow);
  assert.equal(holdRow.status, 'pending');
  assert.equal(holdRow.owner, '共用桶池', '物权方保留');
  assert.ok(engine.snapshot().blockers.some((b) => b.type === 'drain-command-pending'));

  // 实卸承接量 + 下一站实收齐备。
  await engine.ingest({ device: 'W', kind: 'drain', drum: 'B', rev: 1, residue: [1, 1], receiver: 'catcher-w' });
  await engine.ingest({ device: 'W', kind: 'arrived', drum: 'B', rev: 1, intake: 'w-2' });
  const finalBand = engine.snapshot().ledger.drums.find((d) => d.drum === 'B').currentResidual;
  assert.ok(eqInterval(finalBand, [0, 0]), JSON.stringify(finalBand));

  const drainRow = engine.state.shareRows.find((r) => r.kind === 'discharged' && r.drum === 'B');
  assert.equal(drainRow.mass[0], 1);
  assert.equal(drainRow.owner, '共用桶池', '实卸后份额流水仍带原物权');
  assert.equal(holdRow.status, 'confirmed', '待执行命令被实卸证据闭环');
});

test('工位有限：适配与槽位同时约束转站；A 交出后 W 才能接 B，S 不收 Y', async () => {
  const { engine } = await fixtureEngine();
  // 初始 W 槽位被 A#2 实际占用（1/1）。
  await rejectsCode(() => engine.execute('route', { drum: 'B', station: 'W' }), 'STATION_FULL');
  // S 只适配 X。
  await rejectsCode(() => engine.execute('route', { drum: 'B', station: 'S' }), 'ADAPTER_MISMATCH');
  // 未知工位。
  await rejectsCode(() => engine.execute('route', { drum: 'B', station: 'Z' }), 'UNKNOWN_STATION');

  // A 经三闸分派给 Q，释放 W。
  await engine.execute('assign', { order: 'Q', drum: 'A' });
  const route = await engine.execute('route', { drum: 'B', station: 'W' });
  assert.equal(route.route.status, 'reserved');
  assert.equal(engine.state.slots.W.items.find((i) => i.key === 'B#1').status, 'reserved');
  // 重复路由幂等。
  const again = await engine.execute('route', { drum: 'B', station: 'W' });
  assert.equal(again.route.id, route.route.id);
  // 槽位视图正确。
  const w = engine.snapshot().stations.find((s) => s.station === 'W');
  assert.equal(w.capacity, 1);
  assert.equal(w.free, 0, 'B 的预留占槽');
});

test('可证空桶仅凭退收登记即可持有送用请求，不占倒空台位', async () => {
  const config = {
    drums: { C: { rev: 1, liner: 'X', tare: [5, 6] } },
    orders: [{ id: 'P', liner: 'X', maxResidue: 0 }],
    workstations: { T: { types: ['X'], slots: 1 } },
  };
  const engine = await customEngine(config, [
    { device: 'C', kind: 'liner-read', rev: 1, liner: 'X' },
    { device: 'scale', kind: 'gross', drum: 'C', cycle: 1, gross: [5, 5] },
    { device: 'gate', kind: 'received', drum: 'C', rev: 1 },
  ]);
  const ev = engine.evaluate('P', 'C');
  assert.ok(ev.pass, JSON.stringify(ev.gates));
  assert.ok(eqInterval(ev.residual, [0, 0]));
  const hold = await engine.execute('hold-send', { order: 'P', drum: 'C' });
  assert.equal(hold.request.status, 'held');
  // T 站没有任何占用。
  assert.equal(engine.state.slots.T.items.length, 0);
  // 持有的桶不能再被别的路径重复持有（构造第二个订单）。
  engine.config.orders.push({ id: 'P2', liner: 'X', maxResidue: 0 });
  await rejectsCode(() => engine.execute('hold-send', { order: 'P2', drum: 'C' }), 'DRUM_ALREADY_CLAIMED');
  // 送用请求可转正式分派。
  const asg = await engine.execute('assign', { order: 'P', drum: 'C' });
  assert.equal(asg.assignment.convertedFromSend, true);
});

test('组合再称用新读数收紧欠定区间，使受影响订单重新可判', async () => {
  const config = {
    drums: { C: { rev: 1, liner: 'X', tare: [5, 6] }, D: { rev: 1, liner: 'Y', tare: [4, 5] } },
    orders: [{ id: 'P', liner: 'X', maxResidue: 1 }],
    workstations: { W: { types: ['X', 'Y'], slots: 2 } },
  };
  const engine = await customEngine(config, [
    { device: 'scale', kind: 'total', cycle: 1, drums: ['C', 'D'], gross: [12, 13] },
    { device: 'gate', kind: 'received', drum: 'C', rev: 1 },
  ]);
  assert.equal(engine.evaluate('P', 'C').gates.clear.pass, false, '只有组总重时 C 上界过宽');
  const task = await engine.execute('reweigh', { drums: ['C', 'D'], cycle: 3 });
  assert.equal(task.task.cycle, '3');
  assert.ok(engine.snapshot().blockers.some((b) => b.type === 'reweigh-requested'));
  // 再称：C 的带标签小秤给出 [5,6]，把 C 余料压到 [0,1]。
  await engine.ingest({ device: 'weight-C', kind: 'gross', drum: 'C', cycle: 3, gross: [5, 6] });
  const ev = engine.evaluate('P', 'C');
  assert.ok(ev.gates.clear.pass, true, JSON.stringify(ev.gates.clear));
  assert.equal(ev.pass, true);
  const asg = await engine.execute('assign', { order: 'P', drum: 'C' });
  assert.equal(asg.assignment.status, 'active');
});

test('内胆装脱直接改变相容闸；重新实读安装后恢复', async () => {
  const { engine } = await fixtureEngine();
  assert.equal(engine.evaluate('Q', 'A').gates.liner.pass, true);
  await engine.ingest({ device: 'A', kind: 'liner-remove', drum: 'A', rev: 2 });
  assert.equal(engine.evaluate('Q', 'A').gates.liner.pass, false);
  await engine.ingest({ device: 'A', kind: 'liner-install', rev: 2, liner: 'X' });
  assert.equal(engine.evaluate('Q', 'A').gates.liner.pass, true);
});

test('未知记录种类不击穿引擎，记为 rejected 审计', async () => {
  const { engine } = await fixtureEngine();
  const out = await engine.ingest({ device: 'x', kind: 'teleport' });
  assert.equal(out.status, 'rejected');
  assert.equal(out.code, 'UNKNOWN_KIND');
  assert.ok(engine.state.audit.some((a) => a.code === 'UNKNOWN_KIND'));
});

test('班长知悉旧代次记录后 blocker 带 acknowledged 标记', async () => {
  const { engine } = await fixtureEngine();
  await engine.execute('ack', { ref: 'stale:7' });
  const b = engine.snapshot().blockers.find((x) => x.type === 'stale-generation-record');
  assert.equal(b.acknowledged, true);
});

test('业务错误带稳定 code，CLI/API 可据此映射', () => {
  const err = new BusinessError('STATION_FULL', '满');
  assert.equal(err.code, 'STATION_FULL');
  assert.equal(err instanceof Error, true);
});
