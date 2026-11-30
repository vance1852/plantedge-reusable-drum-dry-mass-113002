import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("同次合秤有独立 B 读数，A 的跨点接收来自不同代。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.equal(records.events[0].cycle,records.events[2].cycle);
  assert.notEqual(records.events[5].rev,records.events[6].rev);
});
