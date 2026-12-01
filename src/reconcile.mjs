// 余料对账：把同一称量周期内的“合秤组总重”、带标签独立小秤读数、
// 桶代次（内胆）空桶区间、以及实际卸出份额放进同一个区间约束网络，
// 求每只桶当前剩余物料的可靠区间。
//
// 关键纪律：
//  1. 每条秤值绑定到它发生时有效的桶代次 rev；换内胆后的新空重绝不回套旧秤值。
//  2. 组总重只给联合约束；成员级读数缺失时只输出区间，绝不把余量单点全派给最轻桶。
//  3. drain 是“实卸到独立承接处的份额”，用守恒边 r_before = drained + r_after 传播；
//     只见倒空命令时不进入本求解器（份额与物权在台账中保留为待执行）。

import {
  IntervalNetwork,
  NON_NEG,
  add,
  clampNonNegative,
  eqInterval,
  formatInterval,
  intersect,
  sub,
  sumIntervals,
} from './interval.mjs';

const varG = (key, phase) => `G|${key}|${phase}`;
const varR = (key, phase) => `R|${key}|${phase}`;
const varT = (key) => `T|${key}`;
const varD = (seq) => `D|drain|${seq}`;

function phaseOf(seq, drainSeqs) {
  let p = 0;
  for (const dseq of drainSeqs) if (dseq < seq) p += 1;
  return p;
}

/**
 * @param {object} input
 * @param {Record<string,{rev:number,liner:string,tare:[number,number]|null,installed?:boolean}>} input.gens
 *        key 为 `${drum}#${rev}`
 * @param {Array<{seq:number,cycle:string|number,drums:string[],gross:[number,number],bindings:Record<string,number>}>} input.groups
 * @param {Array<{seq:number,drum:string,rev:number,cycle:string|number|undefined,gross:[number,number]}>} input.soloWeights
 * @param {Array<{seq:number,key:string,drum:string,rev:number,amount:[number,number]}>} input.drains
 * @param {Record<string,number>} input.currentRev  drum -> 当前代次
 */
export function reconcileWeights({ gens, groups = [], soloWeights = [], drains = [], currentRev = {} }) {
  const net = new IntervalNetwork();
  const conflicts = [];
  const notes = [];

  // 每个代次键的卸出序列（按事件序号）。
  const drainSeqsByKey = new Map();
  const drainsByKey = new Map();
  for (const d of drains) {
    if (!drainSeqsByKey.has(d.key)) {
      drainSeqsByKey.set(d.key, []);
      drainsByKey.set(d.key, []);
    }
    drainSeqsByKey.get(d.key).push(d.seq);
    drainsByKey.get(d.key).push(d);
  }
  for (const list of drainSeqsByKey.values()) list.sort((a, b) => a - b);

  // 涉及到的全部代次键。
  const keys = new Set(Object.keys(gens));
  for (const w of soloWeights) keys.add(`${w.drum}#${w.rev}`);
  for (const g of groups) for (const d of g.drums) keys.add(`${d}#${g.bindings[d] ?? currentRev[d]}`);
  for (const d of drains) keys.add(d.key);

  const keyInfo = new Map();
  // 记录每个相位是否有直接秤值（合秤成员或独立小秤）；无秤值相位只做守恒传播。
  const measuredPhases = new Set();

  for (const key of keys) {
    const gen = gens[key];
    const [drum, revText] = key.split('#');
    const rev = Number(revText);
    const dSeqs = drainSeqsByKey.get(key) ?? [];
    const phaseCount = dSeqs.length + 1;

    const info = {
      key,
      drum,
      rev,
      liner: gen?.liner ?? null,
      tare: gen?.tare ?? null,
      installed: gen?.installed !== false,
      phaseCount,
      phases: [],
      current: null,
      weightOnly: null,
      drained: sumIntervals((drainsByKey.get(key) ?? []).map((d) => d.amount)),
      hasWeightEvidence: false,
    };
    keyInfo.set(key, info);

    if (!gen || !Array.isArray(gen.tare)) {
      conflicts.push({
        code: 'UNKNOWN_TARE_GENERATION',
        severity: 'blocker',
        key,
        drum,
        rev,
        message: `桶 ${drum} 代次 rev${rev} 没有核定空桶区间，无法把秤值换算成余料`,
      });
      continue;
    }

    // 空桶区间变量（桶体 + 指定内胆）。
    net.setDomain(varT(key), gen.tare);

    for (let p = 0; p < phaseCount; p++) {
      // 剩余物料物理上非负：R 变量先落 [0,+∞) 硬域，区间减法可能给出的负值被截掉。
      net.bound(varR(key, p), NON_NEG);
      // R_p = G_p - T
      net.addSubRelation(varR(key, p), varG(key, p), varT(key), `residual:${key}:p${p}`);
      info.phases.push({ index: p, gross: null, residual: null, residualFromWeigh: null, measured: false });
    }

    // 实际卸出份额的守恒边：R_before = D + R_after。
    const keyDrains = (drainsByKey.get(key) ?? []).slice().sort((a, b) => a.seq - b.seq);
    keyDrains.forEach((d, i) => {
      net.setDomain(varD(d.seq), d.amount);
      // R_{i+1} = R_i - D
      net.addSubRelation(varR(key, i + 1), varR(key, i), varD(d.seq), `drain:${key}:${d.seq}`);
    });
  }

  // 独立小秤读数（带标签，直接绑定到具体桶代次的某个相位）。
  for (const w of soloWeights) {
    const key = `${w.drum}#${w.rev}`;
    const info = keyInfo.get(key);
    if (!info || !info.tare) continue;
    const dSeqs = drainSeqsByKey.get(key) ?? [];
    const p = phaseOf(w.seq, dSeqs);
    info.hasWeightEvidence = true;
    measuredPhases.add(`${key}#${p}`);
    net.bound(varG(key, p), w.gross);
  }

  // 合秤组总重：组内各桶同相位毛重之和落在 total 闭区间内。
  for (const g of groups) {
    const vars = [];
    for (const d of g.drums) {
      const rev = g.bindings[d] ?? currentRev[d];
      const key = `${d}#${rev}`;
      const info = keyInfo.get(key);
      if (!info || !info.tare) continue;
      const dSeqs = drainSeqsByKey.get(key) ?? [];
      const p = phaseOf(g.seq, dSeqs);
      info.hasWeightEvidence = true;
      measuredPhases.add(`${key}#${p}`);
      vars.push(varG(key, p));
    }
    if (vars.length >= 1) {
      net.addSumConstraint(vars, g.gross, `group-cycle-${g.cycle}`);
    }
  }

  const solved = net.solve();
  for (const c of net.conflicts) {
    conflicts.push({
      code: 'INTERVAL_CONTRADICTION',
      severity: 'blocker',
      variable: c.variable,
      message: `证据区间互相矛盾：${c.variable} 无法同时满足（${formatInterval(c.current)} vs ${formatInterval(c.rejected)}）`,
      ...c,
    });
  }
  if (!solved.ok) notes.push('约束网络出现空域，相关桶判定按不可净空处理。');

  // 抽取结果。
  const byDrum = {};
  for (const info of keyInfo.values()) {
    for (const ph of info.phases) {
      const g = net.domains.get(varG(info.key, ph.index));
      const r = net.domains.get(varR(info.key, ph.index));
      ph.gross = g;
      ph.residual = r;
      ph.measured = measuredPhases.has(`${info.key}#${ph.index}`);
      if (ph.measured && Array.isArray(g) && Array.isArray(info.tare)) {
        ph.residualFromWeigh = clampNonNegative(sub(g, info.tare));
      }
    }
    const last = info.phases[info.phases.length - 1];
    info.current = last?.residual ?? null;
    info.weightOnly = last?.residualFromWeigh ?? null;

    const drum = info.drum;
    if (!byDrum[drum]) byDrum[drum] = { drum, currentRev: currentRev[drum] ?? info.rev, generations: {} };
    byDrum[drum].generations[info.key] = {
      key: info.key,
      rev: info.rev,
      liner: info.liner,
      tare: info.tare,
      installed: info.installed,
      phaseCount: info.phaseCount,
      phases: info.phases,
      current: info.current,
      weightOnly: info.weightOnly,
      drained: info.drained,
      hasWeightEvidence: info.hasWeightEvidence,
      isCurrent: (currentRev[drum] ?? info.rev) === info.rev,
    };
  }

  // 每只桶的“当前可判定余料”取当前代次最后相位。
  for (const [drum, view] of Object.entries(byDrum)) {
    const curKey = `${drum}#${view.currentRev}`;
    const curGen = view.generations[curKey];
    view.currentKey = curKey;
    view.current = curGen?.current ?? null;
    view.currentTare = curGen?.tare ?? null;
    view.currentLiner = curGen?.liner ?? null;
    view.hasCurrentEvidence = !!curGen?.hasWeightEvidence || (curGen?.drained?.[1] ?? 0) > 0;
    if (curGen && !curGen.hasWeightEvidence && (curGen.drained?.[1] ?? 0) === 0) {
      conflicts.push({
        code: 'NO_WEIGHT_FOR_CURRENT_GENERATION',
        severity: 'blocker',
        drum,
        rev: view.currentRev,
        message: `桶 ${drum} 当前代次 rev${view.currentRev} 没有秤值证据，不能据此宣布净空`,
      });
    }
  }

  return { ok: conflicts.filter((c) => c.severity === 'blocker').length === 0, conflicts, notes, byDrum, network: net };
}

/**
 * 净空闸：保守判定——可行余料区间的上界必须 <= 订单 maxResidue。
 * 区间缺失或上界无穷 => 不通过（fail-closed）。
 */
export function clearGate(band, maxResidue) {
  if (!Array.isArray(band)) return { pass: false, worst: null, reason: 'NO_RESIDUAL_BOUND' };
  const worst = band[1];
  if (!Number.isFinite(worst)) return { pass: false, worst, reason: 'UNDERCONSTRAINED' };
  return { pass: worst <= maxResidue + 1e-9, worst, reason: worst <= maxResidue + 1e-9 ? 'WITHIN_LIMIT' : 'RESIDUE_ABOVE_LIMIT' };
}

// 供报告/测试使用：判断一个分配方案是否把组内余量全部压给了某只桶。
// 返回每只桶在组约束下的可行区间；若任何“单点全给最轻桶”的解释与成员读数冲突，
// 由调用方依据区间非退化与独立读数判定。
export function describeSplit(rec, cycle, group) {
  const out = { cycle, members: {} };
  for (const d of group.drums) {
    const view = rec.byDrum[d];
    const key = `${d}#${group.bindings?.[d] ?? view?.currentRev}`;
    const gen = view?.generations[key];
    out.members[d] = {
      key,
      residual: gen?.current ?? null,
      weightResidual: gen?.phases?.[0]?.residualFromWeigh ?? null,
      tare: gen?.tare ?? null,
    };
  }
  return out;
}

export { eqInterval, formatInterval, intersect, add };
