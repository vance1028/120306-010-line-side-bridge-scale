// 园区共用转运吊具：称重见证与交接的领域核心。
// 纯函数、无 I/O。所有时间均为合成时刻（整数刻度），载荷为合成公斤数。
//
// 关键约定：
// - 起吊指令收讫(commands)只表示意图，不表示已荷重；荷重只承认被现场吊具见证(witness)
//   绑定、且检测时刻托架对应端未落地的传感样本。
// - 旧吊具(total)只报合力；新吊具(split)分端报力。双点材料必须看到两端同时受力的
//   重叠窗口，先后不重叠的两段读数不构成同次成套接管。
// - 便携秤(portable)与地面标记(ground)是独立物证，可替代损坏传感器证明落地与摘钩。
// - 迟报经过(passages.late)只挂回原单查询，不改变在途吊具的占用与释放。

export const KNOWN_STREAMS = [
  'station', 'lifts', 'wires', 'witness', 'holds', 'floor', 'ground',
  'goods', 'portable', 'faults', 'passages', 'commands', 'requests',
];

const ENDS = ['left', 'right'];
// 同时刻事件的处理次序：物证先于读数，读数先于受理。
const RANK = {
  ground: 0, floor: 1, portable: 1, faults: 1, witness: 2,
  wires: 3, commands: 4, goods: 5, passages: 6, requests: 7,
};
export const WEIGHT_TOLERANCE_KG = 1;

const isObject = v => v && typeof v === 'object' && !Array.isArray(v);

function startOf(rec) {
  if (Number.isFinite(rec.at)) return rec.at;
  if (Array.isArray(rec.time)) return rec.time[0];
  return Number.POSITIVE_INFINITY;
}

// 合并相交或相接的区间，返回互不相交的并集区间。
export function mergeWindows(intervals) {
  const sorted = intervals
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

// 两组窗口的严格重叠（仅端点相接不算共同承重时长）。
export function overlapWindows(a, b) {
  const out = [];
  for (const [a0, a1] of a) {
    for (const [b0, b1] of b) {
      const lo = Math.max(a0, b0);
      const hi = Math.min(a1, b1);
      if (lo < hi) out.push([lo, hi]);
    }
  }
  return mergeWindows(out);
}

// 这些资料流以业务键（task/unit）标识，不要求报文 id。
const KEYED_STREAMS = new Set(['holds', 'lifts']);

const TASK_KEYED = new Set(['holds', 'wires', 'floor', 'ground', 'goods', 'portable', 'faults', 'passages', 'commands']);

function validateBase(rec, stream) {
  if (!isObject(rec)) return '来件不是对象';
  if (stream === 'station') {
    if (!rec.id || typeof rec.id !== 'string') return '站点缺少 id';
    return null;
  }
  if (KEYED_STREAMS.has(stream)) {
    if (!rec.id && !rec.task) return '缺少业务键 id/task';
    return null;
  }
  if (!rec.id || typeof rec.id !== 'string') return '缺少 id';
  if (TASK_KEYED.has(stream) && (!rec.task || typeof rec.task !== 'string')) {
    return '事件来件缺少 task';
  }
  if (stream === 'requests' && (!rec.task || typeof rec.task !== 'string')) return '缺少 task';
  return null;
}

// 汇总多个本机设备资料源。sources: [{ station, source }]
export function normalize(sources) {
  const records = [];
  const malformed = [];
  for (const { station, source } of sources) {
    if (!isObject(source)) {
      malformed.push({ station, reason: '资料不是 JSON 对象' });
      continue;
    }
    for (const stream of KNOWN_STREAMS) {
      const entries = source[stream];
      if (entries == null) continue;
      if (!Array.isArray(entries)) {
        malformed.push({ station, stream, reason: '资料流不是数组' });
        continue;
      }
      for (const rec of entries) {
        const err = validateBase(rec, stream);
        if (err) {
          malformed.push({ station, stream, rec, reason: err });
          continue;
        }
        records.push({ station, stream, ...rec });
      }
    }
  }
  records.sort((a, b) => {
    const sa = startOf(a);
    const sb = startOf(b);
    return sa - sb || (RANK[a.stream] ?? 9) - (RANK[b.stream] ?? 9) ||
      String(a.id ?? a.task ?? a.unit ?? '').localeCompare(String(b.id ?? b.task ?? b.unit ?? ''));
  });
  return { records, malformed };
}

function emptyTask(task) {
  return {
    task,
    frame: null,
    required: [],
    held: [],
    commands: [],
    groundHistory: [],
    ground: Object.fromEntries(ENDS.map(e => [e, null])),
    floor: { landed: null, unhooked: {}, stored: {} },
    portable: [],
    passages: [],
    acceptances: [],
    samples: [], // 经过见证绑定判定后的样本
    windows: new Map(), // unit -> { total:[[..]], left:[[..]], right:[[..]] }
    dualWindows: [], // 双点同时承重的确证
    weighings: [],
    contradictions: [],
  };
}

function emptyUnit(unit) {
  return {
    id: unit.id,
    kind: unit.kind,
    busyUntil: 0, // 已确证归库(stored)时刻；未归库为 Infinity
    currentTask: null,
    faultyBoots: new Set(),
  };
}

// 地面某端在时刻 t 的支撑状态：取最近一条 ground 记录。
function groundStateAt(task, end, t) {
  let state = 'released';
  for (const g of task.groundHistory) {
    if (g.at > t) break;
    if (g.end === end) state = g.kind === 'supported' ? 'supported' : 'released';
  }
  return state;
}

function witnessCovers(witness, sample) {
  return witness.unit === sample.unit && witness.task === sample.task &&
    witness.boot === sample.boot && witness.from <= sample.time[0] &&
    (witness.to == null || witness.to >= sample.time[1]);
}

function buildIndex(records) {
  const units = new Map();
  const tasks = new Map();
  const witness = [];
  const faults = [];
  const requests = [];
  const registered = new Set(); // 在 holds 中登记过、需要正式交接的任务

  const taskOf = id => {
    if (!tasks.has(id)) tasks.set(id, emptyTask(id));
    return tasks.get(id);
  };

  for (const rec of records) {
    switch (rec.stream) {
      case 'lifts':
        if (!units.has(rec.id) && (rec.kind === 'total' || rec.kind === 'split')) {
          units.set(rec.id, emptyUnit(rec));
        }
        break;
      case 'holds': {
        registered.add(rec.task);
        const t = taskOf(rec.task);
        t.frame = rec.frame ?? t.frame;
        t.required = Array.isArray(rec.required) ? rec.required : t.required;
        t.held = Array.isArray(rec.held) ? rec.held : t.held;
        break;
      }
      case 'witness':
        witness.push(rec);
        break;
      case 'wires':
        taskOf(rec.task);
        break;
      case 'faults':
        faults.push(rec);
        break;
      case 'requests':
        taskOf(rec.task);
        requests.push(rec);
        break;
      case 'commands': {
        const t = taskOf(rec.task);
        t.commands.push({ id: rec.id, unit: rec.unit, at: rec.at });
        break;
      }
      case 'ground': {
        const t = taskOf(rec.task);
        t.groundHistory.push({ id: rec.id, end: rec.end, kind: rec.kind, at: rec.at, point: rec.point ?? null });
        break;
      }
      case 'floor': {
        const t = taskOf(rec.task);
        if (rec.kind === 'landed') t.floor.landed = rec.at;
        if (rec.kind === 'unhook') t.floor.unhooked[rec.unit] = rec.at;
        if (rec.kind === 'stored') t.floor.stored[rec.unit] = rec.at;
        break;
      }
      case 'portable': {
        const t = taskOf(rec.task);
        t.portable.push(rec);
        if (rec.kind === 'weigh' || (rec.kind === 'landed' && Number.isFinite(rec.kg))) {
          t.weighings.push({ id: rec.id, at: rec.at, kg: rec.kg, end: rec.end ?? null });
        }
        break;
      }
      case 'passages': {
        const t = taskOf(rec.task);
        t.passages.push({
          id: rec.id, at: rec.at, point: rec.point ?? null,
          late: rec.late === true,
          detectedLate: false,
        });
        break;
      }
      case 'goods': {
        const t = taskOf(rec.task);
        if (rec.kind === 'accepted') {
          t.acceptances.push({ id: rec.id, at: rec.at, point: rec.point ?? null, kg: rec.kg ?? null });
        }
        break;
      }
      default:
        break;
    }
  }
  return { units, tasks, witness, faults, requests, registered };
}

// 传感样本判定：先查传感器损坏，再查现场见证绑定，最后查托架端是否仍落地。
// wiresByTask: 归一化后的 wires 记录按任务分桶，无跨调用共享状态。
function qualifySamples(tasks, units, witness, faults, wiresByTask) {
  for (const task of tasks.values()) {
    const samples = task.samples;
    for (const rec of wiresByTask.get(task.task) ?? []) {
      const unit = units.get(rec.unit);
      let status = 'admitted';
      let reason = null;

      // 故障在样本开始之前或样本受力期间发生，该 boot 的该段样本均失效。
      const fault = faults.find(f => f.unit === rec.unit && f.boot === rec.boot && f.at <= rec.time[1]);
      if (fault) {
        status = 'quarantined';
        reason = 'sensor-fault';
      } else if (!witness.some(w => witnessCovers(w, rec))) {
        // 换传感器/重启后补传的旧样本：没有绑定确证的现场吊具见证。
        status = 'quarantined';
        reason = 'unwitnessed-sample';
      } else {
        const groundedEnds = rec.kind === 'total'
          ? ENDS.filter(e => groundStateAt(task, e, rec.time[0]) === 'supported')
          : (groundStateAt(task, rec.side, rec.time[0]) === 'supported' ? [rec.side] : []);
        if (groundedEnds.length > 0) {
          // 托架一侧还落地时，该读数不能用于推断另一侧已接管。
          status = 'grounded';
          reason = 'end-on-floor:' + groundedEnds.join('+');
        }
      }

      const sample = {
        id: rec.id, unit: rec.unit, boot: rec.boot, kind: rec.kind,
        side: rec.side ?? null, start: rec.time[0], end: rec.time[1],
        kg: rec.kg, status, reason,
      };
      samples.push(sample);
      if (unit && status === 'quarantined' && reason === 'sensor-fault') {
        unit.faultyBoots.add(rec.boot);
      }
    }

    // 只有 admitted 样本进入受力窗口。
    for (const s of samples.filter(x => x.status === 'admitted')) {
      if (!task.windows.has(s.unit)) {
        task.windows.set(s.unit, { total: [], left: [], right: [] });
      }
      const bucket = task.windows.get(s.unit);
      if (s.kind === 'total') bucket.total.push([s.start, s.end]);
      else if (ENDS.includes(s.side)) bucket[s.side].push([s.start, s.end]);
    }
    for (const bucket of task.windows.values()) {
      bucket.total = mergeWindows(bucket.total);
      bucket.left = mergeWindows(bucket.left);
      bucket.right = mergeWindows(bucket.right);
    }

    // 双点接管确证：同一新吊具两端受力窗口存在严格重叠。
    for (const [unitId, bucket] of task.windows) {
      const unit = units.get(unitId);
      if (unit?.kind !== 'split') continue;
      for (const [lo, hi] of overlapWindows(bucket.left, bucket.right)) {
        const leftKg = task.samples.find(s => s.unit === unitId && s.side === 'left' &&
          s.status === 'admitted' && s.start <= lo && s.end >= lo)?.kg ?? null;
        const rightKg = task.samples.find(s => s.unit === unitId && s.side === 'right' &&
          s.status === 'admitted' && s.start <= lo && s.end >= lo)?.kg ?? null;
        task.dualWindows.push({ unit: unitId, from: lo, to: hi, leftKg, rightKg });
      }
    }
  }
}

function portableLandedAt(task) {
  const rec = task.portable.find(p => p.kind === 'landed');
  return rec ? rec.at : null;
}

function portableUnhookAt(task, unitId) {
  const rec = task.portable.find(p => p.kind === 'unhook' && p.hook === unitId);
  return rec ? rec.at : null;
}

// 吊具释放：原件落地 + 该钩拆除 + 归库，三者齐备才释放。
function computeReturns(tasks, units, registered) {
  for (const [taskId, task] of tasks) {
    if (!registered.has(taskId)) continue;
    const landedAt = task.floor.landed ?? portableLandedAt(task);
    for (const unitId of new Set(task.held)) {
      const unit = units.get(unitId);
      if (!unit) continue;
      const unhookedAt = task.floor.unhooked[unitId] ?? portableUnhookAt(task, unitId);
      const storedAt = task.floor.stored[unitId] ?? null;
      const returned = landedAt != null && unhookedAt != null && storedAt != null;
      unit.currentTask = returned ? unit.currentTask : (unit.currentTask ?? task.task);
      if (returned) {
        unit.busyUntil = Math.max(unit.busyUntil, storedAt);
        unit.currentTask = null;
        task.returns ??= [];
        task.returns.push({ unit: unitId, landedAt, unhookedAt, storedAt });
      } else {
        unit.busyUntil = Number.POSITIVE_INFINITY;
        unit.currentTask = task.task;
      }
    }
  }
}

// 受理裁决：按请求时刻重放占用，双点任务必须分到新吊具；只到过中途不释放。
function evaluateRequests(tasks, units, requests, registered) {
  const decisions = [];
  const busy = new Map(); // unit -> { task, until }
  const ordered = [...requests].sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || String(a.id).localeCompare(String(b.id)));

  for (const req of ordered) {
    const at = req.at ?? 0;
    const task = tasks.get(req.task);
    const dual = Array.isArray(req.needs) && req.needs.length === 2;
    const staged = req.stagingPoint != null;
    let approved = false;
    let reason = null;
    let unitId = null;

    if (!task || !registered.has(task.task)) {
      reason = 'unknown-task';
    } else if (!Array.isArray(req.needs) || req.needs.length === 0 ||
               req.needs.some(n => !ENDS.includes(n))) {
      reason = 'invalid-needs';
    } else {
      const eligible = [...units.values()].filter(u => {
        if (dual && u.kind !== 'split') return false; // 旧吊具合力读数无法证明双点
        const occ = busy.get(u.id);
        return !occ || occ.until <= at;
      });
      const preferred = eligible.find(u => task.held.includes(u.id));
      const pick = preferred ?? eligible[0];
      if (!pick) {
        reason = dual ? 'no-split-unit-available' : 'no-unit-available';
      } else {
        approved = true;
        unitId = pick.id;
        // 占用持续到确证归库；归库时刻未知时保持占用（在途/仅中途）。
        const storedAt = task.floor.stored[pick.id];
        busy.set(pick.id, { task: req.task, until: storedAt ?? Number.POSITIVE_INFINITY });
      }
    }

    decisions.push({
      requestId: req.id, task: req.task, at, dual, staged,
      needs: req.needs ?? [], stagingPoint: req.stagingPoint ?? null,
      site: req.site ?? null, dest: req.dest ?? null,
      approved, reason, unit: unitId,
    });
  }
  return decisions;
}

function loadEvidence(task, units) {
  const firstCommandAt = task.commands.length ? Math.min(...task.commands.map(c => c.at)) : null;
  const admitted = task.samples.filter(s => s.status === 'admitted');
  const airborneStarts = admitted.map(s => s.start);
  const firstLoadAt = airborneStarts.length ? Math.min(...airborneStarts) : null;

  const sequential = [];
  for (const [unitId, bucket] of task.windows) {
    if (units.get(unitId)?.kind !== 'split') continue;
    if (bucket.left.length && bucket.right.length &&
        overlapWindows(bucket.left, bucket.right).length === 0) {
      // 两端先后受力但无重叠：不能当成同次成套交付。
      sequential.push({ unit: unitId, left: bucket.left, right: bucket.right });
    }
  }

  return {
    commandAckAt: firstCommandAt, // 指令收讫不等于已荷重
    firstLoadAt,                  // 首个被见证且悬空的样本时刻
    dualTakeover: task.dualWindows.length
      ? { unit: task.dualWindows[0].unit, at: task.dualWindows[0].from, windows: task.dualWindows }
      : null,
    sequentialNonOverlap: sequential,
    totalAirborne: [...task.windows]
      .filter(([id]) => units.get(id)?.kind === 'total')
      .flatMap(([unit, b]) => b.total.map(([from, to]) => ({ unit, from, to }))),
  };
}

function handoffEvidence(task) {
  // 独立地面支撑或落地物证，允许接收点提前接走已独立交到的材料。
  const independentGround = task.groundHistory
    .filter(g => g.kind === 'supported' && g.point != null)
    .map(g => ({ id: g.id, at: g.at, point: g.point, end: g.end }));
  const landed = task.floor.landed ?? portableLandedAt(task);
  return { independentGround, landedAt: landed };
}

function reconcile(tasks, units, decisions, registered) {
  const report = [];
  for (const [taskId, task] of [...tasks.entries()]
    .filter(([id]) => registered.has(id))
    .sort((x, y) => x[0].localeCompare(y[0]))) {
    const c = task.contradictions;
    const evidence = loadEvidence(task, units);
    const handoff = handoffEvidence(task);
    const dual = task.required.length === 2;
    const accepted = task.acceptances.at(-1) ?? null;

    if (dual && accepted && !evidence.dualTakeover && handoff.landedAt == null &&
        handoff.independentGround.length === 0) {
      c.push({ code: 'dual-accepted-without-takeover', message: '双点材料无重叠承重且无独立交接物证即被接收' });
    }
    if (accepted) {
      const airborne = accepted.at != null && evidence.firstLoadAt != null &&
        handoff.landedAt == null &&
        !handoff.independentGround.some(g => g.at <= accepted.at);
      if (airborne) c.push({ code: 'accepted-while-airborne', message: '材料未落地或无独立支撑即被接收' });
      if (accepted.kg != null && task.weighings.length) {
        const prior = [...task.weighings].filter(w => w.at <= accepted.at).at(-1) ?? task.weighings.at(-1);
        if (Math.abs(prior.kg - accepted.kg) > WEIGHT_TOLERANCE_KG) {
          c.push({ code: 'weight-mismatch', message: `接收质量 ${accepted.kg}kg 与现场称量 ${prior.kg}kg 不一致` });
        }
      }
    }
    for (const unitId of new Set(task.held)) {
      const storedAt = task.floor.stored[unitId];
      const unhookedAt = task.floor.unhooked[unitId] ?? portableUnhookAt(task, unitId);
      if (storedAt != null && unhookedAt == null) {
        c.push({ code: 'stored-without-unhook', message: `吊具 ${unitId} 未见摘钩物证即归库` });
      }
    }

    // 迟报经过：挂在原单上；若到达时任务已终结，标记 detectedLate，且不参与占用。
    for (const p of task.passages) {
      const terminalAt = accepted?.at ?? handoff.landedAt;
      if (terminalAt != null && p.at > terminalAt) p.detectedLate = true;
    }

    let status = 'pending';
    if (accepted) status = 'accepted';
    else if (handoff.landedAt != null) status = 'delivered';
    else if (task.passages.length) status = 'in-transit';

    const returned = (task.returns ?? []).map(r => r.unit);
    const occupied = task.held.filter(u => !returned.includes(u));
    report.push({
      task: task.task, frame: task.frame, required: task.required,
      status, dual,
      evidence, handoff,
      accepted,
      passages: task.passages,
      units: { held: task.held, returned, occupied },
      decisions: decisions.filter(d => d.task === task.task),
      contradictions: c,
    });
  }

  // 同一吊具在两个任务上同时出现悬空窗口 = 双重占用矛盾（每对只记一次）。
  const air = [];
  for (const task of tasks.values()) {
    for (const [unitId, bucket] of task.windows) {
      for (const interval of [...bucket.total, ...bucket.left, ...bucket.right]) {
        air.push({ unit: unitId, task: task.task, interval });
      }
    }
  }
  const seen = new Set();
  for (let i = 0; i < air.length; i++) {
    for (let j = i + 1; j < air.length; j++) {
      const a = air[i];
      const b = air[j];
      if (a.unit !== b.unit || a.task === b.task ||
          Math.max(a.interval[0], b.interval[0]) >= Math.min(a.interval[1], b.interval[1])) {
        continue;
      }
      const pairKey = [a.unit, a.task, b.task].sort().join('|');
      if (seen.has(pairKey)) continue;
      seen.add(pairKey);
      const first = [a, b].sort((x, y) => x.interval[0] - y.interval[0])[0];
      const other = first === a ? b : a;
      tasks.get(first.task).contradictions.push({
        code: 'sling-double-booking',
        message: `吊具 ${a.unit} 在 ${first.task} 与 ${other.task} 上同时承重`,
      });
    }
  }
  return report;
}

export function buildRegistry(sources) {
  const { records, malformed } = normalize(sources);
  const wiresByTask = new Map();
  for (const rec of records) {
    if (rec.stream !== 'wires' || !Array.isArray(rec.time) || rec.time.length !== 2) continue;
    if (!wiresByTask.has(rec.task)) wiresByTask.set(rec.task, []);
    wiresByTask.get(rec.task).push(rec);
  }
  const { units, tasks, witness, faults, requests, registered } = buildIndex(records);
  qualifySamples(tasks, units, witness, faults, wiresByTask);
  computeReturns(tasks, units, registered);
  const decisions = evaluateRequests(tasks, units, requests, registered);
  const reconciliation = reconcile(tasks, units, decisions, registered);

  return {
    records,
    malformed,
    units,
    tasks,
    decisions,
    reconciliation,
    quarantined: [...tasks.values()].flatMap(t =>
      t.samples.filter(s => s.status !== 'admitted').map(s => ({ task: t.task, ...s }))),
  };
}

// 原单查询：迟报经过在此可见，但不改变任何吊具状态。
export function orderView(registry, taskId) {
  const task = registry.tasks.get(taskId);
  if (!task || !registry.reconciliation.some(r => r.task === taskId)) return null;
  const row = registry.reconciliation.find(r => r.task === taskId);
  return {
    task: taskId,
    frame: task.frame,
    required: task.required,
    status: row?.status ?? 'pending',
    commands: task.commands,
    evidence: row?.evidence ?? null,
    handoff: row?.handoff ?? null,
    samples: task.samples,
    floor: task.floor,
    portable: task.portable,
    weighings: task.weighings,
    passages: task.passages,
    acceptances: task.acceptances,
    returns: task.returns ?? [],
    decisions: registry.decisions.filter(d => d.task === taskId),
    contradictions: task.contradictions,
  };
}
