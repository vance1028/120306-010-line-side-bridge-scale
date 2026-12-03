// 设备端本地消息协议客户端，对应 tools/device.mjs：
// - GET  /feed?stream=&offset=&limit= 分页读取合成来件（重复偏移返回相同来件）
// - POST /inbox  { id, payload } 仅得 202 收讫，不代表业务动作
import { randomUUID } from 'node:crypto';

export class ProtocolError extends Error {
  constructor(status, body) {
    super(`本机协议错误 ${status}: ${body?.error ?? '未知原因'}`);
    this.status = status;
    this.body = body;
  }
}

async function getJson(origin, pathname, timeoutMs = 3000) {
  const res = await fetch(origin + pathname, {
    headers: { connection: 'close', accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json();
  if (!res.ok) throw new ProtocolError(res.status, body);
  return body;
}

// 从一台本机设备完整读取某条资料流。offset 不代表业务时刻，只能用于分页。
export async function drainFeed(origin, stream, { pageSize = 100, timeoutMs = 3000 } = {}) {
  const records = [];
  let offset = 0;
  for (;;) {
    const path = '/feed?stream=' + encodeURIComponent(stream) +
      '&offset=' + offset + '&limit=' + pageSize;
    const page = await getJson(origin, path, timeoutMs);
    if (page.stream !== stream || !Array.isArray(page.records)) {
      throw new ProtocolError(502, { error: '资料流应答结构不符' });
    }
    records.push(...page.records);
    if (page.end) return records;
    if (page.next <= offset) throw new ProtocolError(502, { error: '分页游标未推进' });
    offset = page.next;
  }
}

// 读取设备上的全部已知资料流，组装成 device.mjs 可加载的 source 形态。
export async function drainDevice(origin, streams, options = {}) {
  const source = {};
  for (const stream of streams) {
    source[stream] = await drainFeed(origin, stream, options);
  }
  return source;
}

// 投递报文。返回的只是收讫；业务确认仍需以对应的物证来件为准。
export async function postInbox(origin, id, payload, { timeoutMs = 3000 } = {}) {
  const res = await fetch(origin + '/inbox', {
    method: 'POST',
    headers: { connection: 'close', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({ id, payload }),
  });
  const body = await res.json();
  if (res.status !== 202) throw new ProtocolError(res.status, body);
  return body;
}

export function localMessageId(prefix) {
  return prefix + '-' + randomUUID().slice(0, 8);
}
