#!/usr/bin/env node
/**
 * marvis-gateway-probe.mjs —— 通过官方客户端本地 Gateway（ws-ag-ui）调用 gateway.action / agent.run
 *
 * 用途（研究/抓包辅助）：
 *   - action: 发送 gateway.action，例如自定义模型管理 model.action.list / validate / create / delete
 *   - run:    新建会话并发 agent.run；可指定 model_config = {kind:"custom", model:"custom:<config_id>"}，
 *             官方引擎会本地跑 agent loop，把 OpenAI 请求发给该 config 配置的 base_url（配合
 *             scripts/marvis-custom-llm-mock.mjs 可抓取官方主代理/子代理的 system prompt + tools）。
 *
 * 用法：
 *   node scripts/marvis-gateway-probe.mjs action '{"action":"model.action.list","data":{}}'
 *   node scripts/marvis-gateway-probe.mjs action '{"action":"model.action.validate","data":{"base_url":"http://127.0.0.1:18080/v1/chat/completions","api_key":"sk-test","model_id":"mock"}}'
 *   node scripts/marvis-gateway-probe.mjs run custom:12345 "只回复：收到" 120
 *   node scripts/marvis-gateway-probe.mjs run default "只回复：收到" 120
 *
 * 说明：新版客户端（1.60.3901.x）日志不再打印 GetGatewayToken，这里复用 marvis-client-run.mjs
 * 的「扫描监听 10123 的进程内存找 token」回退方案；只在本机运行，token 不落盘。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

var memGatewayInfo = null;
var memScanFailed = false;
function scanGatewayTokensFromMemory(port = 10123) {
  if (memGatewayInfo) return memGatewayInfo;
  if (memScanFailed) return null;
  try {
    let pid = 0;
    const ns = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    for (const line of String(ns.stdout || '').split(/\r?\n/)) {
      if (!new RegExp(`:${port}\\s`).test(line) || !/LISTENING/i.test(line)) continue;
      const m = line.trim().split(/\s+/).pop();
      if (/^\d+$/.test(m)) { pid = Number(m); break; }
    }
    if (!pid) { memScanFailed = true; return null; }
    const desktopSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'marvis', 'desktop.mjs'), 'utf8');
    const csStart = desktopSrc.indexOf('const CS = `') + 'const CS = `'.length;
    const csEnd = desktopSrc.indexOf('\n`', csStart);
    const cs = desktopSrc.slice(csStart, csEnd);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-gw-scan-'));
    fs.writeFileSync(path.join(dir, 'Scan.cs'), cs, 'utf8');
    const ps = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -Path (Join-Path $PSScriptRoot 'Scan.cs')",
      `$text = [MarvisMemScan]::Scan(${pid}, '127.0.0.1:${port}/?token=')`,
      "$b = [System.Text.Encoding]::UTF8.GetBytes($text)",
      "[Console]::Out.Write([Convert]::ToBase64String($b))",
      '',
    ].join('\r\n');
    fs.writeFileSync(path.join(dir, 'run.ps1'), ps, 'utf8');
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'run.ps1')], { encoding: 'utf8', windowsHide: true, timeout: 180000, maxBuffer: 256 * 1024 * 1024 });
    const text = Buffer.from(String(r.stdout || '').trim(), 'base64').toString('utf8');
    const tokens = [];
    const rx = new RegExp(`127\\.0\\.0\\.1:${port}/\\?token=([0-9a-f]{16,64})`, 'g');
    let m;
    while ((m = rx.exec(text))) { if (!tokens.includes(m[1])) tokens.push(m[1]); }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    if (!tokens.length) { memScanFailed = true; return null; }
    memGatewayInfo = { tokens, port };
    console.error(`[gw] 已从监听 ${port} 的进程 ${pid} 内存读到 ${tokens.length} 个候选 token`);
    return memGatewayInfo;
  } catch (e) {
    console.error('[gw] token 扫描失败:', e?.message || e);
    memScanFailed = true;
    return null;
  }
}

function connectOnce(port, token, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let opened = false, done = false;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`);
    const timer = setTimeout(() => finish(new Error('Gateway 连接超时')), timeoutMs);
    const finish = (err, conn) => {
      if (done) return; done = true; clearTimeout(timer);
      if (err) { try { socket.close(); } catch {} reject(err); } else resolve(conn);
    };
    socket.addEventListener('open', () => { opened = true; });
    socket.addEventListener('message', (ev) => {
      let msg; try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.event !== 'gateway.connected') return;
      const pending = new Map(); let seq = 0; const listeners = new Set();
      socket.addEventListener('message', (ev2) => {
        let m; try { m = JSON.parse(String(ev2.data)); } catch { return; }
        if (m.requestId && pending.has(m.requestId) && (m.type === 'ack' || m.type === 'error')) {
          const { resolve: res, reject: rej } = pending.get(m.requestId);
          pending.delete(m.requestId);
          if (m.type === 'error') rej(new Error(String(m.message || m.error || 'Gateway 错误')));
          else res(m.data);
          return;
        }
        for (const fn of listeners) fn(m);
      });
      const request = (event, payload, timeoutMs2 = 20000) => new Promise((res, rej) => {
        const requestId = `probe-${Date.now()}-${++seq}`;
        const t = setTimeout(() => { pending.delete(requestId); rej(new Error(`等待 ${event} ACK 超时`)); }, timeoutMs2);
        pending.set(requestId, { resolve: (v) => { clearTimeout(t); res(v); }, reject: (e) => { clearTimeout(t); rej(e); } });
        socket.send(JSON.stringify({ event, requestId, payload }));
      });
      finish(null, {
        socket, request, listeners,
        gatewayAction: (action, data = {}, timeoutMs2 = 60000) => request('gateway.action', { action, data }, timeoutMs2),
        close: () => { try { socket.close(); } catch {} },
      });
    });
    socket.addEventListener('error', () => { if (!opened) finish(new Error('Gateway 握手失败（token 可能已轮换）')); });
    socket.addEventListener('close', () => { if (!done) finish(new Error('Gateway 提前关闭连接')); });
  });
}

async function connectGateway() {
  const mem = scanGatewayTokensFromMemory(10123);
  let lastErr;
  for (const token of (mem?.tokens || [])) {
    try { return await connectOnce(mem.port, token, 5000); } catch (e) { lastErr = e; }
  }
  throw new Error('无法连接 Marvis Gateway: ' + (lastErr?.message || '未读到 token'));
}

async function runAction(json) {
  const arg = JSON.parse(json);
  if (!arg || typeof arg.action !== 'string') throw new Error('action 参数应为 {"action":"...","data":{...}}');
  const gw = await connectGateway();
  try {
    const r = await gw.gatewayAction(arg.action, arg.data ?? {});
    console.log(JSON.stringify(r, null, 2));
  } finally { gw.close(); }
}

async function runAgentAction(json) {
  const arg = JSON.parse(json);
  if (!arg || typeof arg.action !== 'string') throw new Error('agentaction 参数应为 {"action":"...",...}');
  const gw = await connectGateway();
  try {
    const r = await gw.request('agent.action', arg, 180000);
    console.log(JSON.stringify(r, null, 2));
  } finally { gw.close(); }
}

async function runAgentRun(modelArg, prompt, waitSec) {
  const gw = await connectGateway();
  const events = [];
  let finished = false, fullText = '';
  gw.listeners.add((m) => {
    const d = (m.event === 'ag_ui_event' && m.data) ? m.data : null;
    if (d && typeof d.type === 'string') {
      events.push({ t: Date.now(), type: d.type, name: d.name, value: d.value, delta: d.delta, content: d.content });
      if (d.type === 'RUN_STARTED') console.log('[ev] RUN_STARTED', d.response_id || '');
      else if (d.type === 'TEXT_MESSAGE_CONTENT') fullText += (d.delta ?? d.content ?? '');
      else if (d.type === 'TEXT_MESSAGE_END') { if (d.content) fullText = d.content; }
      else if (d.type.startsWith('TOOL_CALL') || d.type === 'RUN_ERROR' || d.type === 'RUN_FINISHED' || d.type === 'CUSTOM') {
        console.log('[ev]', d.type, JSON.stringify(d).slice(0, 400));
      }
      if (d.type === 'RUN_FINISHED' || d.type === 'RUN_ERROR') finished = true;
    } else if (m.event === 'agent.error' || m.type === 'error') {
      console.log('[gw-err]', JSON.stringify(m).slice(0, 300));
    }
  });
  try {
    const ack = await gw.request('agent.action', { action: 'conversations.create', title: 'gwprobe-' + Date.now(), metadata: {} });
    const cid = ack?.data?.conversation_id || ack?.conversation_id || ack?.id;
    console.log('[gw] conversation:', cid, 'model_config:', modelArg === 'default' ? '(default)' : modelArg);
    const payload = {
      conversation_id: cid,
      message: prompt,
      response_id: 'resp_' + crypto.randomBytes(16).toString('hex'),
      attachments: [],
      mcp_manage_tools_enabled: true,
    };
    if (modelArg && modelArg !== 'default') {
      if (modelArg.startsWith('{')) payload.model_config = JSON.parse(modelArg);
      else payload.model_config = { kind: 'custom', model: modelArg };
    }
    if (process.env.GW_EXTRA_PAYLOAD) Object.assign(payload, JSON.parse(process.env.GW_EXTRA_PAYLOAD));
    const runAck = await gw.request('agent.run', payload, 15000);
    console.log('[gw] run ack:', JSON.stringify(runAck).slice(0, 300));
    const deadline = Date.now() + waitSec * 1000;
    while (!finished && Date.now() < deadline) await sleep(500);
    console.log('[gw] finished=', finished, 'events=', events.length, 'text=', fullText.slice(0, 500));
    const out = path.join(os.tmpdir(), `marvis-gwprobe-events-${Date.now()}.json`);
    fs.writeFileSync(out, JSON.stringify({ cid, events }, null, 2));
    console.log('[gw] events saved:', out);
  } finally { gw.close(); }
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'action') {
  await runAction(rest[0]);
} else if (cmd === 'agentaction') {
  await runAgentAction(rest[0]);
} else if (cmd === 'run') {
  const modelArg = rest[0] || 'default';
  const prompt = rest[1];
  const waitSec = Number(rest[2] || 120);
  if (!prompt) { console.error('用法: marvis-gateway-probe.mjs run <custom:ID|default> "<prompt>" [waitSec]'); process.exit(2); }
  await runAgentRun(modelArg, prompt, waitSec);
} else {
  console.error('用法:');
  console.error('  node scripts/marvis-gateway-probe.mjs action \'{"action":"model.action.list","data":{}}\'');
  console.error('  node scripts/marvis-gateway-probe.mjs agentaction \'{"action":"mcp.list"}\'');
  console.error('  node scripts/marvis-gateway-probe.mjs run <custom:ID|default> "<prompt>" [waitSec]');
  process.exit(2);
}
