import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const NODE = process.execPath;
const LEAD = fileURLToPath(new URL('./src/lead.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('./', import.meta.url));

function run(args) {
  return spawnSync(NODE, [LEAD, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
}

test('board --json 输出夹具看板且关键余料区间正确', () => {
  const r = run(['board', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const snap = JSON.parse(r.stdout);
  assert.equal(snap.seq, 7);
  const a = snap.ledger.drums.find((d) => d.drum === 'A');
  const b = snap.ledger.drums.find((d) => d.drum === 'B');
  assert.deepEqual(a.currentResidual, [0, 1]);
  assert.deepEqual(b.currentResidual, [0, 1]);
  assert.deepEqual(snap.eligible.map((e) => `${e.order.id}←${e.drum}`), ['Q←A']);
});

test('demo 命令端到端退出码 0 并打印全部自检通过', () => {
  const r = run(['demo']);
  assert.equal(r.status, 0, `stderr=${r.stderr}\nstdout tail=${r.stdout.slice(-2000)}`);
  assert.ok(r.stdout.includes('全部不变量校验通过。'));
  assert.ok(r.stdout.includes('Q→A#2'));
  assert.ok(r.stdout.includes('R→B#1'));
  assert.ok(r.stdout.includes('旧桶代次补记录'));
});

test('班长 CLI 持久化办理：assign 落盘、board 可查、不合格分派退出非零、route 接续', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drum-cli-'));
  try {
    const state = ['--state', dir];

    const assignQ = run(['assign', 'Q', 'A', ...state]);
    assert.equal(assignQ.status, 0, assignQ.stderr);
    assert.ok(assignQ.stdout.includes('ASG-0008'), assignQ.stdout);
    assert.ok(assignQ.stdout.includes('批次 Q → 桶 A#rev2'));

    const board = run(['board', '--json', ...state]);
    assert.equal(board.status, 0, board.stderr);
    const snap = JSON.parse(board.stdout);
    assert.equal(snap.assignments.filter((a) => a.status === 'active').length, 1);
    assert.equal(snap.assignments[0].order, 'Q');

    // B 对 R 尚未证空且无接管：拒绝并以退出码 1 结束。
    const badR = run(['assign', 'R', 'B', ...state]);
    assert.notEqual(badR.status, 0);
    assert.ok(badR.stderr.includes('NOT_ELIGIBLE'), badR.stderr);

    // A 交出后 W 空出，B 可转 W。
    const routeB = run(['route', 'B', 'W', ...state]);
    assert.equal(routeB.status, 0, routeB.stderr);
    assert.ok(routeB.stdout.includes('转站'), routeB.stdout);

    const board2 = run(['board', '--json', ...state]);
    const snap2 = JSON.parse(board2.stdout);
    assert.ok(snap2.routes.some((r) => r.drum === 'B' && r.station === 'W' && r.status === 'reserved'));
    // 拒绝的 R→B 没有留下分派。
    assert.equal(snap2.assignments.filter((a) => a.status === 'active').length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('replay-wire 命令经回环 TCP 接入并打印 7 条结果', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drum-cli-wire-'));
  try {
    const r = run(['replay-wire', '--state', dir]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /投递 7 条信封/);
    assert.ok(r.stdout.includes('STALE_GENERATION'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
