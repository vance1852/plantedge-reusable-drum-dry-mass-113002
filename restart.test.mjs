import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Workshop } from './src/engine.mjs';
import { runDemo } from './src/demo.mjs';
import { readInput } from './input.mjs';
import { eqInterval } from './src/interval.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url));

test('重开服务：JSONL 重放恢复分派；重开后旧代次补记录不能冲销在用分派', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drum-restart-'));
  try {
    const { records } = await readInput(FIXTURES);

    // 第一次服务：读入夹具事件并办理 Q→A。
    const ws1 = await Workshop.fromFixtures({ stateDir: dir, folder: FIXTURES });
    await ws1.seedFixtureEvents(records);
    const asg = await ws1.execute('assign', { order: 'Q', drum: 'A' });
    assert.equal(asg.assignment.id, 'ASG-0008');
    const journalText = await readFile(join(dir, 'journal.jsonl'), 'utf8');
    assert.ok(journalText.split('\n').filter(Boolean).length >= 8);

    // 重开：全新引擎从同一日志重放。
    const ws2 = await Workshop.fromFixtures({ stateDir: dir, folder: FIXTURES });
    const restored = ws2.state.assignments.find((a) => a.order === 'Q' && a.status === 'active');
    assert.ok(restored, '分派必须随日志恢复');
    assert.equal(restored.id, 'ASG-0008');
    assert.equal(ws2.state.drumClaims['A#2'].ref, 'ASG-0008');
    assert.ok(eqInterval(ws2.snapshot().ledger.drums.find((d) => d.drum === 'A').currentResidual, [0, 1]));

    // 重开后到达的旧代次补记录（S 站 A rev1，带迟到标记）。
    const outcome = await ws2.ingest(
      { device: 'S', kind: 'arrived', drum: 'A', rev: 1, intake: 's-77', receivedLate: true },
      { source: 'post-restart-sync' },
    );
    assert.equal(outcome.status, 'fenced');
    assert.equal(outcome.code, 'STALE_GENERATION');

    // 在用分派与当前接管原样保留。
    const still = ws2.state.assignments.find((a) => a.order === 'Q' && a.status === 'active');
    assert.equal(still.id, 'ASG-0008');
    assert.equal(ws2.state.currentRev.A, 2);
    assert.equal(ws2.state.custody['A#2'].station, 'W');
    assert.equal(ws2.state.custody['A#1'], undefined);

    // 再次重开：补记录也在日志里，但依旧被栅栏隔离。
    const ws3 = await Workshop.fromFixtures({ stateDir: dir, folder: FIXTURES });
    assert.equal(ws3.state.stale.length, 2); // 夹具原 S rev1 + 重开后补记录
    assert.equal(ws3.state.assignments.filter((a) => a.status === 'active').length, 1);
    assert.equal(ws3.state.custody['A#2'].station, 'W');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('完整本地联调剧本（TCP 回放+班长办理+重启+后续证据）全部不变量通过', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drum-demo-test-'));
  try {
    const result = await runDemo({ stateDir: dir });
    assert.equal(result.ok, true, result.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join('\n'));
    assert.ok(result.checks.length >= 25);
    assert.ok(result.checks.every((c) => c.ok));
    // 第三次重开后的终态。
    const reopened = await Workshop.fromFixtures({ stateDir: dir, folder: FIXTURES });
    const active = reopened.state.assignments.filter((a) => a.status === 'active').map((a) => `${a.order}:${a.drum}`).sort();
    assert.deepEqual(active, ['Q:A', 'R:B']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
