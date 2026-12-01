// 设备接入（本地回环联调）：
//  - fixtures/wire.json 是两次 TCP 连接的十六进制分片；拼接后为 UTF-8 换行分隔 JSON 信封。
//  - 本模块负责字节流重组、NDJSON 分帧，并把信封里的 record 交给业务引擎。
//  - 分片边界没有消息含义，因此按字节流 + 换行分帧，而不是按分片解析。

import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';

export async function loadWire(path = 'fixtures/wire.json') {
  return JSON.parse(await readFile(path, 'utf8'));
}

export function decodeSessionChunks(chunks) {
  return Buffer.concat(chunks.map((hex) => Buffer.from(hex, 'hex'))).toString('utf8');
}

// 从任意异步字节流中解析换行分隔的 JSON 消息，容忍跨 chunk 的半行。
export async function* iterateNdjson(stream) {
  let buffer = '';
  for await (const chunk of stream) {
    buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) yield JSON.parse(line);
    }
  }
  const tail = buffer.trim();
  if (tail) yield JSON.parse(tail);
}

// 启动一个回放服务器：每条新连接依次发送 wire 中的下一个会话分片字节。
export function createWireReplayServer(wire, options = {}) {
  const { host = '127.0.0.1', port = 0 } = options;
  let sessionIndex = 0;
  const server = createServer((socket) => {
    const chunks = wire[sessionIndex] ?? [];
    sessionIndex += 1;
    for (const hex of chunks) socket.write(Buffer.from(hex, 'hex'));
    socket.end();
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

function connectOnce(host, port) {
  const client = connect({ host, port });
  return new Promise((resolve, reject) => {
    client.once('connect', () => resolve(client));
    client.once('error', reject);
  });
}

/**
 * 按 fixtures/wire.json 的两次 TCP 连接把全部报文真实走一遍回环，
 * 逐条把 envelope.record 送入 engine.ingest。返回收到的信封与归约结果。
 */
export async function replayWireToEngine(engine, wire, options = {}) {
  const server = await createWireReplayServer(wire, options);
  const address = server.address();
  const host = options.host ?? address.address;
  const port = options.port ?? address.port;
  const envelopes = [];
  try {
    for (let i = 0; i < wire.length; i += 1) {
      const client = await connectOnce(host, port);
      const messages = [];
      for await (const envelope of iterateNdjson(client)) {
        messages.push(envelope);
        const outcome = await engine.ingest(envelope.record, {
          source: `tcp:wire-session-${i}`,
          channel: envelope.channel,
          session: envelope.session,
        });
        envelopes.push({ envelope, outcome });
      }
      client.destroy();
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return envelopes;
}

/**
 * 通用本地设备推送：起一次性回环服务器，把给定业务记录包成 NDJSON 信封，
 * 通过一条 TCP 连接发送给引擎（用于联调脚本里的后续设备回报，如 B 桶倒空/实收）。
 */
export async function feedRecordsOverTcp(engine, records, options = {}) {
  const { host = '127.0.0.1', port = 0, session = 'sim' } = options;
  const payload = records
    .map((record) => JSON.stringify({ channel: 'events', session: record.device ?? session, record }))
    .join('\n') + '\n';
  const server = createServer((socket) => {
    socket.write(Buffer.from(payload, 'utf8'));
    socket.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  const client = await connectOnce(address.address, address.port);
  const outcomes = [];
  try {
    for await (const envelope of iterateNdjson(client)) {
      outcomes.push(
        await engine.ingest(envelope.record, { source: 'tcp:sim', channel: envelope.channel, session: envelope.session }),
      );
    }
    client.destroy();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return outcomes;
}

export { once };
