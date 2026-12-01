import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileWeights, clearGate } from './src/reconcile.mjs';
import { eqInterval } from './src/interval.mjs';

// 与 fixtures/records.json 同构的证据（直接喂给纯求解器）。
function fixtureEvidence(overrides = {}) {
  return {
    currentRev: { A: 2, B: 1 },
    gens: {
      'A#2': { drum: 'A', rev: 2, liner: 'X', tare: [5, 6] },
      'B#1': { drum: 'B', rev: 1, liner: 'Y', tare: [4, 5] },
    },
    groups: [
      { seq: 0, cycle: 2, drums: ['A', 'B'], gross: [12, 13], bindings: { A: 2, B: 1 } },
    ],
    soloWeights: [
      { seq: 2, drum: 'B', rev: 1, cycle: 2, gross: [5, 5] },
    ],
    drains: [
      { seq: 4, key: 'A#2', drum: 'A', rev: 2, amount: [2, 2] },
    ],
    ...overrides,
  };
}

test('夹具数值：合秤组 + B 独立小秤 + A 实卸份额，解出可靠余料区间', () => {
  const rec = reconcileWeights(fixtureEvidence());
  assert.equal(rec.conflicts.filter((c) => c.severity === 'blocker').length, 0, JSON.stringify(rec.conflicts));
  assert.ok(eqInterval(rec.byDrum.A.current, [0, 1]), `A current=${JSON.stringify(rec.byDrum.A.current)}`);
  assert.ok(eqInterval(rec.byDrum.B.current, [0, 1]), `B current=${JSON.stringify(rec.byDrum.B.current)}`);

  const a0 = rec.byDrum.A.generations['A#2'].phases[0];
  assert.ok(eqInterval(a0.residualFromWeigh, [1, 3]), `A 称时余料=${JSON.stringify(a0.residualFromWeigh)}`);
  const a1 = rec.byDrum.A.generations['A#2'].phases[1];
  assert.ok(eqInterval(a1.residual, [0, 1]), `A 卸后余料=${JSON.stringify(a1.residual)}`);
});

test('组总重缺成员读数时只给区间：不能把余量全分给最轻桶', () => {
  // C 的空重区间整体低于 D（C 是“最轻桶”），但只有 {C,D} 组总重，没有任何独立小秤。
  const ev = fixtureEvidence({
    currentRev: { C: 1, D: 1 },
    gens: {
      'C#1': { drum: 'C', rev: 1, liner: 'X', tare: [5, 6] },
      'D#1': { drum: 'D', rev: 1, liner: 'Y', tare: [4, 5] },
    },
    groups: [{ seq: 0, cycle: 1, drums: ['C', 'D'], gross: [12, 13], bindings: { C: 1, D: 1 } }],
    soloWeights: [],
    drains: [],
  });
  const rec = reconcileWeights(ev);
  const c = rec.byDrum.C.current;
  const d = rec.byDrum.D.current;
  // 两只桶都保留非退化的不确定区间，任何一只都不能被写成“全拿余量”的点值。
  assert.ok(c[1] > 0 && d[1] > 0, `C=${JSON.stringify(c)} D=${JSON.stringify(d)}`);
  assert.ok(c[0] === 0 && d[0] === 0);
  assert.equal(clearGate(c, 1).pass, false, 'C 上界超过 maxResidue=1 必须 fail-closed');
  assert.equal(clearGate(d, 0).pass, false, 'D 无法证明零余料');
  // 若错误地把组余量全压给最轻的 D（tare 下限 4），会得到 D 独吞；约束网络拒绝该点解释。
  const naiveAllToLightest = [1, 4]; // 总余料带 [1,4] 全给 D
  assert.ok(!eqInterval(rec.byDrum.D.current, naiveAllToLightest));
});

test('代次时间纪律：较晚更换后的新空重不得回套先前秤值', () => {
  // C#1（旧内胆，空重 [5,6]）在 cycle1 有毛重 [7,8]，明显有余料 [1,3]。
  // 之后换内胆成为 C#2，新空重区间 [9,10]（更重的新内胆代次）。
  const ev = fixtureEvidence({
    currentRev: { C: 2 },
    gens: {
      'C#1': { drum: 'C', rev: 1, liner: 'X', tare: [5, 6] },
      'C#2': { drum: 'C', rev: 2, liner: 'X', tare: [9, 10] },
    },
    groups: [],
    soloWeights: [
      { seq: 1, drum: 'C', rev: 1, cycle: 1, gross: [7, 8] }, // 秤值在受理时绑定 rev1
    ],
    drains: [],
  });
  const rec = reconcileWeights(ev);
  const oldGen = rec.byDrum.C.generations['C#1'];
  assert.ok(eqInterval(oldGen.current, [1, 3]), `旧代次秤值必须用旧空重：${JSON.stringify(oldGen.current)}`);
  // 当前代次 C#2 没有任何秤值：求解器只给无界域 [0,+∞) 并报缺证据，
  // 净空闸对无界上界 fail-closed；绝不能用 rev2 的新空重把旧秤值解释成“空桶”。
  const cur = rec.byDrum.C;
  assert.ok(Array.isArray(cur.current) && cur.current[1] === Number.POSITIVE_INFINITY, JSON.stringify(cur.current));
  assert.equal(clearGate(cur.current, 0).pass, false);
  assert.ok(rec.conflicts.some((c) => c.code === 'NO_WEIGHT_FOR_CURRENT_GENERATION'));
  // 反面验证：若违规用新空重 [9,10] 套 [7,8]，会得到负→截零的假净空 [0,0]。
  const cheating = Math.max(0, 7 - 10);
  assert.equal(cheating, 0);
  assert.notDeepEqual(oldGen.current, [0, 0]);
});

test('卸出份额守恒：过量命令式相减的负值由守恒边反向收紧，不产生假矛盾', () => {
  // 称时余料 [1,3]，实卸点值 2：合法可行域要求称时余料 >=2，卸后 [0,1]。
  const ev = fixtureEvidence({
    currentRev: { A: 1 },
    gens: { 'A#1': { drum: 'A', rev: 1, liner: 'X', tare: [5, 6] } },
    groups: [{ seq: 0, cycle: 1, drums: ['A'], gross: [7, 8], bindings: { A: 1 } }],
    soloWeights: [],
    drains: [{ seq: 2, key: 'A#1', drum: 'A', rev: 1, amount: [2, 2] }],
  });
  const rec = reconcileWeights(ev);
  assert.equal(rec.conflicts.length, 0, JSON.stringify(rec.conflicts));
  assert.ok(eqInterval(rec.byDrum.A.current, [0, 1]));
  const before = rec.byDrum.A.generations['A#1'].phases[0].residual;
  assert.ok(eqInterval(before, [2, 3]), `守恒反向收紧称时余料：${JSON.stringify(before)}`);
});

test('读数互相矛盾时网络报告冲突且净空闸不放行', () => {
  const ev = fixtureEvidence({
    currentRev: { A: 1, B: 1 },
    gens: {
      'A#1': { drum: 'A', rev: 1, liner: 'X', tare: [5, 6] },
      'B#1': { drum: 'B', rev: 1, liner: 'Y', tare: [4, 5] },
    },
    groups: [{ seq: 0, cycle: 1, drums: ['A', 'B'], gross: [12, 13], bindings: { A: 1, B: 1 } }],
    // B 的独立秤值与合秤组在物理上不可能同时成立（B 单独就 9 以上）。
    soloWeights: [{ seq: 2, drum: 'B', rev: 1, cycle: 1, gross: [9, 9] }],
    drains: [],
  });
  const rec = reconcileWeights(ev);
  assert.ok(rec.conflicts.some((c) => c.code === 'INTERVAL_CONTRADICTION'));
});

test('clearGate 保守判定：上界等于上限视为通过，超过即拒绝', () => {
  assert.equal(clearGate([0, 1], 1).pass, true);
  assert.equal(clearGate([0, 0], 0).pass, true);
  assert.equal(clearGate([0, 1], 0).pass, false);
  assert.equal(clearGate(null, 1).pass, false);
  assert.equal(clearGate([0, Number.POSITIVE_INFINITY], 1).pass, false);
});
