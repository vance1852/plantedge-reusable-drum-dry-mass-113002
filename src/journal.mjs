// 追加式事件日志：设备原始记录与班长命令都先落盘再归约。
// 重开服务时整簿重放即可重建状态；旧代次补记录在归约层被代次栅栏隔离，
// 不会冲掉正在使用的分派（见 engine.mjs）。

import { appendFile, mkdir, readFile, access } from 'node:fs/promises';
import { join } from 'node:path';

export class JsonlJournal {
  constructor(file) {
    this.file = file;
  }

  static async open(dir) {
    await mkdir(dir, { recursive: true });
    return new JsonlJournal(join(dir, 'journal.jsonl'));
  }

  async exists() {
    try {
      await access(this.file);
      return true;
    } catch {
      return false;
    }
  }

  async append(entry) {
    await appendFile(this.file, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }

  async readAll() {
    let text;
    try {
      text = await readFile(this.file, 'utf8');
    } catch {
      return [];
    }
    const entries = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      entries.push(JSON.parse(trimmed));
    }
    return entries;
  }
}

// 内存日志（测试/演示的无盘路径），接口与 JsonlJournal 对齐。
export class MemoryJournal {
  constructor() {
    this.entries = [];
  }

  async exists() {
    return this.entries.length > 0;
  }

  async append(entry) {
    this.entries.push(entry);
    return entry;
  }

  async readAll() {
    return this.entries.slice();
  }
}
