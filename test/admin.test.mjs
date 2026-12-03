import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildRegistry, orderView, KNOWN_STREAMS } from '../lib/domain.mjs';
import { drainDevice, drainFeed, postInbox, ProtocolError } from '../lib/protocol.mjs';

const root = new URL('../', import.meta.url);
const fileA = fileURLToPath(new URL('inputs.json', root));
const fileB = fileURLToPath(new URL('inputs-b.json', root));
const deviceProgram = fileURLToPath(new URL('tools/device.mjs', root));
const adminProgram = fileURLToPath(new URL('tools/admin.mjs', root));

async function startDevice(filename) {
  const child = spawn(process.execPath, [deviceProgram, filename], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  const stdout = createInterface({ input: child.stdout });
  const line = await Promise.race([
    once(stdout, 'line'),
    exited.then(() => { throw new Error('设备进程未启动'); }),
  ]);
  const origin = 'http://127.0.0.1:' + JSON.parse(line[0]).port;
  return {
    origin,
    stop: async () => { child.kill(); await exited.catch(() => {}); },
  };
}

test('协议客户端：分页汇流与分页校验', async () => {
  const device = await startDevice(fileA);
  try {
    const source = await drainDevice(device.origin, ['wires', 'witness']);
    const raw = JSON.parse(await readFile(fileA, 'utf8'));
    assert.equal(source.wires.length, raw.wires.length);
    assert.deepEqual(source.wires, raw.wires);
    // 小页大小也能完整汇流
    const again = await drainFeed(device.origin, 'wires', { pageSize: 2 });
    assert.equal(again.length, raw.wires.length);
    // 设备端对越界偏移返回 400，客户端协议方法转为 ProtocolError
    await assert.rejects(async () => {
      const res = await fetch(device.origin + '/feed?stream=wires&offset=9999&limit=10');
      if (!res.ok) throw new ProtocolError(res.status, await res.json());
    }, ProtocolError);
  } finally {
    await device.stop();
  }
});

test('两站汇流建账：各自角色来件合并后规则判定一致', async () => {
  const [da, db] = await Promise.all([startDevice(fileA), startDevice(fileB)]);
  try {
    const [sa, sb] = await Promise.all([
      drainDevice(da.origin, KNOWN_STREAMS),
      drainDevice(db.origin, KNOWN_STREAMS),
    ]);
    const registry = buildRegistry([
      { station: sa.station[0].id, source: sa },
      { station: sb.station[0].id, source: sb },
    ]);
    // B 站迟报经过出现在 M3 原单，且不影响 L1 释放
    const view = orderView(registry, 'M3');
    assert.ok(view.passages.some(p => p.late && p.detectedLate));
    assert.equal(registry.units.get('L1').currentTask, null);
    // M6 仅到中途，L2 保持占用
    assert.deepEqual(
      registry.reconciliation.find(r => r.task === 'M6').units.occupied,
      ['L2'],
    );
    // 无矛盾
    assert.deepEqual(registry.reconciliation.flatMap(r => r.contradictions), []);
  } finally {
    await Promise.all([da.stop(), db.stop()]);
  }
});

test('inbox 只给收讫：裁决回投得 202，报文 id 原样返回，业务状态以物证为准', async () => {
  const device = await startDevice(fileB);
  try {
    const receipt = await postInbox(device.origin, 'msg-1', { kind: 'request-decision', approved: true });
    assert.deepEqual(receipt, { id: 'msg-1', kind: 'receipt' });
    // 非法报文被设备端拒绝
    await assert.rejects(() => postInbox(device.origin, '', { kind: 'x' }), ProtocolError);
  } finally {
    await device.stop();
  }
});

test('admin CLI 端到端：拉起两站、汇流裁决、回投并产出报告', { timeout: 15000 }, async () => {
  const child = spawn(process.execPath, [adminProgram, fileA, fileB], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  let err = '';
  child.stderr.on('data', d => { err += d; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, err);
  assert.match(out, /n7.*驳回：no-split-unit-available/);
  assert.match(out, /M6 \[in-transit\]/);
  assert.match(out, /迟报，仅挂原单查询/);
  assert.match(out, /sensor-fault/);
});
