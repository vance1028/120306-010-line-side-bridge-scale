import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildRegistry, orderView, mergeWindows, overlapWindows } from '../lib/domain.mjs';

const root = new URL('../', import.meta.url);
const load = name => readFile(fileURLToPath(new URL(name, root)), 'utf8').then(JSON.parse);
async function fixture() {
  const [a, b] = await Promise.all([load('inputs.json'), load('inputs-b.json')]);
  return buildRegistry([{ station: 'A', source: a }, { station: 'B', source: b }]);
}

const byId = (registry, taskId) => registry.tasks.get(taskId);
const sample = (registry, taskId, id) => byId(registry, taskId).samples.find(s => s.id === id);
const decision = (registry, id) => registry.decisions.find(d => d.requestId === id);
const row = (registry, taskId) => registry.reconciliation.find(r => r.task === taskId);

test('窗口工具：相接合并、严格重叠时端点相接不算共同承重', () => {
  assert.deepEqual(mergeWindows([[1, 3], [3, 5], [8, 9]]), [[1, 5], [8, 9]]);
  assert.deepEqual(overlapWindows([[1, 4]], [[4, 6]]), []);
  assert.deepEqual(overlapWindows([[1, 5]], [[4, 6]]), [[4, 5]]);
});

test('起吊指令收讫不等于荷重：M1 指令 t4 早于首个确证受力 t5', async () => {
  const r = await fixture();
  const m1 = row(r, 'M1');
  assert.equal(m1.evidence.commandAckAt, 4);
  assert.equal(m1.evidence.firstLoadAt, 5);
  assert.ok(m1.evidence.firstLoadAt > m1.evidence.commandAckAt);
});

test('托架一侧落地时该读数标记 grounded，不得据此推断另一侧接管', async () => {
  const r = await fixture();
  assert.equal(sample(r, 'M1', 'e3').status, 'grounded');
  assert.match(sample(r, 'M1', 'e3').reason, /end-on-floor:right/);
  // 被接地的读数不进入受力窗口
  const m1 = byId(r, 'M1');
  assert.deepEqual(m1.windows.get('L2').right, []);
});

test('双点材料：先后不重叠的两段读数不构成同次成套接管', async () => {
  const r = await fixture();
  const m1 = row(r, 'M1');
  assert.equal(m1.evidence.dualTakeover, null);
  // M1 的 L2 左端有窗口、右端因接地无窗口，因此不算两端齐套
  assert.equal(byId(r, 'M1').dualWindows.length, 0);
});

test('没有绑定现场吊具见证的补传样本一律隔离', async () => {
  const r = await fixture();
  for (const id of ['e4', 'e8', 'e11']) {
    const s = r.quarantined.find(q => q.id === id);
    assert.equal(s.reason, 'unwitnessed-sample', `${id} 应因无见证被隔离`);
  }
});

test('传感器损坏：故障 boot 的跨故障样本隔离，便携秤物证可替代落地与摘钩', async () => {
  const r = await fixture();
  assert.equal(sample(r, 'M3', 'e6').status, 'admitted'); // 故障前
  assert.equal(sample(r, 'M3', 'e7').status, 'quarantined');
  assert.equal(sample(r, 'M3', 'e7').reason, 'sensor-fault');
  const m3 = byId(r, 'M3');
  // 落地由便携秤 p1 确证，摘钩由便携秤 p2 确证，随后归库，吊具仍可释放
  assert.deepEqual(m3.returns.map(x => x.unit), ['L1']);
  assert.equal(m3.returns[0].unhookedAt, 40);
  assert.ok(r.units.get('L1').faultyBoots.has('h'));
  // 现场称量进入原单
  assert.deepEqual(m3.weighings.map(w => w.id), ['p1']);
});

test('双点任务必须使用分端吊具，且两端受力窗口严格重叠才确证接管', async () => {
  const r = await fixture();
  assert.equal(decision(r, 'n1').unit, 'L2'); // L2 是唯一 split
  const m4 = row(r, 'M4');
  assert.equal(m4.evidence.dualTakeover.unit, 'L2');
  assert.equal(m4.evidence.dualTakeover.at, 48);
});

test('独立地面支撑允许接收点提前接走，已接受任务状态为 accepted', async () => {
  const r = await fixture();
  const m2 = row(r, 'M2');
  assert.equal(m2.status, 'accepted');
  assert.ok(m2.handoff.independentGround.some(g => g.point === 'B-dock'));
  assert.deepEqual(m2.contradictions, []);
});

test('迟报的旧托架经过只挂原单查询，不占正在接续的吊具', async () => {
  const r = await fixture();
  const view = orderView(r, 'M3');
  const late = view.passages.find(p => p.id === 'q2');
  assert.equal(late.late, true);
  assert.equal(late.detectedLate, true);
  // L1 已凭 M3 的物证归库，后续 M3 之后 L1 不再被该迟报占用
  assert.equal(r.units.get('L1').currentTask, null);
  // 未登记任务不能查原单
  assert.equal(orderView(r, 'M5'), null);
});

test('只确定到过中途的材料不释放吊具，其后的双点请求被驳回', async () => {
  const r = await fixture();
  const m6 = row(r, 'M6');
  assert.equal(m6.status, 'in-transit');
  assert.deepEqual(m6.units.occupied, ['L2']);
  assert.deepEqual(m6.units.returned, []);
  assert.equal(decision(r, 'n7').approved, false);
  assert.equal(decision(r, 'n7').reason, 'no-split-unit-available');
  // 未登记的 M5 请求按未知任务驳回
  assert.equal(decision(r, 'n5').reason, 'unknown-task');
});

test('主联调数据全程无矛盾，最终分配与在途/归库/客户已收一致', async () => {
  const r = await fixture();
  const all = r.reconciliation.flatMap(x => x.contradictions);
  assert.deepEqual(all, []);
  const accepted = r.reconciliation.filter(x => x.status === 'accepted').map(x => x.task);
  assert.deepEqual(accepted.sort(), ['M1', 'M2', 'M3', 'M4']);
  // 已接收任务的吊具全部释放
  for (const t of accepted) {
    assert.deepEqual(row(r, t).units.occupied, []);
  }
});

test('矛盾夹具：悬空接收、称重不符、无摘钩归库、双重占用均能被识别', () => {
  const source = {
    station: [{ id: 'Z', role: 'sender' }],
    lifts: [{ id: 'S', kind: 'split' }, { id: 'T', kind: 'total' }],
    holds: [
      { task: 'X1', frame: 'F', required: ['left', 'right'], held: ['S'] },
      { task: 'X2', frame: 'G', required: ['left'], held: ['S', 'T'] },
    ],
    wires: [
      { id: 'z1', unit: 'S', boot: '1', kind: 'force', task: 'X1', side: 'left', time: [5, 8], kg: 8 },
      { id: 'z2', unit: 'S', boot: '1', kind: 'force', task: 'X1', side: 'right', time: [5, 8], kg: 9 },
      { id: 'z3', unit: 'S', boot: '2', kind: 'force', task: 'X2', side: 'left', time: [6, 7], kg: 20 },
    ],
    witness: [
      { id: 'w', unit: 'S', boot: '1', task: 'X1', from: 4, to: 9 },
      { id: 'w2', unit: 'S', boot: '2', task: 'X2', from: 4, to: 9 },
    ],
    floor: [
      { id: 'f1', kind: 'stored', unit: 'S', task: 'X1', at: 9 }, // 无 unhook
      { id: 'f2', kind: 'landed', task: 'X2', at: 10 },
      { id: 'f3', kind: 'unhook', unit: 'T', task: 'X2', at: 11 },
      { id: 'f4', kind: 'stored', unit: 'T', task: 'X2', at: 12 },
    ],
    ground: [],
    goods: [
      // X1：受力窗口内（t5-8）即被接收，无落地物证 -> 悬空接收
      { id: 'g1', task: 'X1', kind: 'accepted', at: 7, point: 'B', kg: 99 },
      // X2：接收质量与便携秤称量相差超过 1kg
      { id: 'g2', task: 'X2', kind: 'accepted', at: 11, point: 'B', kg: 25 },
    ],
    portable: [{ id: 'p', kind: 'weigh', task: 'X2', at: 10, kg: 20 }],
    faults: [], passages: [], commands: [{ id: 'c', task: 'X1', unit: 'S', at: 4 }],
    requests: [],
  };
  const r = buildRegistry([{ station: 'Z', source }]);
  const codes = new Set(r.reconciliation.flatMap(x => x.contradictions.map(c => c.code)));
  assert.ok(codes.has('accepted-while-airborne'));
  assert.ok(codes.has('stored-without-unhook'));
  assert.ok(codes.has('weight-mismatch'));
  // S 与 T 的受力窗口 [5,8) 与 [6,7) 分属不同任务且重叠 -> 双重占用
  assert.ok(codes.has('sling-double-booking'));
});

test('畸形来件进入 malformed 而不是中断建账', () => {
  const source = {
    lifts: 'not-an-array',
    wires: [{ id: 'bad', unit: 'S' }], // 缺 task
    holds: [{ frame: 'F' }],          // 缺业务键
  };
  const r = buildRegistry([{ station: 'Z', source }]);
  assert.ok(r.malformed.some(m => m.stream === 'lifts'));
  assert.ok(r.malformed.some(m => m.stream === 'wires'));
  assert.ok(r.malformed.some(m => m.stream === 'holds'));
});
