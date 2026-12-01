// 班长控制台文本渲染（CLI / 演示共用）。JSON 视图直接用 snapshot()。

import { formatInterval } from './interval.mjs';

const GATE_ICON = (ok) => (ok ? '✅' : '⛔');

export function renderBoard(snap) {
  const lines = [];
  const rule = '─'.repeat(72);
  lines.push('════════════════════════════════════════════════════════════════════');
  lines.push(' 周转桶退收业务 · 班长台位看板（本地联调）');
  lines.push(` 事件序号 seq=${snap.seq}　物权池：${snap.config.poolOwner}`);
  lines.push('════════════════════════════════════════════════════════════════════');

  // 余料账
  lines.push('\n【一、余料账（区间为可靠闭区间；净空按保守上界判定）】');
  for (const d of snap.ledger.drums) {
    lines.push(rule);
    const liner = d.liner ?? '未知内胆';
    const tare = d.tare ? formatInterval(d.tare) : '无核定区间';
    const points = d.linerPoints ? `｜内胆扫描点数 ${d.linerPoints}${d.labelConfirmed ? '（标签实读已确认）' : ''}` : '｜内胆暂无实读扫描';
    lines.push(`桶 ${d.drum}｜当前代次 rev${d.currentRev}｜内胆 ${liner}｜空桶区间(含桶+内胆) ${tare}${points}`);
    for (const p of d.weighPhases) {
      if (p.measured && p.residualFromWeigh) {
        lines.push(`  · 相位 p${p.phase}（有秤值）：毛重约束 ${p.grossText}；秤值换算余料 ${p.residualFromWeighText}；份额守恒后 ${p.residualText}`);
      } else {
        lines.push(`  · 相位 p${p.phase}（无直接秤值，由卸出份额守恒传播）：余料 ${p.residualText}`);
      }
    }
    if (d.dischargedText !== '0') lines.push(`  · 已实卸到独立承接处份额合计：${d.dischargedText}`);
    for (const h of d.pendingHolds) lines.push(`  · 待执行倒空持有（仅命令）：${h.amountText ?? '金额未定'}（seq ${h.seq}，份额/物权保留）`);
    lines.push(`  → 当前剩余物料：${d.currentResidualText}　${d.currentResidual && d.currentResidual[1] === 0 ? '（已证空）' : ''}`);
    if (d.custody) lines.push(`  · 实际接管：${d.custody.station} @ ${d.custody.intake ?? '?'}（seq ${d.custody.seq}${d.custody.late ? '，迟到' : ''}）`);
    else lines.push('  · 实际接管：尚无当前代次到站实收证据');
    if (d.claim) lines.push(`  · 独占持有：${d.claim.kind === 'assignment' ? '分派' : '送用请求'} → 批次 ${d.claim.order}（${d.claim.ref}）`);
  }

  // 订单三闸
  lines.push('\n【二、下一批订单 · 三闸核验（净空 ∧ 内胆相容 ∧ 实际可交权）】');
  for (const order of snap.config.orders) {
    lines.push(rule);
    lines.push(`批次 ${order.id}：要求内胆 ${order.liner}，净空上限 maxResidue=${order.maxResidue}`);
    const evs = snap.evaluations.filter((e) => e.order.id === order.id);
    for (const ev of evs) {
      const c = ev.gates.clear;
      const l = ev.gates.liner;
      const a = ev.gates.authority;
      lines.push(
        `  桶 ${ev.drum}#rev${ev.rev} 余料 ${ev.residualText}`,
      );
      lines.push(
        `    ${GATE_ICON(c.pass)} 净空：上界 ${c.worst ?? '?'} ≤ ${order.maxResidue}（${c.reason}）`,
      );
      lines.push(
        `    ${GATE_ICON(l.pass)} 内胆相容：需要 ${l.expected} / 实际 ${l.actual ?? '无'}（installed=${l.installed}）`,
      );
      const authText = a.level === 'taken-over'
        ? `已接管 ${a.custody.station}@${a.custody.intake ?? '?'}`
        : a.level === 'return-sighted'
          ? '退收区登记目击'
          : '无接管/登记证据';
      lines.push(`    ${GATE_ICON(a.pass)} 实际可交权：${authText}${a.conflict ? '；存在跨站接管冲突' : ''}`);
      if (ev.claim) lines.push(`    · 已被 ${ev.claim.order} 持有（${ev.claim.ref}）`);
      lines.push(`    => ${ev.pass && !ev.claim ? '可交下一单 ✅' : ev.pass && ev.claim ? '三闸通过但已被独占 ⏳' : '不可派 ⛔（' + ev.blockers.join(', ') + '）'}`);
    }
  }
  const ready = snap.eligible.map((e) => `${e.order.id}←桶${e.drum}`);
  lines.push(`\n  当前可直接办理：${ready.length ? ready.join('；') : '无（存在阻塞，见第四节）'}`);

  // 台位
  lines.push('\n【三、倒空台位（工位有限，适配与槽位同时检查）】');
  for (const s of snap.stations) {
    const live = s.items.filter((it) => it.status === 'present' || it.status === 'reserved');
    const history = s.items.filter((it) => it.status === 'released' || it.status === 'conflicting-removed').length;
    const occ = live
      .map((it) => `${it.drum}#rev${it.rev}(${it.status}${it.intake ? '@' + it.intake : ''}${it.routeId ? '/' + it.routeId : ''})`)
      .join('，') || '空';
    lines.push(`  ${s.station}：适配内胆 [${s.types.join(', ')}]　在槽 ${live.length}/${s.capacity}　占用：${occ}${history ? `　（另有 ${history} 只历史/撤除记录）` : ''}`);
  }

  // 业务单据
  lines.push('\n【四、班长已办理单据】');
  const docLines = [];
  for (const a of snap.assignments) {
    docLines.push(`  分派 ${a.id}：批次 ${a.order} → 桶 ${a.drum}#rev${a.rev}（${a.status}）余料依据 ${formatInterval(a.residualAtAssign)}${a.releasedStation ? `；已释放台位 ${a.releasedStation}` : ''}${a.convertedFromSend ? '；由送用请求转办' : ''}`);
  }
  for (const s of snap.sendRequests) {
    docLines.push(`  送用请求 ${s.id}：批次 ${s.order} 预先持有可证空桶 ${s.drum}#rev${s.rev}（${s.status}）`);
  }
  for (const r of snap.routes) {
    docLines.push(`  转站 ${r.id}：桶 ${r.drum}#rev${r.rev} → ${r.station}（${r.status}）`);
  }
  for (const t of snap.reweighTasks) {
    docLines.push(`  再称 ${t.id}：cycle ${t.cycle}，对象 [${t.drums.join(', ')}]（${t.status}）`);
  }
  lines.push(docLines.length ? docLines.join('\n') : '  暂无分派 / 送用请求 / 转站 / 再称单据。');

  // 阻塞
  const blockers = snap.blockers;
  lines.push('\n【五、阻塞的称量 / 接管 / 待办】');
  if (!blockers.length) lines.push('  无');
  for (const b of blockers) {
    const tag = b.severity === 'blocker' ? '⛔' : b.severity === 'warning' ? '⚠️' : 'ℹ️';
    lines.push(`  ${tag} [${b.type}] ${b.message}`);
    if (Array.isArray(b.actions)) lines.push(`      建议动作：${b.actions.join(' / ')}`);
    if (b.type === 'stale-generation-record' && !b.acknowledged) lines.push('      班长可执行：ack --ref stale:' + b.seq + ' 知悉（记录始终保留，不影响分派）');
  }

  lines.push('\n【六、份额台账流水（物权保留）】');
  for (const row of snap.shareRows) {
    const mass = row.mass ? formatInterval(row.mass) : '—';
    lines.push(`  ${row.id} seq${row.seq} ${row.kind} ${row.drum}#${row.rev ?? '?'} 份额=${mass} 物权=${row.owner} ${row.status ?? ''}${row.to ? ' → ' + row.to : ''}${row.order ? ' 订单=' + row.order : ''}`);
  }
  lines.push('════════════════════════════════════════════════════════════════════');
  return lines.join('\n');
}

export function renderChecks(checks) {
  const lines = ['\n【联调自检】'];
  let ok = true;
  for (const c of checks) {
    ok = ok && !!c.ok;
    lines.push(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? ' — ' + c.detail : ''}`);
  }
  lines.push(ok ? '\n全部不变量校验通过。' : '\n存在失败项！');
  return { text: lines.join('\n'), ok };
}
