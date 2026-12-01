// 闭区间算术与小幅约束传播。
// 所有重量/份额证据都是实秤闭区间 [lo, hi]（端点为数值，夹具中为整数）。
// 区间传播是可靠（sound）的：只收窄、绝不排除真实可行值，因此净空判定天然 fail-closed。

export const INF = Number.POSITIVE_INFINITY;
export const NINF = Number.NEGATIVE_INFINITY;
export const EPS = 1e-9;

export function interval(lo, hi) {
  if (typeof lo !== 'number' || typeof hi !== 'number' || Number.isNaN(lo) || Number.isNaN(hi)) {
    throw new TypeError(`bad interval endpoints: ${String(lo)}..${String(hi)}`);
  }
  if (lo > hi + EPS) throw new RangeError(`empty interval [${lo}, ${hi}]`);
  return [lo, hi];
}

export const point = (x) => [x, x];
export const ZERO = [0, 0];
export const NON_NEG = [0, INF];

export function isPoint(i) {
  return i[0] === i[1];
}

export function add(a, b) {
  return [a[0] + b[0], a[1] + b[1]];
}

// a - b 的区间减法（端点交叉）。
export function sub(a, b) {
  return [a[0] - b[1], a[1] - b[0]];
}

export function intersect(a, b) {
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  return lo <= hi + EPS ? [lo, hi] : null;
}

// 与 [0, +∞) 相交（剩余物料不可能为负）；若原区间完全为负返回 null（矛盾证据）。
export function clampNonNegative(i) {
  return intersect(i, NON_NEG);
}

export function contains(i, x) {
  return i[0] - EPS <= x && x <= i[1] + EPS;
}

export function overlaps(a, b) {
  return !(a[1] < b[0] - EPS || b[1] < a[0] - EPS);
}

export function width(i) {
  return i[1] - i[0];
}

export function eqInterval(a, b) {
  return !!a && !!b && Math.abs(a[0] - b[0]) <= EPS && Math.abs(a[1] - b[1]) <= EPS;
}

// 保守上界：判定“净空”时只信最坏情况（区间上界）。
export function upper(i) {
  return i[1];
}
export function lower(i) {
  return i[0];
}

export function formatInterval(i) {
  if (!i) return '∅';
  const fmt = (x) => (x === INF ? '+∞' : x === NINF ? '-∞' : String(x));
  if (isPoint(i)) return String(i[0]);
  return `[${fmt(i[0])}, ${fmt(i[1])}]`;
}

// 求和一组区间。
export function sumIntervals(list) {
  let lo = 0;
  let hi = 0;
  for (const i of list) {
    lo += i[0];
    hi += i[1];
  }
  return [lo, hi];
}

/**
 * 极小的区间约束网络求解器。
 * 变量名 -> 域（闭区间，null 表示已矛盾）。
 * 约束以投影函数形式登记，迭代到不动点；每次收窄都通过 intersect 完成。
 */
export class IntervalNetwork {
  constructor() {
    this.domains = new Map();
    this.constraints = []; // { project(): Array<[varName, interval]> }
    this.conflicts = [];
  }

  domain(name) {
    if (!this.domains.has(name)) this.domains.set(name, [NINF, INF]);
    return this.domains.get(name);
  }

  setDomain(name, i) {
    this.domains.set(name, i);
  }

  narrow(name, i) {
    const cur = this.domain(name);
    if (cur === null) return false;
    const next = intersect(cur, i);
    if (next === null) {
      this.domains.set(name, null);
      this.conflicts.push({ variable: name, current: cur, rejected: i });
      return false;
    }
    if (eqInterval(next, cur)) return false;
    this.domains.set(name, next);
    return true;
  }

  // 一元硬界（如实测读数）。
  bound(name, i) {
    return this.narrow(name, i);
  }

  // 线性和约束：vars 的真实值之和落在 sumInterval 内。
  addSumConstraint(vars, sumInterval, label = '') {
    this.constraints.push({
      kind: 'sum',
      label,
      vars: [...vars],
      sum: sumInterval,
      project: (net) => {
        const changes = [];
        for (let j = 0; j < vars.length; j++) {
          const target = vars[j];
          const others = vars.filter((_, k) => k !== j).map((v) => net.domain(v));
          if (others.some((d) => d === null)) continue;
          const othersSum = sumIntervals(others);
          // x_j ∈ S - Σothers
          const implied = sub(sumInterval, othersSum);
          if (net.narrow(target, implied)) changes.push([target, net.domain(target)]);
        }
        return changes;
      },
    });
  }

  // 差值关系：a = b - c（区间变量；c 也可以是固定区间常量名）。
  addSubRelation(a, b, c, label = '') {
    this.constraints.push({
      kind: 'sub',
      label,
      project: (net) => {
        const changes = [];
        const da = net.domain(a);
        const db = net.domain(b);
        const dc = net.domain(c);
        if (da === null || db === null || dc === null) return changes;
        // a = b - c  ⇒  a ← b - c
        if (net.narrow(a, sub(db, dc))) changes.push([a, net.domain(a)]);
        // b = a + c
        if (net.narrow(b, add(net.domain(a) ?? da, dc))) changes.push([b, net.domain(b)]);
        // c = b - a
        const da2 = net.domain(a);
        if (da2) {
          if (net.narrow(c, sub(db, da2))) changes.push([c, net.domain(c)]);
        }
        return changes;
      },
    });
  }

  solve({ maxPasses = 200 } = {}) {
    for (let pass = 0; pass < maxPasses; pass++) {
      let changed = false;
      for (const c of this.constraints) {
        const changes = c.project(this);
        if (changes.length) changed = true;
        if (this.conflicts.length) break;
      }
      if (this.conflicts.length || !changed) break;
    }
    return { ok: this.conflicts.length === 0, conflicts: this.conflicts };
  }
}
