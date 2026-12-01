#!/usr/bin/env node
// 班长本地控制台：
//   node src/lead.mjs board [--state DIR] [--json] [--wire]
//   node src/lead.mjs demo [--json]
//   node src/lead.mjs serve [--port 8787] [--state DIR]
//   node src/lead.mjs replay-wire [--state DIR]
//   node src/lead.mjs assign <order> <drum> [--state DIR]
//   node src/lead.mjs hold-send <order> <drum> [--state DIR]
//   node src/lead.mjs route <drum> <station> [--state DIR]
//   node src/lead.mjs reweigh [--drums A,B] [--cycle 3] [--state DIR]
//   node src/lead.mjs ack <ref> [--state DIR]
//   node src/lead.mjs cancel-assignment <order> [--state DIR]

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Workshop, BusinessError } from './engine.mjs';
import { renderBoard, renderChecks } from './report.mjs';
import { runDemo, FIXTURES_DIR } from './demo.mjs';
import { loadWire, replayWireToEngine } from './wire.mjs';
import { startApiServer } from './server.mjs';
import { readInput } from '../input.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_STATE = join(REPO_ROOT, '.runtime', 'workshop');

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next != null && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { command: positional[0] ?? 'board', positional: positional.slice(1), flags };
}

async function openPersistent(stateDir, folder, { seed = true } = {}) {
  const { records } = await readInput(folder);
  const engine = await Workshop.fromFixtures({ stateDir, folder });
  if (seed && engine.state.seq === 0) {
    await engine.seedFixtureEvents(records);
  }
  return { engine, records };
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function main() {
  const { command, positional, flags } = parseArgs(process.argv.slice(2));
  const asJson = flags.json === true;
  const stateDir = typeof flags.state === 'string' ? flags.state : DEFAULT_STATE;
  const folder = typeof flags.folder === 'string' ? flags.folder : FIXTURES_DIR;

  if (command === 'demo') {
    const result = await runDemo({ stateDir: typeof flags.state === 'string' ? flags.state : null });
    if (asJson) {
      printJson({ ok: result.ok, checks: result.checks, stateDir: result.stateDir });
    } else {
      console.log(renderBoard(result.board1));
      console.log('\n########## 班长办理 + 重开 + 后续设备证据后的最终看板 ##########\n');
      console.log(renderBoard(result.boardFinal));
      const verdict = renderChecks(result.checks);
      console.log(verdict.text);
      console.log(`\n本次联调使用临时状态目录：${result.stateDir}（剧本自包含，退出后自动清理；持久化办理请用 --state）`);
    }
    await result.cleanup?.();
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  if (command === 'board') {
    let engine;
    if (flags.state && flags.wire) {
      const opened = await openPersistent(stateDir, folder, { seed: false });
      engine = opened.engine;
      const wire = await loadWire(join(folder, 'wire.json'));
      await replayWireToEngine(engine, wire);
    } else if (flags.state) {
      const opened = await openPersistent(stateDir, folder);
      engine = opened.engine;
    } else {
      // 默认：只读回放随仓夹具 records.json，不写状态目录。
      const { records } = await readInput(folder);
      engine = new Workshop({ config: { drums: records.drums, orders: records.orders, workstations: records.workstations } });
      await engine.seedFixtureEvents(records);
    }
    const snap = engine.snapshot();
    if (asJson) printJson(snap);
    else console.log(renderBoard(snap));
    return;
  }

  if (command === 'serve') {
    const { engine } = await openPersistent(stateDir, folder);
    const { url } = await startApiServer(engine, { port: Number(flags.port ?? 8787), wirePath: join(folder, 'wire.json') });
    console.log(`退收业务 API 已启动：${url}（Ctrl+C 停止）`);
    console.log('  GET  /api/state  GET /api/eligible  POST /api/command  POST /api/ingest  POST /api/wire-replay');
    await new Promise(() => {});
    return;
  }

  if (command === 'replay-wire') {
    const { engine } = await openPersistent(stateDir, folder, { seed: false });
    const wire = await loadWire(join(folder, 'wire.json'));
    const envelopes = await replayWireToEngine(engine, wire);
    console.log(`经回环 TCP 投递 ${envelopes.length} 条信封；状态 seq=${engine.state.seq}`);
    for (const e of envelopes) {
      console.log(`  ${e.outcome?.status?.padEnd(8)} ${e.envelope.session.padEnd(9)} ${e.envelope.record.kind.padEnd(12)} ${e.outcome?.code ?? ''}`);
    }
    if (asJson) printJson(engine.snapshot());
    else console.log(renderBoard(engine.snapshot()));
    return;
  }

  // 班长写命令：在持久状态目录上办理。
  const { engine } = await openPersistent(stateDir, folder);
  let result;
  if (command === 'assign') {
    const [order, drum] = positional;
    result = await engine.execute('assign', { order, drum });
  } else if (command === 'hold-send') {
    const [order, drum] = positional;
    result = await engine.execute('hold-send', { order, drum });
  } else if (command === 'route') {
    const [drum, station] = positional;
    result = await engine.execute('route', { drum, station });
  } else if (command === 'reweigh') {
    result = await engine.execute('reweigh', {
      drums: typeof flags.drums === 'string' ? flags.drums.split(',').map((s) => s.trim()) : null,
      cycle: flags.cycle ?? null,
    });
  } else if (command === 'ack') {
    result = await engine.execute('ack', { ref: positional[0] });
  } else if (command === 'cancel-assignment') {
    result = await engine.execute('cancel-assignment', { order: positional[0] });
  } else {
    throw new BusinessError('UNKNOWN_COMMAND', `未知命令：${command}（可用 board/demo/serve/replay-wire/assign/hold-send/route/reweigh/ack/cancel-assignment）`);
  }

  if (asJson) printJson(result);
  else {
    console.log(`命令 ${command} 已受理。`);
    if (result.assignment) console.log(`  分派 ${result.assignment.id}：${result.assignment.order} → ${result.assignment.drum}#rev${result.assignment.rev}（${result.assignment.status}）`);
    if (result.request) console.log(`  送用请求 ${result.request.id}：${result.request.order} ← ${result.request.drum}（${result.request.status}）`);
    if (result.route) console.log(`  转站 ${result.route.id}：桶 ${result.route.drum} → ${result.route.station}（${result.route.status}）`);
    if (result.taskId || result.task) console.log(`  再称任务：${result.task?.id ?? result.taskId} cycle=${result.task?.cycle ?? ''}`);
    console.log(renderBoard(engine.snapshot()));
  }
}

main().catch((err) => {
  console.error(`[${err.code ?? 'ERROR'}] ${err.message}`);
  if (err.details) console.error(JSON.stringify(err.details, null, 2));
  process.exit(1);
});

// 供测试/脚本在不解析 CLI 参数时复用临时目录。
export { mkdtemp, tmpdir, join };
