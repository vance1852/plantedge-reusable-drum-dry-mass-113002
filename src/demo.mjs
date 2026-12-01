// 本地联调主剧本：
//  1) 用 fixtures/wire.json 的两次真实 TCP 连接把 7 条设备报文送入业务引擎；
//  2) 班长核对余料账与三闸，把可证净空的 A(rev2/X) 分派给 Q；
//  3) 重开服务（从 JSONL 日志重放），再投递一条 S 站旧代次 A rev1 迟到补记录，
//     验证代次栅栏不冲销在用分派；
//  4) B(rev1/Y) 对 R(maxResidue=0) 余料上界为 1，转适配的 W 站（X/Y 均可），
//     经 TCP 接入 received/drain[1]/arrived 证据，守恒后 B 余料 [0,0]；
//  5) 先持有 R 的可证空桶送用请求，再转正式分派；第三次重开核验持久化。

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Workshop, BusinessError } from './engine.mjs';
import { loadWire, replayWireToEngine, feedRecordsOverTcp } from './wire.mjs';
import { eqInterval } from './interval.mjs';

export const FIXTURES_DIR = fileURLToPath(new URL('../fixtures', import.meta.url));
export const WIRE_PATH = join(FIXTURES_DIR, 'wire.json');

// 联调中由模拟设备后续回报的 B 桶证据（通过回环 TCP 发送，不是直接改状态）。
export const FOLLOW_UP_B_EVENTS = [
  { device: 'W', kind: 'received', drum: 'B', rev: 1 },
  { device: 'W', kind: 'drain', drum: 'B', rev: 1, residue: [1, 1], receiver: 'catcher-w' },
  { device: 'W', kind: 'arrived', drum: 'B', rev: 1, intake: 'w-2' },
];

async function expectReject(label, fn, code) {
  try {
    await fn();
    return { name: label, ok: false, detail: '应当被拒绝但成功了' };
  } catch (err) {
    const ok = err instanceof BusinessError && (!code || err.code === code);
    return { name: label, ok, detail: `${err.code}: ${err.message}` };
  }
}

export async function runDemo(options = {}) {
  const keepDir = options.stateDir ?? null;
  const stateDir = keepDir ?? await mkdtemp(join(tmpdir(), 'drum-return-demo-'));
  const checks = [];
  const addCheck = (name, ok, detail = '') => checks.push({ name, ok: !!ok, detail });

  try {
    const wire = await loadWire(WIRE_PATH);

    // ---- 阶段 1：TCP 回放两连接报文 ----
    const engine = await Workshop.fromFixtures({ stateDir, folder: FIXTURES_DIR });
    const envelopes = await replayWireToEngine(engine, wire);
    addCheck('TCP 两连接共投递 7 条信封', envelopes.length === 7, `实际 ${envelopes.length}`);
    const fenced = envelopes.filter((e) => e.outcome?.status === 'fenced');
    addCheck('S 站 A rev1 迟到补记录被代次栅栏隔离', fenced.length === 1 && fenced[0].outcome.code === 'STALE_GENERATION',
      fenced.map((f) => `${f.envelope.record.device}/${f.envelope.record.drum}#${f.envelope.record.rev}:${f.outcome.code}`).join('; '));

    const board1 = engine.snapshot();
    const bandA1 = board1.ledger.drums.find((d) => d.drum === 'A')?.currentResidual ?? null;
    const bandB1 = board1.ledger.drums.find((d) => d.drum === 'B')?.currentResidual ?? null;
    addCheck('A(rev2) 经合秤+独立B秤+卸出守恒后余料 [0,1]', eqInterval(bandA1, [0, 1]), JSON.stringify(bandA1));
    addCheck('B(rev1) 独立小秤+空重区间余料 [0,1]（未把组余量全压给最轻桶）', eqInterval(bandB1, [0, 1]), JSON.stringify(bandB1));

    const evQA = engine.evaluate('Q', 'A');
    addCheck('Q←A 三闸同时通过', evQA.pass, JSON.stringify({ clear: evQA.gates.clear.pass, liner: evQA.gates.liner.pass, authority: evQA.gates.authority.pass }));
    const evRB = engine.evaluate('R', 'B');
    addCheck('R←B 净空闸 fail-closed（上界 1 > 0）且无接管证据', !evRB.pass && evRB.gates.clear.pass === false && evRB.gates.authority.pass === false,
      evRB.blockers.join(','));
    const evRA = engine.evaluate('R', 'A');
    addCheck('R 要 Y 内胆，A 为 X：内胆闸拒绝', !evRA.gates.liner.pass);

    // ---- 阶段 2：班长把 A 派给 Q ----
    const asgQ = await engine.execute('assign', { order: 'Q', drum: 'A' });
    addCheck('班长办理 Q→A 分派成功', asgQ.assignment?.status === 'active' && asgQ.assignment.id === 'ASG-0008', asgQ.assignment?.id);
    addCheck('分派后 A 的 W 槽位释放', !engine.state.slots.W.items.some((i) => i.key === 'A#2' && i.status === 'present'),
      JSON.stringify(engine.state.slots.W.items));

    // 同单同桶重试必须幂等：返回同一分派，不得产生第二条有效分派。
    const retryQ = await engine.execute('assign', { order: 'Q', drum: 'A' });
    const qAssignments = engine.state.assignments.filter((a) => a.order === 'Q' && a.status === 'active');
    addCheck('重复办理 Q→A 幂等且只有一条有效分派',
      retryQ.assignment?.id === 'ASG-0008' && qAssignments.length === 1,
      `retry=${retryQ.assignment?.id} active=${qAssignments.map((a) => a.id).join(',')}`);
    const stealA = await expectReject('R 抢派 A 被拒（内胆不相容）', () => engine.execute('assign', { order: 'R', drum: 'A' }), 'NOT_ELIGIBLE');
    addCheck('跨单抢派同一桶被三闸挡住', stealA.ok, stealA.detail);

    // ---- 阶段 3：重开服务 ----
    const engine2 = await Workshop.fromFixtures({ stateDir, folder: FIXTURES_DIR });
    const restoredQ = engine2.state.assignments.find((a) => a.order === 'Q' && a.status === 'active');
    addCheck('重开后 Q→A 在用分派完整恢复', !!restoredQ && restoredQ.drum === 'A' && restoredQ.key === 'A#2', restoredQ?.id);
    addCheck('重开后 A 独占权恢复', engine2.state.drumClaims['A#2']?.order === 'Q');

    // 重开后才到达的旧代次补记录（S 站，A rev1，新 intake），走真实 TCP。
    const lateStale = [{ device: 'S', kind: 'arrived', drum: 'A', rev: 1, intake: 's-9', receivedLate: true }];
    const staleOutcomes = await feedRecordsOverTcp(engine2, lateStale, { session: 'S-restart' });
    addCheck('重开后旧代次补记录被隔离', staleOutcomes[0]?.status === 'fenced' && staleOutcomes[0].code === 'STALE_GENERATION',
      JSON.stringify(staleOutcomes[0]));
    const qStill = engine2.state.assignments.find((a) => a.order === 'Q' && a.status === 'active');
    addCheck('旧代次补记录没有冲销 Q→A 分派', !!qStill && qStill.id === restoredQ.id && engine2.state.custody['A#2']?.station === 'W',
      `custody A#2=${JSON.stringify(engine2.state.custody['A#2'])}`);
    addCheck('A 当前代次仍为 rev2（未被 rev1 回写）', engine2.state.currentRev.A === 2);
    addCheck('隔离的旧代次记录累计 2 条（fixture 1 + 重开后 1）', engine2.state.stale.length === 2, `stale=${engine2.state.stale.length}`);

    // ---- 阶段 4：B 转适配倒空站 W ----
    const route = await engine2.execute('route', { drum: 'B', station: 'W' });
    addCheck('B 转 W（适配 Y，A 交出后槽位空闲）', /^RTE-\d+$/.test(route.route?.id ?? '') && route.route?.status === 'reserved', route.route?.id);
    const badRoute = await expectReject('B 转只收 X 的 S 被适配闸拒绝', () => engine2.execute('route', { drum: 'B', station: 'S' }), 'ADAPTER_MISMATCH');
    addCheck('工位适配约束生效（S 不收 Y）', badRoute.ok, badRoute.detail);

    // 设备后续证据经 TCP 接入。
    const bOutcomes = await feedRecordsOverTcp(engine2, FOLLOW_UP_B_EVENTS, { session: 'W-followup' });
    addCheck('B 的 received/drain/arrived 三证据全部受理', bOutcomes.length === 3 && bOutcomes.every((o) => o.status === 'applied'),
      bOutcomes.map((o) => `${o.kind}:${o.status}/${o.code}`).join('; '));
    const board2 = engine2.snapshot();
    const bandB2 = board2.ledger.drums.find((d) => d.drum === 'B').currentResidual;
    addCheck('B 实卸 1 份额并守恒后余料 [0,0]（证空）', eqInterval(bandB2, [0, 0]), JSON.stringify(bandB2));
    const evRB2 = engine2.evaluate('R', 'B');
    addCheck('R←B 三闸全部通过', evRB2.pass, JSON.stringify(evRB2.gates));
    const wSlotB = engine2.state.slots.W.items.find((i) => i.key === 'B#1');
    addCheck('B 在 W w-2 实际接管并转为 present', wSlotB?.status === 'present' && wSlotB.intake === 'w-2', JSON.stringify(wSlotB));

    // 裸倒空命令保留份额/物权的专项：命令金额 [3,3] 只是待执行意图，
    // 没有实卸承接量，绝不能用它核销 A 的实测余料区间。
    const cmdOutcome = await engine2.ingest({ device: 'W', kind: 'drain-command', drum: 'A', rev: 2, amount: [3, 3] }, { source: 'demo:bare-command' });
    addCheck('只见倒空命令时登记为 DRAIN_COMMAND_HELD 且不改动余料', cmdOutcome.code === 'DRAIN_COMMAND_HELD', cmdOutcome.code);
    const aBandAfterCmd = engine2.snapshot().ledger.drums.find((d) => d.drum === 'A').currentResidual;
    addCheck('倒空命令（含意图份额 3）没有核销 A 的份额区间', eqInterval(aBandAfterCmd, [0, 1]), JSON.stringify(aBandAfterCmd));

    // ---- 阶段 5：R 的可证空桶送用请求 → 正式分派 ----
    const holdR = await engine2.execute('hold-send', { order: 'R', drum: 'B' });
    addCheck('班长先持有 R←B 送用请求', /^SND-\d+$/.test(holdR.request?.id ?? '') && holdR.request?.status === 'held', holdR.request?.id);
    const assignR = await engine2.execute('assign', { order: 'R', drum: 'B' });
    addCheck('送用请求转正式分派 R→B', assignR.assignment?.status === 'active' && assignR.assignment.convertedFromSend === true, assignR.assignment?.id);

    // ---- 阶段 6：第三次重开，全部单据重建 ----
    const engine3 = await Workshop.fromFixtures({ stateDir, folder: FIXTURES_DIR });
    const active = engine3.state.assignments.filter((a) => a.status === 'active').map((a) => `${a.order}→${a.drum}#${a.rev}`).sort();
    addCheck('第三次重开后两单分派完整且各只一桶', JSON.stringify(active) === JSON.stringify(['Q→A#2', 'R→B#1']), JSON.stringify(active));
    addCheck('重开后无未决跨站接管冲突', engine3.state.custodyConflicts.every((c) => c.resolved));
    const snap3 = engine3.snapshot();
    addCheck('重开后最终余料账 A=[0,1] B=[0,0]',
      eqInterval(snap3.ledger.drums.find((d) => d.drum === 'A').currentResidual, [0, 1]) &&
      eqInterval(snap3.ledger.drums.find((d) => d.drum === 'B').currentResidual, [0, 0]));
    const dischargedRows = snap3.shareRows.filter((r) => r.kind === 'discharged').map((r) => `${r.drum}:${r.mass[0]}-${r.mass[1]}→${r.to}`);
    addCheck('实卸份额流水保留（A 2 到承接 W、B 1 到 catcher-w）',
      dischargedRows.some((x) => x.startsWith('A:2-2')) && dischargedRows.some((x) => x.startsWith('B:1-1')),
      dischargedRows.join(' | '));

    const ok = checks.every((c) => c.ok);
    return { ok, checks, stateDir, board1, boardFinal: snap3, boards: { board1, board2 }, engine: engine3, cleanup: async () => { if (!keepDir) await rm(stateDir, { recursive: true, force: true }); } };
  } catch (err) {
    if (!keepDir) await rm(stateDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}
