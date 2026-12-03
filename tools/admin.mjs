// 两站联调：为每份现场资料各拉起一个本机设备进程，经本地消息协议汇流后做领域裁决，
// 再把裁决报文回投各站 /inbox（收讫不等于执行；本项目不做任何设备或起重控制）。
//
//   node tools/admin.mjs inputs.json inputs-b.json
//   node tools/admin.mjs --out report.json inputs.json inputs-b.json
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { buildRegistry, orderView, KNOWN_STREAMS } from '../lib/domain.mjs';
import { drainDevice, postInbox, localMessageId } from '../lib/protocol.mjs';

const deviceProgram = fileURLToPath(new URL('./device.mjs', import.meta.url));

async function startDevice(filename) {
  const child = spawn(process.execPath, [deviceProgram, filename], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const stdout = createInterface({ input: child.stdout });
  const line = await Promise.race([
    once(stdout, 'line'),
    once(child, 'exit').then(() => { throw new Error(`设备进程未启动: ${filename}`); }),
  ]);
  const origin = 'http://127.0.0.1:' + JSON.parse(line[0]).port;
  return { origin, child, stdout, filename };
}

async function stopDevice(device) {
  device.child.kill();
  await once(device.child, 'exit').catch(() => {});
}

function summarize(registry) {
  const lines = [];
  lines.push('== 受理裁决 ==');
  for (const d of registry.decisions) {
    lines.push(
      `${d.requestId} ${d.task} ${d.needs.join('+')}@t${d.at} -> ` +
      (d.approved ? `获批，吊具 ${d.unit}${d.dual ? '（双点须分端确证）' : ''}` : `驳回：${d.reason}`)
    );
  }

  lines.push('', '== 隔离样本（不计入载荷）==');
  for (const s of registry.quarantined) {
    lines.push(`${s.id} 任务${s.task} 吊具${s.unit}/${s.boot}：${s.reason}`);
  }
  const grounded = [...registry.tasks.values()].flatMap(t =>
    t.samples.filter(x => x.status === 'grounded').map(s => ({ task: t.task, ...s })));
  for (const s of grounded) {
    lines.push(`${s.id} 任务${s.task} 吊具${s.unit}：读数时托架仍落地（${s.reason}），不推断接管`);
  }

  lines.push('', '== 任务对账 ==');
  for (const r of registry.reconciliation) {
    const e = r.evidence;
    lines.push(
      `${r.task} [${r.status}] 需要${r.required.join('+')}；指令收讫 t${e.commandAckAt ?? '-'}，` +
      `首次确证受力 t${e.firstLoadAt ?? '-'}，` +
      (e.dualTakeover ? `双点同时承重 t${e.dualTakeover.at}（${e.dualTakeover.unit}）` : '无双点重叠承重')
    );
    if (e.sequentialNonOverlap.length) {
      lines.push(`  ! ${e.sequentialNonOverlap.map(x => x.unit).join(',')} 两端读数先后不重叠，不构成同次成套交付`);
    }
    lines.push(`  吊具占用 ${r.units.occupied.join(',') || '无'}，已释放 ${r.units.returned.join(',') || '无'}`);
    for (const p of r.passages) {
      lines.push(`  经过 ${p.point} t${p.at}${p.late || p.detectedLate ? '（迟报，仅挂原单查询）' : ''}`);
    }
    for (const x of r.contradictions) lines.push(`  矛盾：${x.code} ${x.message}`);
  }
  return lines.join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const outIndex = argv.indexOf('--out');
  let outFile = null;
  if (outIndex !== -1) {
    outFile = argv[outIndex + 1];
    argv.splice(outIndex, 2);
  }
  const files = argv;
  if (files.length === 0) throw new Error('用法：node tools/admin.mjs [--out 报告路径] 资料路径...');

  const devices = [];
  try {
    for (const file of files) devices.push(await startDevice(path.resolve(file)));

    const sources = [];
    const inboxReceipts = [];
    for (const device of devices) {
      const source = await drainDevice(device.origin, KNOWN_STREAMS);
      const stationId = source.station?.[0]?.id ?? path.basename(device.filename);
      sources.push({ station: stationId, source });
    }

    const registry = buildRegistry(sources);

    // 裁决报文回投各站。202 只是收讫；真正的业务事实以物证来件为准。
    for (const [index, device] of devices.entries()) {
      const stationId = sources[index].station;
      for (const decision of registry.decisions) {
        const receipt = await postInbox(device.origin, localMessageId('dec'), {
          kind: 'request-decision', station: stationId, ...decision,
        });
        inboxReceipts.push({ station: stationId, id: receipt.id });
      }
      for (const taskId of registry.reconciliation.map(x => x.task)) {
        await postInbox(device.origin, localMessageId('ord'), {
          kind: 'order-view', station: stationId, order: orderView(registry, taskId),
        });
      }
    }

    const report = {
      generatedAt: new Date().toISOString(),
      stations: sources.map(s => ({
        station: s.station, role: s.source.station?.[0]?.role ?? null,
      })),
      malformed: registry.malformed,
      decisions: registry.decisions,
      quarantined: registry.quarantined,
      reconciliation: registry.reconciliation,
      orders: registry.reconciliation.map(x => orderView(registry, x.task)),
      inboxReceipts,
    };
    if (outFile) await writeFile(path.resolve(outFile), JSON.stringify(report, null, 2));
    console.log(summarize(registry));
    if (outFile) console.log(`\n完整报告已写入 ${outFile}`);
  } finally {
    await Promise.all(devices.map(stopDevice));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
