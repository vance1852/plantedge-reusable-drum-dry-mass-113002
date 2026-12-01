// 退收业务引擎：把设备证据归约成桶代次台账、余料区间、三闸可交判定、
// 班长命令（分派/送用请求/转站/再称/知悉）与台位占用。
//
// 三条不可破坏的业务不变量：
//  1. 净空、内胆相容、实际可交权三闸同时成立才允许分派（fail-closed）。
//  2. 同一桶当前代次至多一个有效分派/送用持有；旧代次补记录被栅栏隔离。
//  3. 倒空命令只产生待执行持有，不核销份额、不转移物权；实卸份额与下一站实收
//     证据齐备后才走守恒与接管。

import { JsonlJournal, MemoryJournal } from './journal.mjs';
import { reconcileWeights, clearGate } from './reconcile.mjs';
import { formatInterval } from './interval.mjs';
import { readInput } from '../input.mjs';

export class BusinessError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BusinessError';
    this.code = code;
    this.details = details;
  }
}

export function normInterval(value) {
  if (Array.isArray(value) && value.length === 2) return [Number(value[0]), Number(value[1])];
  if (value && typeof value === 'object' && 'lo' in value && 'hi' in value) return [Number(value.lo), Number(value.hi)];
  throw new BusinessError('BAD_INTERVAL', `重量区间必须是 [lo, hi]，收到 ${JSON.stringify(value)}`);
}

const LINER_EVENT_KINDS = new Set(['liner-read', 'liner-install', 'liner-change']);

function freshState(config) {
  const slots = {};
  for (const [id, st] of Object.entries(config.workstations ?? {})) {
    slots[id] = { station: id, capacity: Number(st.slots ?? 1), types: [...(st.types ?? [])], items: [] };
  }
  const gens = {};
  const currentRev = {};
  for (const [drum, master] of Object.entries(config.drums ?? {})) {
    const rev = Number(master.rev);
    currentRev[drum] = rev;
    gens[`${drum}#${rev}`] = {
      drum,
      rev,
      liner: master.liner ?? null,
      tare: Array.isArray(master.tare) ? [Number(master.tare[0]), Number(master.tare[1])] : null,
      installed: true,
      labelPoints: 0,
      labelConfirmed: false,
      seeded: true,
      bornSeq: 0,
    };
  }
  return {
    seq: 0,
    gens,
    currentRev,
    audit: [],
    groups: [],
    soloWeights: [],
    drains: [],
    drainCommands: [],
    sightings: [],
    arrivals: [],
    stale: [],
    claims: [],
    custody: {},
    custodyHistory: [],
    custodyConflicts: [],
    slots,
    routes: [],
    reweighTasks: [],
    sendRequests: [],
    assignments: [],
    drumClaims: {},
    orderAssignments: {},
    shareRows: [],
    reviews: [],
    commandLog: [],
    linerChanges: [],
    shareSeq: 0,
  };
}

export class Workshop {
  /**
   * @param {object} opts
   * @param {object} opts.config  records.json 中的 drums/orders/workstations
   * @param {JsonlJournal|MemoryJournal} [opts.journal]
   * @param {() => number} [opts.now]
   */
  constructor({ config, journal = null, now = () => Date.now() } = {}) {
    if (!config || !config.drums || !config.orders || !config.workstations) {
      throw new BusinessError('BAD_CONFIG', 'config 必须包含 drums/orders/workstations');
    }
    this.config = config;
    this.journal = journal;
    this.now = now;
    this.poolOwner = config.poolOwner ?? '共用桶池';
    this.state = freshState(config);
    this._rec = null;
  }

  static async fromFixtures({ stateDir = null, folder = 'fixtures', journal = null } = {}) {
    const { records } = await readInput(folder);
    const config = {
      drums: records.drums,
      orders: records.orders,
      workstations: records.workstations,
      poolOwner: records.poolOwner ?? '共用桶池',
    };
    const store = journal ?? (stateDir ? await JsonlJournal.open(stateDir) : new MemoryJournal());
    const ws = new Workshop({ config, journal: store });
    if (await store.exists()) {
      for (const entry of await store.readAll()) ws.applyStored(entry);
    }
    return ws;
  }

  // ---------- 持久化 / 重放 ----------

  applyStored(entry) {
    if (entry.type === 'device') this.reduceDevice(entry);
    else if (entry.type === 'command') this.reduceCommand(entry.command.name, entry.command.args ?? {}, entry.seq);
    this.state.seq = Math.max(this.state.seq, entry.seq);
    this._rec = null;
  }

  async seedFixtureEvents(records) {
    for (const record of records.events ?? []) {
      await this.ingest(record, { source: 'fixtures/records.json' });
    }
  }

  // ---------- 设备接入 ----------

  async ingest(record, meta = {}) {
    if (!record || typeof record !== 'object' || !record.kind) {
      throw new BusinessError('BAD_RECORD', '设备记录缺少 kind');
    }
    const entry = {
      seq: this.state.seq + 1,
      ts: this.now(),
      type: 'device',
      source: meta.source ?? 'local',
      channel: meta.channel ?? null,
      session: meta.session ?? null,
      record,
    };
    if (this.journal) await this.journal.append(entry);
    const outcome = this.reduceDevice(entry);
    this.state.seq = entry.seq;
    this._rec = null;
    return outcome;
  }

  _drumOf(record) {
    if (record.drum != null) return String(record.drum);
    if (LINER_EVENT_KINDS.has(record.kind) && record.device != null) return String(record.device);
    return null;
  }

  _fence(entry, code, message, extra = {}) {
    const outcome = {
      seq: entry.seq,
      kind: entry.record.kind,
      device: entry.record.device,
      drum: this._drumOf(entry.record),
      status: 'fenced',
      code,
      message,
      ...extra,
    };
    this.state.stale.push({ seq: entry.seq, code, reason: code, record: entry.record, ...extra });
    this.state.audit.push(outcome);
    return outcome;
  }

  reduceDevice(entry) {
    const r = entry.record;
    const seq = entry.seq;
    const base = { seq, kind: r.kind, device: r.device, drum: this._drumOf(r), status: 'applied', code: 'OK' };
    try {
      switch (r.kind) {
        case 'liner-read':
        case 'liner-install':
        case 'liner-change':
          return this._reduceLinerEvent(entry, base);
        case 'liner-remove':
          return this._reduceLinerRemove(entry, base);
        case 'total':
          return this._reduceTotal(entry, base);
        case 'gross':
          return this._reduceSoloGross(entry, base);
        case 'received':
          return this._reduceReceived(entry, base);
        case 'drain':
          return this._reduceDrain(entry, base);
        case 'drain-command':
        case 'drain-order':
          return this._reduceDrainCommand(entry, base);
        case 'arrived':
          return this._reduceArrived(entry, base);
        case 'clear-claim':
          this.state.claims.push({ seq, ...r });
          base.code = 'CLAIM_RECORDED_NOT_TRUSTED';
          base.message = '站点净空结论仅存档，不参与三闸判定';
          this.state.audit.push(base);
          return base;
        default:
          base.status = 'rejected';
          base.code = 'UNKNOWN_KIND';
          base.message = `未接入的记录种类：${r.kind}`;
          this.state.audit.push(base);
          return base;
      }
    } catch (err) {
      base.status = 'rejected';
      base.code = err.code ?? 'REDUCE_ERROR';
      base.message = err.message;
      this.state.audit.push(base);
      return base;
    }
  }

  _reduceLinerEvent(entry, base) {
    const r = entry.record;
    const drum = this._drumOf(r);
    const rev = Number(r.rev);
    if (!drum || !Number.isInteger(rev) || rev <= 0) {
      throw new BusinessError('BAD_LINER_READ', '内胆扫描需要 drum/device 与整数 rev');
    }
    const current = this.state.currentRev[drum];
    if (current != null && rev < current) {
      return this._fence(entry, 'STALE_GENERATION', `桶 ${drum} 的 rev${rev} 是旧代次补读，当前在用 rev${current}，不得回写`, {
        drum,
        rev,
        currentRev: current,
      });
    }
    const key = `${drum}#${rev}`;
    let gen = this.state.gens[key];
    if (!gen) {
      const master = this.config.drums?.[drum];
      const tare = Array.isArray(r.tare)
        ? normInterval(r.tare)
        : master && Number(master.rev) === rev && Array.isArray(master.tare)
          ? [Number(master.tare[0]), Number(master.tare[1])]
          : null;
      gen = { drum, rev, liner: r.liner ?? null, tare, installed: true, labelPoints: 0, labelConfirmed: false, bornSeq: entry.seq };
      this.state.gens[key] = gen;
    }
    if (r.liner != null) gen.liner = r.liner;
    if (Array.isArray(r.tare)) gen.tare = normInterval(r.tare);
    gen.installed = true;
    gen.labelPoints += 1;
    gen.labelConfirmed = true;
    this.state.currentRev[drum] = rev;
    if (r.kind !== 'liner-read') {
      this.state.linerChanges.push({ seq: entry.seq, drum, rev, liner: gen.liner, tare: gen.tare, kind: r.kind });
    }
    base.detail = { key, liner: gen.liner, tare: gen.tare, labelPoints: gen.labelPoints };
    this.state.audit.push(base);
    return base;
  }

  _reduceLinerRemove(entry, base) {
    const r = entry.record;
    const drum = this._drumOf(r);
    const rev = Number(r.rev ?? this.state.currentRev[drum]);
    const key = `${drum}#${rev}`;
    const gen = this.state.gens[key];
    if (!gen) throw new BusinessError('UNKNOWN_GENERATION', `桶 ${drum} rev${rev} 未登记`);
    gen.installed = false;
    this.state.linerChanges.push({ seq: entry.seq, drum, rev, kind: 'liner-remove' });
    base.detail = { key, installed: false };
    this.state.audit.push(base);
    return base;
  }

  _reduceTotal(entry, base) {
    const r = entry.record;
    if (!Array.isArray(r.drums) || r.drums.length === 0) throw new BusinessError('BAD_TOTAL', '合秤记录需要 drums 列表');
    const gross = normInterval(r.gross);
    const bindings = {};
    for (const d of r.drums) {
      // 代次绑定在受理瞬间冻结：之后换内胆也不能改写这条秤值的空重依据。
      bindings[d] = this.state.currentRev[d] ?? null;
    }
    this.state.groups.push({
      seq: entry.seq,
      cycle: r.cycle ?? `seq-${entry.seq}`,
      drums: [...r.drums],
      gross,
      bindings,
      device: r.device,
    });
    base.detail = { cycle: r.cycle ?? `seq-${entry.seq}`, drums: r.drums, gross };
    this.state.audit.push(base);
    return base;
  }

  _reduceSoloGross(entry, base) {
    const r = entry.record;
    const drum = r.drum != null ? String(r.drum) : null;
    if (!drum) throw new BusinessError('BAD_GROSS', '独立小秤读数必须带桶标签 drum');
    const gross = normInterval(r.gross);
    const rev = Number(r.rev ?? this.state.currentRev[drum]);
    if (!Number.isInteger(rev) || rev <= 0) throw new BusinessError('UNKNOWN_DRUM_GENERATION', `桶 ${drum} 没有可用代次`);
    this.state.soloWeights.push({ seq: entry.seq, drum, rev, cycle: r.cycle, gross, device: r.device });
    base.detail = { drum, rev, gross, cycle: r.cycle ?? null };
    this.state.audit.push(base);
    return base;
  }

  _reduceReceived(entry, base) {
    const r = entry.record;
    const drum = String(r.drum ?? this._drumOf(r));
    const rev = Number(r.rev ?? this.state.currentRev[drum]);
    const sighting = { seq: entry.seq, device: r.device, drum, rev, intake: r.intake ?? null, late: !!r.receivedLate };
    this.state.sightings.push(sighting);
    const current = this.state.currentRev[drum];
    if (current != null && rev !== current) {
      return this._fence(entry, 'STALE_GENERATION', `退收区目击 ${drum} rev${rev} 属旧代次（当前 rev${current}），仅存档不接管`, {
        drum,
        rev,
        currentRev: current,
        sighting,
      });
    }
    base.detail = { drum, rev, level: 'return-sighted' };
    this.state.audit.push(base);
    return base;
  }

  _addShareRow(row) {
    this.state.shareSeq += 1;
    const id = `SHR-${String(this.state.shareSeq).padStart(4, '0')}`;
    const full = { id, owner: this.poolOwner, ...row };
    this.state.shareRows.push(full);
    return full;
  }

  _reduceDrain(entry, base) {
    const r = entry.record;
    const drum = String(r.drum);
    const rev = Number(r.rev ?? this.state.currentRev[drum]);
    const amount = normInterval(r.residue ?? r.amount);
    const key = `${drum}#${rev}`;
    const current = this.state.currentRev[drum];
    if (current != null && rev !== current) {
      return this._fence(entry, 'STALE_GENERATION', `旧代次 ${key} 的卸出补记录不得计入当前余料账`, { drum, rev, currentRev: current });
    }
    const receiver = r.receiver ?? r.intake ?? r.device;
    this.state.drains.push({ seq: entry.seq, key, drum, rev, amount, receiver, device: r.device });
    this._addShareRow({
      seq: entry.seq,
      kind: 'discharged',
      drum,
      key,
      rev,
      mass: amount,
      owner: r.owner ?? this.poolOwner,
      holder: this.state.custody[key]?.station ?? r.device ?? null,
      from: 'drum',
      to: `承接:${receiver}`,
      status: 'accepted',
      evidence: 'drain',
    });
    for (const cmd of this.state.drainCommands) {
      if (!cmd.confirmed && cmd.drum === drum && cmd.rev === rev) {
        cmd.confirmed = true;
        cmd.confirmedBy = entry.seq;
        // 闭环对应的待执行份额流水（保留行与物权，仅更新状态）。
        const holdRow = this.state.shareRows.find((r) => r.kind === 'drain-hold' && r.seq === cmd.seq && r.drum === drum);
        if (holdRow) {
          holdRow.status = 'confirmed';
          holdRow.confirmedBy = entry.seq;
        }
      }
    }
    base.detail = { key, discharged: amount, receiver };
    this.state.audit.push(base);
    return base;
  }

  _reduceDrainCommand(entry, base) {
    const r = entry.record;
    const drum = String(r.drum);
    const rev = Number(r.rev ?? this.state.currentRev[drum]);
    const amount = r.amount != null ? normInterval(r.amount) : Array.isArray(r.residue) ? normInterval(r.residue) : null;
    const cmd = {
      seq: entry.seq,
      drum,
      rev,
      amount,
      requestedBy: r.device ?? r.by ?? 'leader',
      status: 'pending',
      confirmed: false,
    };
    this.state.drainCommands.push(cmd);
    const key = `${drum}#${rev}`;
    // 关键：只有命令、没有实卸承接量与实收证据时，份额仍留在桶/物权方账上。
    this._addShareRow({
      seq: entry.seq,
      kind: 'drain-hold',
      drum,
      key,
      rev,
      mass: amount,
      owner: r.owner ?? this.poolOwner,
      holder: this.state.custody[key]?.station ?? null,
      from: 'drum',
      to: null,
      status: 'pending',
      note: '倒空命令已受理；份额与物权保留，待实卸证据核销',
    });
    base.code = 'DRAIN_COMMAND_HELD';
    base.message = '倒空命令仅形成待执行持有，份额/物权未转移';
    base.detail = { key, amount };
    this.state.audit.push(base);
    return base;
  }

  _ensureSlot(station) {
    if (!this.state.slots[station]) {
      const cfg = this.config.workstations?.[station];
      this.state.slots[station] = {
        station,
        capacity: Number(cfg?.slots ?? 1),
        types: [...(cfg?.types ?? [])],
        items: [],
      };
    }
    return this.state.slots[station];
  }

  _reduceArrived(entry, base) {
    const r = entry.record;
    const drum = String(r.drum);
    const rev = Number(r.rev);
    const station = String(r.device);
    const intake = r.intake ?? null;
    const key = `${drum}#${rev}`;
    const current = this.state.currentRev[drum];
    if (!Number.isInteger(rev) || rev <= 0) throw new BusinessError('BAD_ARRIVED', '实收记录需要整数 rev');
    if (current != null && rev !== current) {
      return this._fence(entry, 'STALE_GENERATION', `下一站 ${station} 的实收指向旧代次 ${key}（当前在用 rev${current}）；补记录隔离，不冲销分派`, {
        drum,
        rev,
        station,
        intake,
        currentRev: current,
        receivedLate: !!r.receivedLate,
      });
    }
    const previous = this.state.custody[key] ?? null;
    this.state.arrivals.push({ seq: entry.seq, drum, rev, station, intake, late: !!r.receivedLate });
    this.state.custody[key] = { station, intake, seq: entry.seq, late: !!r.receivedLate };
    this.state.custodyHistory.push({ seq: entry.seq, key, station, intake, late: !!r.receivedLate });

    const slot = this._ensureSlot(station);
    const existing = slot.items.find((it) => it.key === key);
    if (existing) {
      existing.status = 'present';
      existing.intake = intake ?? existing.intake;
      existing.seq = entry.seq;
    } else {
      slot.items.push({ key, drum, rev, status: 'present', intake, seq: entry.seq });
    }
    let overbooked = false;
    const liveCount = slot.items.filter((it) => it.status === 'present' || it.status === 'reserved').length;
    if (liveCount > slot.capacity) overbooked = true;

    let conflict = null;
    if (previous && (previous.station !== station || previous.intake !== intake)) {
      conflict = {
        key,
        seq: entry.seq,
        resolved: false,
        claims: [previous, { station, intake, seq: entry.seq }],
      };
      this.state.custodyConflicts.push(conflict);
    }
    base.detail = { key, station, intake, overbooked, conflict: !!conflict, late: !!r.receivedLate };
    if (overbooked) base.code = 'SLOT_OVERBOOKED';
    if (conflict) base.code = 'CUSTODY_CONFLICT';
    this.state.audit.push(base);
    return base;
  }

  // ---------- 对账与三闸 ----------

  reconcile(force = false) {
    if (this._rec && !force) return this._rec;
    this._rec = reconcileWeights({
      gens: this.state.gens,
      groups: this.state.groups,
      soloWeights: this.state.soloWeights,
      drains: this.state.drains,
      currentRev: this.state.currentRev,
    });
    return this._rec;
  }

  drumIds() {
    return [...new Set([...Object.keys(this.config.drums ?? {}), ...Object.keys(this.state.currentRev)])];
  }

  evaluate(orderId, drumId, rec = this.reconcile()) {
    const order = this.config.orders.find((o) => o.id === orderId);
    if (!order) throw new BusinessError('UNKNOWN_ORDER', `未知订单/批次：${orderId}`);
    const drum = String(drumId);
    const rev = this.state.currentRev[drum];
    if (rev == null) throw new BusinessError('UNKNOWN_DRUM', `未知桶：${drum}`);
    const key = `${drum}#${rev}`;
    const gen = this.state.gens[key] ?? null;
    const drumRec = rec.byDrum[drum] ?? null;
    const band = drumRec?.current ?? null;

    const clear = clearGate(band, Number(order.maxResidue));
    const linerPass = !!gen && gen.installed !== false && gen.liner != null && gen.liner === order.liner;
    const custody = this.state.custody[key] ?? null;
    const sighting = [...this.state.sightings].reverse().find((s) => s.drum === drum && s.rev === rev) ?? null;
    const conflict = this.state.custodyConflicts.find((c) => c.key === key && !c.resolved) ?? null;
    const presence = custody ?? sighting;
    const authorityPass = !!presence && !conflict;
    const claim = this.state.drumClaims[key] ?? null;

    const gates = {
      clear: { pass: clear.pass, band, text: formatInterval(band), maxResidue: Number(order.maxResidue), worst: clear.worst, reason: clear.reason },
      liner: { pass: linerPass, expected: order.liner, actual: gen?.liner ?? null, installed: gen?.installed !== false },
      authority: {
        pass: authorityPass,
        level: custody ? 'taken-over' : sighting ? 'return-sighted' : 'none',
        custody,
        sighting,
        conflict,
      },
    };
    const blockers = [];
    if (!gates.clear.pass) blockers.push(`CLEAR_${clear.reason}`);
    if (!gates.liner.pass) blockers.push('LINER_MISMATCH');
    if (!gates.authority.pass) blockers.push(conflict ? 'CUSTODY_CONFLICT' : 'NO_TRANSFERABLE_CUSTODY');

    return {
      order: { id: order.id, liner: order.liner, maxResidue: Number(order.maxResidue) },
      drum,
      rev,
      key,
      residual: band,
      residualText: formatInterval(band),
      gates,
      pass: gates.clear.pass && gates.liner.pass && gates.authority.pass,
      blockers,
      claim,
    };
  }

  /** 班长视角：哪些桶现在可交哪一单（三闸同时成立且未被占用）。 */
  eligiblePairs() {
    const rec = this.reconcile();
    const pairs = [];
    for (const order of this.config.orders) {
      for (const drum of this.drumIds()) {
        const ev = this.evaluate(order.id, drum, rec);
        if (ev.pass && !ev.claim) pairs.push(ev);
      }
    }
    return pairs;
  }

  // ---------- 班长命令 ----------

  async execute(name, args = {}) {
    const planned = this.planCommand(name, args);
    const entry = { seq: this.state.seq + 1, ts: this.now(), type: 'command', command: { name, args: planned } };
    if (this.journal) await this.journal.append(entry);
    return this._applyCommandEntry(entry);
  }

  _applyCommandEntry(entry) {
    this.reduceCommand(entry.command.name, entry.command.args ?? {}, entry.seq);
    this.state.seq = entry.seq;
    this._rec = null;
    return this._commandResult(entry.command.name, entry.command.args ?? {}, entry.seq);
  }

  _commandResult(name, args, seq) {
    const board = this.snapshot();
    if (name === 'assign') {
      const assignment =
        this.state.assignments.find((a) => a.order === args.order && a.drum === args.drum && a.status === 'active') ??
        this.state.assignments.find((a) => a.seq === seq) ??
        null;
      return { ok: true, command: name, seq, assignment, board };
    }
    if (name === 'hold-send') {
      const request =
        this.state.sendRequests.find((s) => s.order === args.order && s.drum === args.drum) ??
        this.state.sendRequests.find((s) => s.seq === seq) ??
        null;
      return { ok: true, command: name, seq, request, board };
    }
    if (name === 'route') {
      const route =
        this.state.routes.find((r) => r.drum === args.drum && r.station === args.station) ??
        this.state.routes.find((r) => r.seq === seq) ??
        null;
      return { ok: true, command: name, seq, route, board };
    }
    if (name === 'reweigh') {
      const task = this.state.reweighTasks.find((t) => t.seq === seq) ?? null;
      return { ok: true, command: name, seq, task, board };
    }
    return { ok: true, command: name, seq, board };
  }

  planCommand(name, args) {
    switch (name) {
      case 'assign':
        return this._planAssign(args);
      case 'hold-send':
        return this._planHoldSend(args);
      case 'route':
        return this._planRoute(args);
      case 'reweigh':
        return { drums: args.drums ?? null, cycle: args.cycle ?? null };
      case 'ack':
        return { ref: String(args.ref ?? '') };
      case 'cancel-assignment':
        return { order: String(args.order ?? '') };
      case 'resolve-custody':
        return { key: String(args.key ?? ''), keepStation: args.keepStation ?? null };
      default:
        throw new BusinessError('UNKNOWN_COMMAND', `未知班长命令：${name}`);
    }
  }

  _planAssign(args) {
    const order = String(args.order ?? '');
    const drum = String(args.drum ?? '');
    if (!order || !drum) throw new BusinessError('BAD_COMMAND', 'assign 需要 order 与 drum');
    const existing = this.state.assignments.find((a) => a.order === order && a.status === 'active');
    if (existing && existing.drum === drum) return { order, drum, idempotent: true };
    if (existing) throw new BusinessError('ORDER_ALREADY_ASSIGNED', `批次 ${order} 已分派桶 ${existing.drum}（${existing.id}）`, { existing });
    const ev = this.evaluate(order, drum);
    if (!ev.pass) {
      throw new BusinessError('NOT_ELIGIBLE', `桶 ${drum} 尚不能交批次 ${order}：${ev.blockers.join(', ')}`, { evaluation: ev });
    }
    const claim = this.state.drumClaims[ev.key];
    if (claim && !(claim.kind === 'send' && claim.order === order)) {
      throw new BusinessError('DRUM_ALREADY_CLAIMED', `桶 ${drum}#${ev.rev} 已被 ${claim.order} 持有（${claim.ref}），禁止重复派桶`, { claim });
    }
    return { order, drum, convertSend: !!(claim?.kind === 'send' && claim.order === order) };
  }

  _planHoldSend(args) {
    const order = String(args.order ?? '');
    const drum = String(args.drum ?? '');
    if (!order || !drum) throw new BusinessError('BAD_COMMAND', 'hold-send 需要 order 与 drum');
    const activeAssignment = this.state.assignments.find((a) => a.order === order && a.status === 'active');
    if (activeAssignment) throw new BusinessError('ORDER_ALREADY_ASSIGNED', `批次 ${order} 已分派桶 ${activeAssignment.drum}（${activeAssignment.id}），无需再持有送用请求`);
    const existingReq = this.state.sendRequests.find((s) => s.order === order && s.status === 'held');
    if (existingReq && existingReq.drum === drum) return { order, drum, idempotent: true };
    if (existingReq) throw new BusinessError('ORDER_ALREADY_HELD', `批次 ${order} 已持有送用请求 ${existingReq.id}（桶 ${existingReq.drum}）`);
    const ev = this.evaluate(order, drum);
    if (!ev.pass) throw new BusinessError('NOT_ELIGIBLE', `不能为 ${order} 持有桶 ${drum} 的送用请求：${ev.blockers.join(', ')}`, { evaluation: ev });
    const claim = this.state.drumClaims[ev.key];
    if (claim) throw new BusinessError('DRUM_ALREADY_CLAIMED', `桶 ${drum} 已被 ${claim.order} 持有`);
    return { order, drum };
  }

  _planRoute(args) {
    const drum = String(args.drum ?? '');
    const station = String(args.station ?? '');
    if (!drum || !station) throw new BusinessError('BAD_COMMAND', 'route 需要 drum 与 station');
    const st = this.config.workstations?.[station];
    if (!st) throw new BusinessError('UNKNOWN_STATION', `未知工位 ${station}`);
    const rev = this.state.currentRev[drum];
    const gen = this.state.gens[`${drum}#${rev}`];
    if (!gen) throw new BusinessError('UNKNOWN_DRUM_GENERATION', `桶 ${drum} 当前代次未登记`);
    if (!st.types.includes(gen.liner)) {
      const alternatives = Object.entries(this.config.workstations)
        .filter(([id, s]) => s.types.includes(gen.liner))
        .map(([id]) => id);
      throw new BusinessError('ADAPTER_MISMATCH', `工位 ${station} 不适配内胆 ${gen.liner}（${drum} 当前 ${gen.liner}）；适配站：${alternatives.join('/') || '无'}`, {
        station,
        liner: gen.liner,
        alternatives,
      });
    }
    const slot = this._ensureSlot(station);
    // 同一桶在同一站已有有效占用/预留：幂等返回，优先于容量判断（不能被自己的预留挡成满槽）。
    const already = slot.items.find((it) => it.key === `${drum}#${rev}` && (it.status === 'present' || it.status === 'reserved'));
    if (already) return { drum, station, idempotent: true };
    const used = slot.items.filter((it) => it.status === 'present' || it.status === 'reserved').length;
    if (used >= slot.capacity) {
      const alternatives = Object.entries(this.config.workstations)
        .filter(([id, s]) => s.types.includes(gen.liner) && id !== station)
        .map(([id, s]) => ({ station: id, free: Number(s.slots) - (this.state.slots[id]?.items.filter((i) => i.status === 'present' || i.status === 'reserved').length ?? 0) }));
      throw new BusinessError('STATION_FULL', `工位 ${station} 槽位已满（${used}/${slot.capacity}）；可转适配站：${JSON.stringify(alternatives)}`, {
        station,
        capacity: slot.capacity,
        alternatives,
      });
    }
    const claim = this.state.drumClaims[`${drum}#${rev}`];
    if (claim?.kind === 'assignment') throw new BusinessError('DRUM_ALREADY_ASSIGNED', `桶 ${drum} 已分派，不能再转倒空站`);
    return { drum, station };
  }

  reduceCommand(name, args, seq) {
    switch (name) {
      case 'assign':
        return this._doAssign(args, seq);
      case 'hold-send':
        return this._doHoldSend(args, seq);
      case 'route':
        return this._doRoute(args, seq);
      case 'reweigh': {
        const maxCycle = this._maxCycle();
        const cycle = args.cycle ?? maxCycle + 1;
        const task = {
          id: `RW-${String(seq).padStart(4, '0')}`,
          seq,
          cycle: String(cycle),
          drums: args.drums ?? this.drumIds(),
          status: 'requested',
        };
        this.state.reweighTasks.push(task);
        this.state.commandLog.push({ seq, name, args, taskId: task.id });
        return task;
      }
      case 'ack': {
        this.state.reviews.push({ seq, ref: args.ref, at: this.now() });
        this.state.commandLog.push({ seq, name, args });
        return { acknowledged: args.ref };
      }
      case 'cancel-assignment': {
        const asg = this.state.assignments.find((a) => a.order === args.order && a.status === 'active');
        if (!asg) throw new BusinessError('NO_ACTIVE_ASSIGNMENT', `批次 ${args.order} 没有有效分派`);
        asg.status = 'cancelled';
        asg.cancelledSeq = seq;
        delete this.state.drumClaims[asg.key];
        delete this.state.orderAssignments[asg.order];
        this.state.commandLog.push({ seq, name, args });
        return asg;
      }
      case 'resolve-custody': {
        const conflict = this.state.custodyConflicts.find((c) => c.key === args.key && !c.resolved);
        if (!conflict) throw new BusinessError('NO_CONFLICT', `桶代次 ${args.key} 没有未决接管冲突`);
        conflict.resolved = true;
        const kept =
          conflict.claims.find((c) => c.station === args.keepStation) ??
          conflict.claims[0];
        conflict.resolution = { keepStation: kept.station, seq };
        // 班长裁决：恢复被保留方的实际接管，并撤下另一方的冲突槽位。
        this.state.custody[args.key] = { station: kept.station, intake: kept.intake ?? null, seq: kept.seq ?? seq, resolvedBy: seq };
        for (const slot of Object.values(this.state.slots)) {
          const live = slot.items.filter((it) => it.key === args.key && it.status !== 'released');
          if (slot.station === kept.station) {
            for (const it of live) {
              it.status = 'present';
              if (kept.intake) it.intake = kept.intake;
            }
            if (!live.length) slot.items.push({ key: args.key, drum: args.key.split('#')[0], rev: Number(args.key.split('#')[1]), status: 'present', intake: kept.intake ?? null, seq });
          } else {
            for (const it of live) it.status = 'conflicting-removed';
          }
        }
        this.state.commandLog.push({ seq, name, args, resolution: conflict.resolution });
        return conflict;
      }
      default:
        throw new BusinessError('UNKNOWN_COMMAND', `未知班长命令：${name}`);
    }
  }

  _doAssign(args, seq) {
    if (args.idempotent) {
      return this.state.assignments.find((a) => a.order === args.order && a.drum === args.drum && a.status === 'active');
    }
    const ev = this.evaluate(args.order, args.drum);
    const id = `ASG-${String(seq).padStart(4, '0')}`;
    const assignment = {
      id,
      seq,
      order: args.order,
      drum: args.drum,
      rev: ev.rev,
      key: ev.key,
      status: 'active',
      residualAtAssign: ev.residual,
      gates: { clear: ev.gates.clear.pass, liner: ev.gates.liner.pass, authority: ev.gates.authority.pass },
      convertedFromSend: !!args.convertSend,
      releasedStation: null,
    };
    this.state.assignments.push(assignment);
    this.state.orderAssignments[args.order] = id;
    this.state.drumClaims[ev.key] = { kind: 'assignment', ref: id, order: args.order, seq };

    // 若由送用请求转来，闭环请求。
    if (args.convertSend) {
      const req = this.state.sendRequests.find((s) => s.order === args.order && s.drum === args.drum && s.status === 'held');
      if (req) {
        req.status = 'converted';
        req.convertedTo = id;
      }
    }
    // 分派=净空桶交出：释放倒空台位槽位（桶离开倒空站，进入批次送用）。
    for (const slot of Object.values(this.state.slots)) {
      const idx = slot.items.findIndex((it) => it.key === ev.key && it.status !== 'released');
      if (idx >= 0) {
        const [item] = slot.items.splice(idx, 1);
        slot.items.push({ ...item, status: 'released', releasedSeq: seq });
        assignment.releasedStation = slot.station;
        const route = this.state.routes.find((r) => r.key === ev.key && r.station === slot.station && r.status !== 'done');
        if (route) route.status = 'done';
      }
    }
    this._addShareRow({
      seq,
      kind: 'allocation',
      drum: args.drum,
      key: ev.key,
      rev: ev.rev,
      order: args.order,
      mass: ev.residual,
      owner: this.poolOwner,
      status: 'assigned',
      note: `三闸通过，桶交批次 ${args.order}`,
    });
    this.state.commandLog.push({ seq, name: 'assign', args });
    return assignment;
  }

  _doHoldSend(args, seq) {
    if (args.idempotent) {
      return this.state.sendRequests.find((s) => s.order === args.order && s.drum === args.drum && s.status === 'held');
    }
    const ev = this.evaluate(args.order, args.drum);
    const id = `SND-${String(seq).padStart(4, '0')}`;
    const req = {
      id,
      seq,
      order: args.order,
      drum: args.drum,
      rev: ev.rev,
      key: ev.key,
      status: 'held',
      residual: ev.residual,
    };
    this.state.sendRequests.push(req);
    this.state.drumClaims[ev.key] = { kind: 'send', ref: id, order: args.order, seq };
    this.state.commandLog.push({ seq, name: 'hold-send', args });
    return req;
  }

  _doRoute(args, seq) {
    if (args.idempotent) {
      return this.state.routes.find((r) => r.drum === args.drum && r.station === args.station && r.status !== 'done');
    }
    const rev = this.state.currentRev[args.drum];
    const key = `${args.drum}#${rev}`;
    const id = `RTE-${String(seq).padStart(4, '0')}`;
    const route = { id, seq, drum: args.drum, rev, key, station: args.station, status: 'reserved' };
    this.state.routes.push(route);
    const slot = this._ensureSlot(args.station);
    slot.items.push({ key, drum: args.drum, rev, status: 'reserved', routeId: id, seq });
    this.state.commandLog.push({ seq, name: 'route', args });
    return route;
  }

  _maxCycle() {
    let max = 0;
    for (const g of this.state.groups) {
      const n = Number(g.cycle);
      if (Number.isFinite(n)) max = Math.max(max, n);
    }
    for (const w of this.state.soloWeights) {
      const n = Number(w.cycle);
      if (Number.isFinite(n)) max = Math.max(max, n);
    }
    return max;
  }

  // ---------- 班长视图 ----------

  buildBlockers(rec, evaluations) {
    const blockers = [];
    for (const c of rec.conflicts) {
      blockers.push({ type: 'reconciliation-conflict', severity: c.severity ?? 'blocker', code: c.code, message: c.message, ref: c.key ?? c.variable ?? null });
    }
    for (const ev of evaluations) {
      if (!ev.gates.liner.pass) {
        blockers.push({
          type: 'liner-incompatible',
          severity: 'info',
          order: ev.order.id,
          drum: ev.drum,
          message: `订单 ${ev.order.id} 要求内胆 ${ev.order.liner}，桶 ${ev.drum} 当前为 ${ev.gates.liner.actual}`,
        });
      }
      if (ev.gates.liner.pass && !ev.gates.clear.pass) {
        blockers.push({
          type: 'residue-blocks-order',
          severity: 'blocker',
          order: ev.order.id,
          drum: ev.drum,
          residual: ev.residualText,
          maxResidue: ev.order.maxResidue,
          reason: ev.gates.clear.reason,
          message: `桶 ${ev.drum} 余料区间 ${ev.residualText}，超出订单 ${ev.order.id} 净空上限 ${ev.order.maxResidue}（保守上界 ${ev.gates.clear.worst}）`,
          actions: ['route-adapted-station', 'combo-reweigh', 'drain-with-evidence'],
        });
      }
      if (ev.gates.liner.pass && ev.gates.clear.pass && !ev.gates.authority.pass) {
        blockers.push({
          type: 'waiting-actual-takeover',
          severity: 'blocker',
          order: ev.order.id,
          drum: ev.drum,
          reason: ev.gates.authority.conflict ? 'CUSTODY_CONFLICT' : 'NO_TRANSFERABLE_CUSTODY',
          message: `桶 ${ev.drum} 已满足净空与内胆，但缺少当前代次的实际接管/退收登记证据`,
        });
      }
    }
    for (const st of this.state.stale) {
      const acked = this.state.reviews.some((rv) => rv.ref === `stale:${st.seq}`);
      blockers.push({
        type: 'stale-generation-record',
        severity: 'warning',
        ref: `stale:${st.seq}`,
        acknowledged: acked,
        seq: st.seq,
        drum: st.drum ?? st.record?.drum ?? null,
        rev: st.rev ?? st.record?.rev ?? null,
        station: st.record?.device ?? null,
        intake: st.record?.intake ?? null,
        receivedLate: !!st.record?.receivedLate,
        message: `旧桶代次补记录（seq ${st.seq}：${st.record?.device} 对 ${st.record?.drum} rev${st.record?.rev}）已被代次栅栏隔离，未触碰当前分派`,
      });
    }
    for (const c of this.state.custodyConflicts.filter((c) => !c.resolved)) {
      blockers.push({
        type: 'custody-conflict',
        severity: 'blocker',
        key: c.key,
        message: `桶代次 ${c.key} 存在两处不同实际接管：${c.claims.map((x) => `${x.station}@${x.intake ?? '?'}`).join(' ↔ ')}；需班长裁决或再称`,
      });
    }
    for (const slot of Object.values(this.state.slots)) {
      const live = slot.items.filter((it) => it.status === 'present' || it.status === 'reserved');
      if (live.length > slot.capacity) {
        blockers.push({ type: 'slot-overbooked', severity: 'blocker', station: slot.station, used: live.length, capacity: slot.capacity });
      }
    }
    for (const t of this.state.reweighTasks.filter((t) => t.status === 'requested')) {
      blockers.push({ type: 'reweigh-requested', severity: 'info', taskId: t.id, cycle: t.cycle, drums: t.drums, message: `组合再称已受理（${t.id}，cycle ${t.cycle}），等待新秤值` });
    }
    for (const cmd of this.state.drainCommands.filter((c) => !c.confirmed)) {
      blockers.push({ type: 'drain-command-pending', severity: 'warning', seq: cmd.seq, drum: cmd.drum, rev: cmd.rev, message: `桶 ${cmd.drum} rev${cmd.rev} 只有倒空命令，实卸承接量未回报；份额与物权仍保留` });
    }
    for (const route of this.state.routes.filter((r) => r.status === 'reserved')) {
      const arrived = this.state.arrivals.some((a) => a.key === route.key && a.station === route.station);
      if (!arrived) {
        blockers.push({ type: 'route-in-transit', severity: 'info', routeId: route.id, drum: route.drum, station: route.station, message: `桶 ${route.drum} 已转往 ${route.station}（槽位预留），等待到站实收` });
      }
    }
    return blockers;
  }

  buildLedger(rec) {
    const drums = this.drumIds().map((drum) => {
      const view = rec.byDrum[drum] ?? null;
      const rev = this.state.currentRev[drum];
      const key = `${drum}#${rev}`;
      const gen = this.state.gens[key] ?? null;
      const rows = this.state.shareRows.filter((r) => r.drum === drum);
      const drains = this.state.drains.filter((d) => d.drum === drum);
      const discharged = drains.reduce(
        (acc, d) => [acc[0] + d.amount[0], acc[1] + d.amount[1]],
        [0, 0],
      );
      const holds = this.state.drainCommands.filter((c) => c.drum === drum && !c.confirmed);
      return {
        drum,
        currentRev: rev,
        liner: gen?.liner ?? null,
        tare: gen?.tare ?? null,
        linerPoints: gen?.labelPoints ?? 0,
        labelConfirmed: !!gen?.labelConfirmed,
        installed: gen?.installed !== false,
        currentResidual: view?.current ?? null,
        currentResidualText: formatInterval(view?.current ?? null),
        weighPhases: view?.generations?.[key]?.phases?.map((p) => ({
          phase: p.index,
          measured: !!p.measured,
          gross: p.gross,
          grossText: formatInterval(p.gross),
          residualFromWeigh: p.residualFromWeigh,
          residualFromWeighText: formatInterval(p.residualFromWeigh),
          residualAfterConservation: p.residual,
          residualText: formatInterval(p.residual),
        })) ?? [],
        discharged,
        dischargedText: formatInterval(discharged),
        pendingHolds: holds.map((h) => ({ seq: h.seq, amount: h.amount, amountText: formatInterval(h.amount) })),
        shareRows: rows,
        owner: this.poolOwner,
        custody: this.state.custody[key] ?? null,
        claim: this.state.drumClaims[key] ?? null,
      };
    });
    return { poolOwner: this.poolOwner, drums, shareRows: this.state.shareRows };
  }

  snapshot() {
    const rec = this.reconcile();
    const evaluations = [];
    for (const order of this.config.orders) {
      for (const drum of this.drumIds()) {
        evaluations.push(this.evaluate(order.id, drum, rec));
      }
    }
    const view = {
      generatedAt: this.now(),
      seq: this.state.seq,
      config: {
        orders: this.config.orders,
        workstations: this.config.workstations,
        drums: this.config.drums,
        poolOwner: this.poolOwner,
      },
      reconciliation: { ok: rec.ok, conflicts: rec.conflicts, notes: rec.notes },
      ledger: this.buildLedger(rec),
      evaluations,
      eligible: evaluations.filter((e) => e.pass && !e.claim),
      assignments: this.state.assignments,
      sendRequests: this.state.sendRequests,
      routes: this.state.routes,
      reweighTasks: this.state.reweighTasks,
      stations: Object.values(this.state.slots).map((s) => ({
        station: s.station,
        types: s.types,
        capacity: s.capacity,
        items: s.items,
        free: s.capacity - s.items.filter((i) => i.status === 'present' || i.status === 'reserved').length,
      })),
      stale: this.state.stale,
      custodyConflicts: this.state.custodyConflicts,
      blockers: this.buildBlockers(rec, evaluations),
      audit: this.state.audit,
      shareRows: this.state.shareRows,
    };
    // 看板是时点视图：深拷贝，避免调用方持有引用后被后续归约改写。
    return structuredClone(view);
  }
}
