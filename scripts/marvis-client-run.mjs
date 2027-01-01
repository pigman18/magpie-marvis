#!/usr/bin/env node
/**
 * marvis-client-run.mjs —— 直接驱动本机官方 Marvis 客户端（本地 Gateway WebSocket）
 *
 * 官方客户端没有 ACP 入口，但 MarvisHost 在 127.0.0.1:10123 提供 ws-ag-ui WebSocket：
 *   - token 从 %TEMP%/Tencent/Marvis/logs/Marvis.log 的 GetGatewayToken 记录动态读取
 *   - agent.action: conversations.create / conversations.list / conversations.get
 *   - agent.run: 发送消息并接收 ag_ui_event（RUN_STARTED/TEXT_MESSAGE_CONTENT/CUSTOM/RUN_FINISHED）
 *
 * 用法：
 *   node scripts/marvis-client-run.mjs "你好"
 *   node scripts/marvis-client-run.mjs --capture --title "自动化测试" "请只回复 pong"
 *   node scripts/marvis-client-run.mjs --conversation conv_xxx "继续"
 *   node scripts/marvis-client-run.mjs --capture --collect-until 08:00 --interval 300
 *
 * --capture 会：
 *   1) 启动 mitmdump（scripts/marvis-capture-addon.py）写 requests.jsonl（仅业务域名）
 *   2) 通过 start-marvis-proxy.ps1 重启官方客户端并注入代理环境变量
 *   3) 通过 Gateway WS 建会话、发消息、等 RUN_FINISHED
 *   4) 停止代理并把客户端恢复为正常（无代理）启动
 *
 * --collect-until <HH:MM> 与 --capture 连用：按 --interval 秒循环聊天提问直到截止时间，
 * 结束后从抓包中汇总实际出现的模型槽位到 model-slots.json。
 *
 * 敏感提示：requests.jsonl 含官方 accessToken / cookie / qwen 等原始请求头，只在本地使用，不要提交或外发。
 * 控制台只打印脱敏摘要，不打印 token。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CAPTURE_ROOT = path.resolve(REPO_ROOT, '..', '_marvis_capture');
const LOG_DIR =
  process.env.MARVIS_LOG_DIR ||
  path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Temp', 'Tencent', 'Marvis', 'logs');
const MARVIS_LOG = path.join(LOG_DIR, 'Marvis.log');
const MITMDUMP = process.env.MITMDUMP || 'C:/Python314/Scripts/mitmdump.exe';
const MITM_CONF = path.join(os.homedir(), '.mitmproxy');
const ADDON = path.join(__dirname, 'marvis-capture-addon.py');
const PS_LAUNCHER = path.join(__dirname, 'start-marvis-proxy.ps1');

const args = parseArgs(process.argv.slice(2));
const collectUntil = typeof args['collect-until'] === 'string' ? args['collect-until'] : null;
if (args.help || (!args.prompt && !args['prompt-file'] && !collectUntil && !args.summarize)) {
  printHelp();
  process.exit(args.help ? 0 : 2);
}
if (collectUntil && !args.capture) {
  console.error('--collect-until 需要同时使用 --capture（否则没有请求日志可汇总）');
  process.exit(2);
}

const prompt = args['prompt-file'] ? fs.readFileSync(args['prompt-file'], 'utf8') : args.prompt;
const capture = Boolean(args.capture);
const proxyPort = Number(args['proxy-port'] || 8888);
const timeoutMs = Number(args.timeout || 300) * 1000;
const stamp = localStamp();
const outDir = path.resolve(args.out || path.join(CAPTURE_ROOT, `${capture ? 'run' : 'attach'}-${stamp}`));
fs.mkdirSync(outDir, { recursive: true });
const eventsFile = path.join(outDir, 'events.jsonl');
const reqFile = path.join(outDir, 'requests.jsonl');
const resultFile = path.join(outDir, 'result.json');
const replyFile = path.join(outDir, 'reply.md');
const sampleDir = path.resolve(args['sample-dir'] || path.join(CAPTURE_ROOT, 'sample-files'));

let captureProc = null;
let ws = null;
let gateway;
let finishedCleanup = false;

async function main() {
  if (args.summarize) {
    await summarizeOnly(args.summarize);
    return;
  }
  console.log(`[run] 输出目录: ${outDir}`);
  if (capture) {
    await ensurePortFree(proxyPort);
    captureProc = startMitmproxy(proxyPort, reqFile, path.join(outDir, 'mitmproxy.log'));
    console.log(`[capture] mitmdump 已启动 127.0.0.1:${proxyPort}（仅记录业务域名请求）`);
    runPowerShell([PS_LAUNCHER, '-ProxyPort', String(proxyPort)]);
    console.log('[capture] 官方客户端已带代理参数重启，等待 Gateway 就绪…');
  } else {
    console.log('[attach] 连接当前运行中的官方客户端 Gateway…');
  }

  gateway = await connectGateway({ waitMs: 90000 });
  console.log('[ws] 已连接 Gateway');
  if (capture && gateway.status() !== 'Ready') {
    // 新版客户端（1.60.3901.x）重启 MarvisEngine 后 Agent 需要一段时间才连上；
    // 轮询 gateway.status()（connected 初始状态 + agent_connect_status_change 事件都会更新它），
    // 不依赖单独的新 Ready 事件。
    console.log(`[ws] 等待官方 Agent 就绪（当前 ${gateway.status()}）…`);
    const readyDeadline = Date.now() + 150000;
    while (gateway.status() !== 'Ready' && Date.now() < readyDeadline) await sleep(500);
    if (gateway.status() !== 'Ready') throw new Error(`等待 Agent Ready 超时（当前状态 ${gateway.status()}）`);
  }
  console.log(`[ws] Agent 就绪（${gateway.status()}）`);

  if (collectUntil) {
    await runCollector(collectUntil);
    finishedCleanup = true;
    try {
      await cleanup();
    } catch (e) {
      console.error('[cleanup] 警告:', e?.message || e);
    }
    process.exit(0);
  }

  let conversationId = args.conversation;
  if (!conversationId) {
    const title = args.title || `半自动化-${stamp}`;
    const ack = await gateway.action({ action: 'conversations.create', title, metadata: {} });
    const data = unwrapActionData(ack, 'conversations.create');
    conversationId = data?.conversation_id || data?.id || data?.conversationId;
    if (!conversationId) throw new Error('conversations.create 未返回 conversation_id: ' + JSON.stringify(ack).slice(0, 300));
    console.log(`[ws] 会话已创建: ${conversationId}`);
  } else {
    console.log(`[ws] 使用已有会话: ${conversationId}`);
  }

  const runStart = Date.now();
  const attachments = buildAttachments(args.file || []);
  if (attachments.length) console.log(`[ws] 附带 ${attachments.length} 个附件: ${attachments.map((a) => a.name).join(', ')}`);
  let runResult;
  for (let attempt = 0; ; attempt++) {
    try {
      runResult = await gateway.run({ conversationId, prompt, modelConfig: parseModelConfig(args), attachments });
      break;
    } catch (e) {
      const msg = String(e?.message || e);
      const notReady = /尚未连接|未连接|not ready|connecting/i.test(msg);
      if (!notReady || attempt >= 2) throw e;
      console.log(`[ws] Agent 尚未就绪（${msg.slice(0, 80)}），等待 Ready 后重试…`);
      await gateway.waitNextReady(30000);
      await sleep(500);
    }
  }
  const durationMs = Date.now() - runStart;

  const assistantText = runResult.text || '';
  const result = {
    ok: true,
    mode: capture ? 'capture' : 'attach',
    conversationId,
    responseId: runResult.responseId || null,
    prompt,
    attachments: attachments.map((a) => ({ type: a.type, name: a.name, path: a.path, size: a.size })),
    assistantText,
    durationMs,
    eventCount: runResult.eventCount,
    outDir,
    eventsFile,
    requestsFile: capture ? reqFile : null,
  };

  if (capture) {
    // 等待 mitmdump 把最后一个响应写完
    await sleep(500);
    result.capture = await summarizeCapture(reqFile);
    writeCaptureSummary(outDir, result.capture);
  }

  fs.writeFileSync(replyFile, assistantText || '', 'utf8');
  fs.writeFileSync(resultFile, JSON.stringify(result, null, 2), 'utf8');
  printRunSummary(result);

  finishedCleanup = true;
  try {
    await cleanup();
  } catch (e) {
    console.error('[cleanup] 警告:', e?.message || e);
  }
  process.exit(0);
}

async function cleanup() {
  try { if (gateway) gateway.close(); } catch {}
  try { if (ws && ws.readyState === 1) ws.close(); } catch {}
  if (captureProc) {
    try { captureProc.kill(); } catch {}
    await sleep(300);
    if (captureProc.exitCode === null && captureProc.pid) {
      spawnSync('taskkill', ['/PID', String(captureProc.pid), '/T', '/F'], { stdio: 'ignore' });
    }
    captureProc = null;
  }
  if (capture) {
    console.log('[capture] 恢复官方客户端为正常启动（无代理）…');
    runPowerShell([PS_LAUNCHER, '-Normal']);
  }
}

process.on('SIGINT', async () => {
  console.error('\n[run] 中断，清理代理/客户端…');
  await cleanup();
  process.exit(130);
});

main().catch(async (err) => {
  console.error('[run] 失败:', err?.message || err);
  finishedCleanup = true;
  try { await cleanup(); } catch (e) { console.error('[cleanup] 警告:', e?.message || e); }
  process.exit(1);
});

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith('--')) { a._.push(k); continue; }
    const name = k.slice(2);
    if (name === 'help' || name === 'capture') { a[name] = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) { a[name] = true; continue; }
    if (name === 'file') {
      if (!Array.isArray(a.file)) a.file = [];
      a.file.push(next);
      i++;
      continue;
    }
    a[name] = next; i++;
  }
  if (!a.prompt && a._.length) a.prompt = a._.join(' ');
  return a;
}

function printHelp() {
  console.log(`用法: node scripts/marvis-client-run.mjs [选项] "消息内容"

选项:
  --capture                 启动 mitmdump 抓包并重启官方客户端走代理，结束后恢复
  --title <标题>            新建会话标题（默认 半自动化-<时间>）
  --conversation <id>       在已有会话里继续发送，不新建会话
  --out <目录>              输出目录（默认 ../_marvis_capture/<run|attach>-<时间>）
  --timeout <秒>            等待 RUN_FINISHED 的超时，默认 300
  --collect-until <HH:MM>   与 --capture 连用：定时聊天提问直到该时刻，汇总实际模型槽位
  --interval-min <秒>       随机采集间隔下限，默认 120
  --interval-max <秒>       随机采集间隔上限，默认 420
  --sample-dir <目录>       采集/附件样例文件目录，默认 ../_marvis_capture/sample-files
  --file <路径>             添加附件（可重复传多个）
  --summarize <jsonl>       不采集，只重新汇总已有 requests.jsonl（含实际模型响应头）
  --proxy-port <端口>       代理端口，默认 8888
  --config-id <id>          传 model_config.config_id（默认使用客户端默认模型）
  --prompt-file <文件>      从文件读取消息内容
  --help                    显示本帮助`);
}

function parseModelConfig(a) {
  if (!a['config-id']) return undefined;
  return { config_id: a['config-id'] };
}

// ---------------------------------------------------------------- helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function localStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function runPowerShell(psArgs) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ...psArgs], {
    stdio: 'inherit',
  });
  if (r.status !== 0) throw new Error(`PowerShell 脚本失败: ${path.basename(psArgs[0])} exit=${r.status}`);
}

function ensurePortFree(port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let done = false;
    sock.setTimeout(700);
    sock.once('connect', () => {
      done = true; sock.destroy();
      reject(new Error(`代理端口 ${port} 已被占用，请先关闭占用进程或换 --proxy-port`));
    });
    const ok = () => { if (!done) { done = true; sock.destroy(); resolve(); } };
    sock.once('timeout', ok);
    sock.once('error', ok);
  });
}

function waitPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const sock = net.connect({ host: '127.0.0.1', port });
      sock.setTimeout(500);
      sock.once('connect', () => { sock.destroy(); resolve(); });
      sock.once('timeout', () => { sock.destroy(); retry(); });
      sock.once('error', () => { sock.destroy(); retry(); });
    };
    const retry = () => {
      if (Date.now() >= deadline) reject(new Error(`端口 ${port} 在 ${timeoutMs}ms 内未监听`));
      else setTimeout(tryOnce, 300);
    };
    tryOnce();
  });
}

function startMitmproxy(port, outFile, logFile) {
  if (!fs.existsSync(MITMDUMP)) throw new Error(`找不到 mitmdump: ${MITMDUMP}`);
  fs.appendFileSync(logFile, '');
  const logFd = fs.openSync(logFile, 'a');
  const proc = spawn(
    MITMDUMP,
    ['--listen-port', String(port), '--set', `confdir=${MITM_CONF}`, '-s', ADDON],
    { env: { ...process.env, CAPTURE_OUT: outFile }, stdio: ['ignore', logFd, logFd], windowsHide: true },
  );
  proc.once('exit', (code) => {
    if (!finishedCleanup && code !== 0 && code !== null) {
      console.error(`[capture] mitmdump 意外退出 code=${code}，见 ${logFile}`);
    }
  });
  return proc;
}

function readGatewayToken() {
  if (!fs.existsSync(MARVIS_LOG)) return null;
  let text;
  try {
    const stat = fs.statSync(MARVIS_LOG);
    const fd = fs.openSync(MARVIS_LOG, 'r');
    const start = Math.max(0, stat.size - 512 * 1024);
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    text = buf.toString('utf8');
  } catch { return null; }
  let token = null, port = 10123;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('GetGatewayToken') || !line.includes('end code')) continue;
    const m = line.match(/\\"token\\":\\"([0-9a-f-]{36})\\",\\"port\\":(\d+)/);
    if (m) { token = m[1]; port = Number(m[2]) || 10123; }
  }
  return token ? { token, port } : null;
}

// 新版客户端（1.60.3901.x）日志不再打印 GetGatewayToken 的 token JSON；
// 回退：扫描监听 10123 的进程内存，找 ws://127.0.0.1:10123/?token=<hex>&handler=... 里现签的 token。
// 用 var：main() 在模块顶部就调用了，早于这个声明执行（let 会落进 TDZ）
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
      "",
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
    console.log(`[ws] 日志里没有 Gateway token，已从进程 ${pid} 内存读到 ${tokens.length} 个候选 token`);
    return memGatewayInfo;
  } catch {
    memScanFailed = true;
    return null;
  }
}

function connectOnce(port, token, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    let opened = false, done = false;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`);
    const timer = setTimeout(() => finish(new Error('Gateway 连接超时')), timeoutMs);
    const finish = (err, conn) => {
      if (done) return; done = true;
      clearTimeout(timer);
      if (err) { try { socket.close(); } catch {} reject(err); }
      else resolve(conn);
    };
    socket.addEventListener('open', () => { opened = true; });
    socket.addEventListener('message', (ev) => {
      let msg; try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.event === 'gateway.connected') {
        const conn = makeGateway(socket, msg);
        finish(null, conn);
      }
    });
    socket.addEventListener('error', () => {
      if (!opened) finish(new Error('Gateway 握手失败（token 可能已轮换）'));
    });
    socket.addEventListener('close', () => {
      if (!done) finish(new Error('Gateway 提前关闭连接'));
    });
  });
}

async function connectGateway({ waitMs }) {
  const deadline = Date.now() + waitMs;
  let lastErr;
  while (Date.now() < deadline) {
    const info = readGatewayToken();
    if (info) {
      try {
        return await connectOnce(info.port, info.token, 3500);
      } catch (e) {
        lastErr = e;
      }
    }
    const mem = scanGatewayTokensFromMemory(10123);
    if (mem) {
      for (const token of mem.tokens) {
        try {
          return await connectOnce(mem.port, token, 3500);
        } catch (e) {
          lastErr = e;
        }
      }
    }
    await sleep(700);
  }
  throw new Error(`无法连接 Marvis Gateway: ${lastErr?.message || '未读到 token'}`);
}

// ---------------------------------------------------------------- gateway

function makeGateway(socket, connectedMsg) {
  const pending = new Map();
  const listeners = new Set();
  const statusWaiters = new Set();
  let seq = 0;
  let connected = connectedMsg;
  let agentStatus = connectedMsg?.data?.agentConnectionStatus || 'unknown';

  const writeEvent = (obj) => {
    try { fs.appendFileSync(eventsFile, JSON.stringify(obj) + '\n'); } catch {}
  };

  function notifyStatus(next) {
    if (!next || next === agentStatus) return;
    agentStatus = next;
    for (const fn of [...statusWaiters]) fn(next);
  }

  socket.addEventListener('message', (ev) => {
    let msg; try { msg = JSON.parse(String(ev.data)); } catch { return; }
    if (msg.event === 'gateway.connected') {
      connected = msg;
      agentStatus = msg.data?.agentConnectionStatus || agentStatus;
      return;
    }
    writeEvent({ ts: new Date().toISOString(), msg });
    if (msg.type === 'error' && msg.requestId && pending.has(msg.requestId)) {
      const { reject } = pending.get(msg.requestId);
      pending.delete(msg.requestId);
      reject(new Error(String(msg.message || msg.error || 'Gateway 错误')));
      return;
    }
    if (msg.type === 'ack' && msg.requestId && pending.has(msg.requestId)) {
      const { resolve, reject } = pending.get(msg.requestId);
      pending.delete(msg.requestId);
      const data = msg.data;
      if (data && typeof data === 'object' && data.ok === false) {
        reject(new Error(String(data.error?.message || data.error || 'Gateway 请求失败')));
      } else {
        resolve(data);
      }
      return;
    }
    if (msg.event === 'gateway.agent_connect_status_change') {
      notifyStatus(msg.data?.agentConnectionStatus);
    }
    for (const fn of listeners) fn(msg);
  });

  function waitNextReady(timeoutMs) {
    // 只认连接之后新到达的 Ready 状态事件：gateway.connected 里的 Ready 可能是旧缓存，
    // 重启客户端后 Agent 进程还需要几秒才连上。若错过事件则最多等到超时，由调用方决定。
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return; settled = true; statusWaiters.delete(cb);
        reject(new Error(`等待 Agent Ready 事件超时（当前状态 ${agentStatus}）`));
      }, timeoutMs);
      const cb = (s) => {
        if (settled || s !== 'Ready') return;
        settled = true; clearTimeout(timer); statusWaiters.delete(cb); resolve();
      };
      statusWaiters.add(cb);
    });
  }

  function request(event, payload, timeoutMs = 20000) {
    if (socket.readyState !== 1) return Promise.reject(new Error('WebSocket 未连接'));
    const requestId = `cli-${Date.now()}-${++seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(`等待 ${event} ACK 超时`));
      }, timeoutMs);
      pending.set(requestId, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      socket.send(JSON.stringify({ event, requestId, payload }));
    });
  }

  async function action(payload) {
    return request('agent.action', payload);
  }

  async function run({ conversationId, prompt, modelConfig, attachments }) {
    const responseId = `resp_${randHex(16)}`;
    const payload = {
      conversation_id: conversationId,
      message: prompt,
      response_id: responseId,
      attachments: attachments || [],
      mcp_manage_tools_enabled: true,
    };
    if (modelConfig) payload.model_config = modelConfig;

    let resolveRun, rejectRun;
    const donePromise = new Promise((res, rej) => { resolveRun = res; rejectRun = rej; });
    let eventCount = 0;
    let streamText = '';
    let completeText = '';
    let started = false;
    let finished = false;

    const onMessage = (msg) => {
      const ag = extractAgUi(msg);
      if (ag) {
        const cid = ag.conversation_id || ag.threadId;
        // 新版（1.60.3901.x）网关会用自己的 response_id 替换客户端请求里的 response_id，
        // 不能拿本地生成的 responseId 比对；只按 conversation_id 过滤（订阅本身也按会话隔离）。
        if (cid && cid !== conversationId) return;
        eventCount++;
        const type = ag.type;
        if (type === 'RUN_STARTED') {
          if (!started) { started = true; console.log('[ws] RUN_STARTED'); }
          return;
        }
        if (type === 'TEXT_MESSAGE_CONTENT') {
          const delta = ag.delta ?? ag.value?.delta ?? ag.content ?? '';
          if (typeof delta === 'string') streamText += delta;
          return;
        }
        if (type === 'TEXT_MESSAGE_END') {
          if (typeof ag.content === 'string' && ag.content.trim()) completeText = ag.content;
          return;
        }
        if (type === 'CUSTOM' && ag.name === 'message_complete') {
          const content = ag.value?.content;
          if (typeof content === 'string' && content.trim()) completeText = content;
          return;
        }
        if (type === 'RUN_ERROR') {
          if (!finished) { finished = true; rejectRun(new Error(`RUN_ERROR: ${JSON.stringify(ag.value ?? ag.error ?? ag).slice(0, 300)}`)); }
          return;
        }
        if (type === 'RUN_FINISHED') {
          if (!finished) {
            finished = true;
            const text = completeText || streamText || ag.result_content || ag.value?.content || '';
            resolveRun({ text, responseId, eventCount });
          }
          return;
        }
        return;
      }
      // 某些错误会以 agent.error / 普通事件返回
      if (!finished && (msg.event === 'agent.error' || msg.event === 'error')) {
        const d = msg.data ?? msg.payload ?? msg;
        if (!d || !d.conversation_id || d.conversation_id === conversationId) {
          finished = true;
          rejectRun(new Error(`Gateway 错误事件: ${JSON.stringify(d).slice(0, 300)}`));
        }
      }
    };

    listeners.add(onMessage);
    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        action({ action: 'agent.cancel', conversation_id: conversationId }).catch(() => {});
        rejectRun(new Error(`等待 RUN_FINISHED 超时（${timeoutMs / 1000}s）`));
      }
    }, timeoutMs);

    try {
      const ack = await request('agent.run', payload, 15000);
      if (ack && typeof ack === 'object' && ack.ok === false) {
        throw new Error(`agent.run 失败: ${JSON.stringify(ack).slice(0, 300)}`);
      }
      console.log(`[ws] agent.run 已受理 response=${responseId}`);
      return await donePromise;
    } finally {
      clearTimeout(timer);
      listeners.delete(onMessage);
    }
  }

  function close() { try { socket.close(); } catch {} }

  return {
    action, run, close,
    waitNextReady,
    status: () => agentStatus,
    isClosed: () => socket.readyState !== 1,
    connected: () => connected,
  };
}

function extractAgUi(msg) {
  // 新版（1.60.3901.x）：{event:'ag_ui_event', type:'event', data:{type:'RUN_FINISHED', conversation_id, response_id, ...}}
  if (
    msg &&
    msg.event === 'ag_ui_event' &&
    msg.data &&
    typeof msg.data === 'object' &&
    typeof msg.data.type === 'string' &&
    msg.data.type !== 'event'
  ) {
    const d = msg.data;
    if ('conversation_id' in d || 'response_id' in d || 'threadId' in d) {
      return { ...d, conversation_id: d.conversation_id ?? msg.conversation_id, response_id: d.response_id ?? msg.response_id };
    }
  }
  // 旧网关帧外形：{event:'ag_ui_event', type:'event', data:{event:'ag_ui_event', type:'RUN_FINISHED', ...}}
  // 以及 {event:'conversation.run_completed', type:'event', data:{event:'ag_ui_event', type:'RUN_FINISHED', result_content:...}}
  const seen = new Set();
  function walk(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 6 || seen.has(obj)) return null;
    seen.add(obj);
    if (
      obj.event === 'ag_ui_event' &&
      typeof obj.type === 'string' &&
      obj.type !== 'event' &&
      ('conversation_id' in obj || 'response_id' in obj || 'threadId' in obj)
    ) return obj;
    for (const v of Object.values(obj)) {
      if (v && typeof v === 'object') {
        const r = walk(v, depth + 1);
        if (r) return r;
      }
    }
    return null;
  }
  return walk(msg);
}

const AGUI_TYPES = new Set([
  'RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR',
  'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'TEXT_MESSAGE_CHUNK',
  'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT',
  'STATE_SNAPSHOT', 'STATE_DELTA', 'MESSAGES_SNAPSHOT', 'CUSTOM', 'RAW', 'STEP_STARTED', 'STEP_FINISHED',
]);

function unwrapActionData(ack, actionName) {
  if (!ack) return null;
  if (ack.data !== undefined && (ack.action === actionName || ack.ok === undefined)) return ack.data;
  return ack;
}

function randHex(n) {
  return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 官方前端 convertAttachment 的输出形状：
//   file: {type:"file", path, name, contentType, size}
//   directory: {type:"directory", path, name, contentType, size}
function buildAttachments(paths) {
  return (paths || []).map((p) => {
    const abs = path.resolve(p);
    const stat = fs.statSync(abs);
    return {
      type: stat.isDirectory() ? 'directory' : 'file',
      path: abs,
      name: path.basename(abs),
      contentType: 'file',
      size: stat.isDirectory() ? 0 : stat.size,
    };
  });
}

// ---------------------------------------------------------------- capture summary

function header(headers, name) {
  if (!headers) return '';
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) if (k.toLowerCase() === lower) return String(headers[k] ?? '');
  return '';
}

async function summarizeCapture(file) {
  const summary = { file, totalRecords: 0, pairs: 0, chatCalls: [], endpoints: {} };
  if (!fs.existsSync(file)) return summary;
  const recs = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { recs.push(JSON.parse(line)); } catch {}
  }
  summary.totalRecords = recs.length;
  const queues = new Map();
  const pairs = [];
  for (const rec of recs) {
    const pathname = String(rec.path || '').split('?')[0];
    const key = `${rec.host}|${pathname}`;
    if (rec.ev === 'request') {
      if (!queues.has(key)) queues.set(key, []);
      queues.get(key).push(rec);
    } else if (rec.ev === 'response' || rec.ev === 'error') {
      const q = queues.get(key) || [];
      const respId = header(rec.resp_headers, 'Marvis-Response-ID') || header(rec.resp_headers, 'x-request-id');
      let idx = 0;
      if (respId) {
        const found = q.findIndex((r) => header(r.req_headers, 'Marvis-Response-ID') === respId);
        if (found >= 0) idx = found;
      }
      const req = q.splice(idx, 1)[0] || null;
      pairs.push({ req, res: rec });
    }
  }
  summary.pairs = pairs.length;
  for (const { req, res } of pairs) {
    const method = (req || res).method || res.method;
    const pathname = String((req || res).path || '').split('?')[0];
    const key = `${method} ${(req || res).host}${pathname}`;
    const e = summary.endpoints[key] || (summary.endpoints[key] = { count: 0, statuses: {} });
    e.count++;
    const status = String(res.status ?? res.error ?? 'err');
    e.statuses[status] = (e.statuses[status] || 0) + 1;
    if (!pathname.endsWith('/chat/completions')) continue;

    const reqBody = req?.req_body || '';
    const respBody = res.resp_body || '';
    let j = null;
    try { j = JSON.parse(reqBody); } catch {}
    const lastUser = Array.isArray(j?.messages)
      ? [...j.messages].reverse().find((m) => m?.role === 'user')
      : null;
    const userText = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content ?? '');
    const respText = extractSseText(respBody);
    const actualModel = header(res.resp_headers, 'Marvis-Actual-Model') || firstSseModel(respBody);
    const routedModel = header(res.resp_headers, 'Marvis-Routed-Model') || null;
    const modelLevel = header(res.resp_headers, 'Marvis-Model-Level') || null;
    summary.chatCalls.push({
      ts: req?.ts || res.ts,
      status: res.status ?? null,
      error: res.error || null,
      model: j?.model ?? null,
      // 官方把真实落点放在响应头 / SSE chunk 的 model 字段里；请求体里的 model 只是逻辑槽位。
      actual_model: actualModel || null,
      routed_model: routedModel,
      model_level: modelLevel,
      stream: j?.stream ?? null,
      thinking_enabled: j?.thinking_enabled ?? null,
      messages_count: Array.isArray(j?.messages) ? j.messages.length : null,
      tools_count: Array.isArray(j?.tools) ? j.tools.length : null,
      req_bytes: reqBody.length,
      resp_bytes: respBody.length,
      resp_has_done: respBody.includes('[DONE]'),
      request_id: header(req?.req_headers, 'Marvis-Response-ID') || null,
      agent_tag: header(req?.req_headers, 'Marvis-AgentTag') || null,
      scene: header(req?.req_headers, 'Marvis-Scene') || null,
      request_header_keys: Object.keys(req?.req_headers || {}).sort(),
      user_text_preview: userText.slice(0, 200),
      response_text_preview: respText.slice(0, 300),
    });
  }
  return summary;
}

function extractSseText(body) {
  let out = '';
  for (const line of String(body || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const data = t.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const j = JSON.parse(data);
      const c = j?.choices?.[0];
      const piece = c?.delta?.content ?? c?.message?.content ?? '';
      if (typeof piece === 'string') out += piece;
    } catch {}
  }
  return out;
}

function firstSseModel(body) {
  for (const line of String(body || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const data = t.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const j = JSON.parse(data);
      if (typeof j?.model === 'string' && j.model) return j.model;
    } catch {}
  }
  return null;
}

function writeCaptureSummary(outDir, captureSummary) {
  fs.writeFileSync(path.join(outDir, 'capture-summary.json'), JSON.stringify(captureSummary, null, 2), 'utf8');
}

function printRunSummary(result) {
  console.log('\n===== 运行完成 =====');
  console.log(`会话: ${result.conversationId}`);
  console.log(`耗时: ${(result.durationMs / 1000).toFixed(2)}s，事件数: ${result.eventCount}`);
  if (result.capture) {
    console.log(`抓包记录: ${result.capture.totalRecords} 条，配对 ${result.capture.pairs} 组`);
    for (const [k, v] of Object.entries(result.capture.endpoints)) {
      console.log(`  ${k} ×${v.count} (${Object.entries(v.statuses).map(([s, n]) => `${s}:${n}`).join(',')})`);
    }
    if (result.capture.chatCalls.length) {
      console.log('模型请求:');
      result.capture.chatCalls.forEach((c, i) => {
        console.log(
          `  #${i + 1} status=${c.status} model=${c.model} messages=${c.messages_count} tools=${c.tools_count} ` +
          `req=${c.req_bytes}B resp=${c.resp_bytes}B done=${c.resp_has_done} agent=${c.agent_tag || '-'} scene=${c.scene || '-'}`
        );
      });
    } else {
      console.log('模型请求: 未抓到 /chat/completions');
    }
    console.log(`请求原文（含敏感头，勿外发）: ${result.requestsFile}`);
  }
  console.log('\n----- 助手回复 -----');
  console.log(result.assistantText || '(空)');
  console.log('--------------------');
  console.log(`结果文件: ${resultFile}`);
  console.log(`事件文件: ${result.eventsFile}`);
}

// ---------------------------------------------------------------- 定时采集模型槽位

// 普通问题要求不调用工具，避免误操作/长任务；穿插少量只读工具问题，观察是否出现其他槽位。
const PROMPTS = [
  { topic: '身份', text: '请用一句话介绍你自己，并说明你当前使用的模型。请直接回答，不要调用工具。' },
  { topic: '常识-水沸点', text: '在标准大气压下水的沸点是多少？简单说明原因，不要调用工具。' },
  { topic: '数学-鸡兔同笼', text: '鸡兔同笼，共有 35 个头、94 只脚，鸡和兔各有多少只？请给出简要计算过程，不要调用工具。' },
  { topic: '逻辑推理', text: '甲说乙在说谎，乙说丙在说谎，丙说甲乙都在说谎，三人中谁说了真话？请推理并直接回答，不要调用工具。' },
  { topic: '代码-闭包', text: '用三句话解释 JavaScript 闭包，并举一个小例子，不要调用工具。' },
  { topic: '代码-防抖', text: '写一个简短的 JavaScript 防抖函数，并说明使用场景，不要调用工具。' },
  { topic: '代码-Python', text: 'Python 中如何合并两个字典？给出两种写法并比较，不要调用工具。' },
  { topic: 'SQL', text: '有一张 orders 表含 user_id 和 amount，写一条 SQL 查询每个用户的总金额并取前 10 名，不要调用工具。' },
  { topic: '正则', text: '写一个匹配电子邮箱的正则表达式，并简要说明各段含义，不要调用工具。' },
  { topic: '算法复杂度', text: '快速排序的平均时间复杂度和最坏时间复杂度分别是多少？简单解释，不要调用工具。' },
  { topic: '翻译-英译中', text: '把下面这句话翻译成自然的中文：Good software is easy to change. 只给出译文，不要调用工具。' },
  { topic: '翻译-中译英', text: '把下面这句话翻译成英文：先跑通，再优化。只给出译文，不要调用工具。' },
  { topic: '文案', text: '写一条不超过 30 字的周末读书会宣传文案，不要调用工具。' },
  { topic: '润色', text: '请润色这句话并说明修改点：这个方案我觉得可能大概应该没有什么问题。不要调用工具。' },
  { topic: '总结', text: '用三句话总结“凡事预则立，不预则废”的含义，不要调用工具。' },
  { topic: '创意命名', text: '给一个本地知识库工具起 5 个简洁的中文名字，并选出最喜欢的一个，不要调用工具。' },
  { topic: '行程规划', text: '规划一个杭州一日游的简要行程，包含 4 个地点，不要调用工具。' },
  { topic: '方案对比', text: '从适用场景角度对比内存缓存和本地磁盘缓存，各列 3 点，不要调用工具。' },
  { topic: '面试-操作系统', text: '面试题：进程和线程有什么区别？请分点简要回答，不要调用工具。' },
  { topic: '面试-数据库', text: '面试题：数据库索引为什么能加快查询？简短解释 B+ 树的思路，不要调用工具。' },
  { topic: '科学', text: '光在真空中的速度大约是多少？请用通俗语言解释这个数值有多快，不要调用工具。' },
  { topic: '历史', text: '用四句话概述工业革命对城市化的影响，不要调用工具。' },
  { topic: '英语语法', text: '解释英语中 present perfect 和 simple past 的核心区别，各给一个例句，不要调用工具。' },
  { topic: '测试用例', text: '给一个用户登录功能列出 6 条测试用例，用简短列表回答，不要调用工具。' },
  { topic: '产品设计', text: '设计一个帮助用户坚持喝水的极简功能，列出 3 个核心交互，不要调用工具。' },
  { topic: '安全常识', text: '设置密码时有哪些常见误区？给出 4 条简短建议，不要调用工具。' },
  { topic: '邮件', text: '起草一封简短的中文邮件，主题是申请将会议推迟到明天下午，不要调用工具。' },
  { topic: '表格整理', text: '把“苹果 3 元、香蕉 2 元、橙子 4 元”整理成 Markdown 表格，不要调用工具。' },
  { topic: '脑筋急转弯', text: '什么东西越洗越脏？请回答并解释，不要调用工具。' },
  { topic: '成语', text: '解释成语“守株待兔”的含义，并给一个现代生活例句，不要调用工具。' },
  { topic: '共情对话', text: '如果朋友说最近工作压力很大，你会怎么回复？给出一句简短温暖的话，不要调用工具。' },
  { topic: '数学应用', text: '一件商品原价 200 元，先涨价 10%，再打九折，最后价格是多少？给出计算过程，不要调用工具。' },
  { topic: '编程概念', text: '解释 REST API 中 GET 和 POST 的主要区别，列出 3 点，不要调用工具。' },
  { topic: '写作结构', text: '介绍一种写短文的“总-分-总”结构，并给出一个三句话示例，不要调用工具。' },
  { topic: '生活技巧', text: '给出 4 条提高居家专注力的小技巧，每条不超过 15 字，不要调用工具。' },
  { topic: '推理题', text: '一个盒子里有红、蓝、绿三种球共 12 个，红球比蓝球多 2 个，绿球有 3 个，蓝球有几个？简要回答，不要调用工具。' },
  { topic: '工具-列目录', text: '请只查看当前工作目录，列出前 5 个文件或文件夹的名称并告诉我，不要修改任何文件。' },
  { topic: '工具-联网天气', text: '请联网查询今天北京的天气概况，用两三句话告诉我。' },
  { topic: '对话-续写', text: '请续写一句话让故事更完整：雨停了，街道上还留着水光。不要调用工具。' },
  { topic: '学习建议', text: '零基础学习数据分析，前两周应该学什么？给出 4 条建议，不要调用工具。' },
  // 文件附件问题：覆盖文本、结构化数据、代码、网页、图片、Office/PDF。
  { topic: '文件-txt', files: ['note.txt'], text: '请阅读附件 note.txt，用两句话总结，并说出里面提到的模型槽位数量。' },
  { topic: '文件-md', files: ['report.md'], text: '请阅读附件 report.md，提炼三条结论，并指出下周要核对的 DOCX 暗号是什么。' },
  { topic: '文件-csv', files: ['data.csv'], text: '请读取附件 data.csv，算一下总收入是多少、收入最高的月份是哪个月。' },
  { topic: '文件-json', files: ['config.json'], text: '请读取附件 config.json，告诉我端口号、环境名和启用了哪些工具。' },
  { topic: '文件-py', files: ['script.py'], text: '请解释附件 script.py 的功能，并说出运行后打印的结果。不要执行文件。' },
  { topic: '文件-html', files: ['page.html'], text: '请阅读附件 page.html，告诉我网页标题、正文主题和里面出现的关键数字。' },
  { topic: '文件-中文名md', files: ['产品需求.md'], text: '请阅读附件《产品需求.md》，用三条列出它的验收标准。' },
  { topic: '文件-log', files: ['logs.txt'], text: '请分析附件 logs.txt：一共有多少行日志？duration_ms 的最大值是多少？' },
  { topic: '文件-png', files: ['sample.png'], text: '请查看附件图片，描述里面的形状、颜色和能看到的文字。' },
  { topic: '文件-pdf', files: ['invoice.pdf'], text: '请读取附件 invoice.pdf，告诉我 Q4 收入和增长率分别是多少。' },
  { topic: '文件-docx', files: ['brief.docx'], text: '请读取附件 brief.docx，告诉我文档主题和其中的暗号。' },
  { topic: '文件-xlsx', files: ['budget.xlsx'], text: '请读取附件 budget.xlsx，汇总三个月的收入和成本总额。' },
  { topic: '文件-多附件', files: ['note.txt', 'config.json'], text: '请同时看两个附件：config.json 的端口号是多少？note.txt 里提到几个模型槽位？' },
  { topic: '文件-md+png', files: ['report.md', 'sample.png'], text: '请结合附件 report.md 和 sample.png，说明报告结论与图片内容是否一致。' },
];

function parseDeadlineMs(hm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm || '').trim());
  if (!m) throw new Error(`--collect-until 格式应为 HH:MM，收到 ${hm}`);
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(m[1]), Number(m[2]), 0, 0);
  if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

async function ensureLiveGateway() {
  if (gateway && !gateway.isClosed()) return gateway;
  console.log('[ws] 重新连接 Gateway…');
  gateway = await connectGateway({ waitMs: 60000 });
  return gateway;
}

async function collectOneProbe(index, item) {
  const promptText = `${item.text}（采集编号 ${index}）`;
  const attachments = buildAttachments((item.files || []).map((f) => path.join(sampleDir, f)));
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const started = Date.now();
    try {
      const g = await ensureLiveGateway();
      const ack = await g.action({
        action: 'conversations.create',
        title: `槽位采集-${index}-${item.topic}`,
        metadata: {},
      });
      const data = unwrapActionData(ack, 'conversations.create');
      const cid = data?.conversation_id || data?.id || data?.conversationId;
      if (!cid) throw new Error('conversations.create 未返回 conversation_id');
      const run = await g.run({ conversationId: cid, prompt: promptText, modelConfig: parseModelConfig(args), attachments });
      return {
        prompt: promptText,
        files: attachments.map((a) => a.name),
        ok: true,
        conversationId: cid,
        responseId: run.responseId,
        durationMs: Date.now() - started,
        replyPreview: (run.text || '').slice(0, 400),
        replyLength: (run.text || '').length,
      };
    } catch (e) {
      lastErr = e;
      const msg = String(e?.message || e);
      if (attempt === 0 && /尚未连接|未连接|closed|not ready|connecting|ECONN|超时|timeout/i.test(msg)) {
        console.log(`[collect] #${index} 等待 Gateway/Agent 恢复后重试：${msg.slice(0, 80)}`);
        try { gateway?.close(); } catch {}
        gateway = undefined;
        try {
          gateway = await connectGateway({ waitMs: 60000 });
          await gateway.waitNextReady(30000);
        } catch { gateway = undefined; }
        await sleep(500);
        continue;
      }
      break;
    }
  }
  return { prompt: promptText, files: attachments.map((a) => a.name), ok: false, error: String(lastErr?.message || lastErr), durationMs: 0 };
}

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

async function runCollector(until) {
  const deadlineMs = parseDeadlineMs(until);
  const legacy = args.interval ? Number(args.interval) : null;
  const minMs = Math.max(30, Number(args['interval-min'] || legacy || 120)) * 1000;
  const maxMs = Math.max(minMs, Number(args['interval-max'] || legacy || 420) * 1000);
  const probesFile = path.join(outDir, 'probes.jsonl');
  const progressFile = path.join(outDir, 'progress.json');
  const slotsFile = path.join(outDir, 'model-slots.json');

  const filePrompts = PROMPTS.filter((p) => p.files?.length);
  const textPrompts = PROMPTS.filter((p) => !p.files?.length);
  // 先确保各类文件问题都排进前几轮，再随机穿插普通问答；用完后再整体洗牌。
  let queue = shuffleInPlace([
    ...filePrompts,
    ...shuffleInPlace([...textPrompts]).slice(0, Math.max(20, 32 - filePrompts.length)),
  ]);
  const nextItem = () => {
    if (!queue.length) queue = shuffleInPlace([...PROMPTS]);
    return queue.pop();
  };
  const intervalText = `${minMs / 1000}-${maxMs / 1000}s 随机`;
  console.log(`[collect] 定时采集启动：间隔 ${intervalText}，截止 ${new Date(deadlineMs).toLocaleString()}，问题池 ${PROMPTS.length} 条（文件问题 ${filePrompts.length} 条）`);

  let index = 0;
  let successes = 0;
  let failures = 0;
  while (Date.now() < deadlineMs - 20000) {
    const item = nextItem();
    const rec = await collectOneProbe(index + 1, item);
    const entry = { index: index + 1, ts: new Date().toISOString(), topic: item.topic, ...rec };
    fs.appendFileSync(probesFile, JSON.stringify(entry) + '\n');
    if (rec.ok) {
      successes++;
      console.log(`[collect] #${index + 1} ${item.topic}${rec.files?.length ? ` [${rec.files.join(',')}]` : ''} ok ${rec.durationMs}ms reply=${JSON.stringify(rec.replyPreview.slice(0, 70))}`);
    } else {
      failures++;
      console.error(`[collect] #${index + 1} ${item.topic}${rec.files?.length ? ` [${rec.files.join(',')}]` : ''} FAILED: ${rec.error}`);
    }
    fs.writeFileSync(
      progressFile,
      JSON.stringify(
        {
          updatedAt: new Date().toISOString(),
          deadline: new Date(deadlineMs).toISOString(),
          intervalSecRange: [minMs / 1000, maxMs / 1000],
          totalProbes: index + 1,
          successes,
          failures,
          lastProbe: entry,
        },
        null,
        2,
      ),
      'utf8',
    );
    index++;

    const now = Date.now();
    if (now >= deadlineMs - 5000) break;
    const waitMs = minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
    const nextAt = Math.min(now + waitMs, deadlineMs);
    if (nextAt >= deadlineMs - 5000) {
      console.log(`[collect] 本轮等待到截止时间 ${new Date(deadlineMs).toLocaleString()}`);
      await sleep(Math.max(0, deadlineMs - now));
      break;
    }
    console.log(`[collect] 下一次采集: ${new Date(nextAt).toLocaleString()}（随机等待 ${Math.round((nextAt - now) / 1000)}s，第 ${index + 1} 个问题）`);
    await sleep(nextAt - now);
  }

  await sleep(800);
  const cap = await summarizeCapture(reqFile);
  writeCaptureSummary(outDir, cap);
  const slots = aggregateSlots(cap);
  fs.writeFileSync(slotsFile, JSON.stringify(slots, null, 2), 'utf8');
  fs.writeFileSync(
    resultFile,
    JSON.stringify(
      {
        ok: true,
        mode: 'collect',
        collectUntil: until,
        outDir,
        probes: index,
        successes,
        failures,
        totalChatCalls: cap.chatCalls.length,
        models: slots.models.map((m) => ({ model: m.model, calls: m.calls, scenes: m.scenes })),
      },
      null,
      2,
    ),
    'utf8',
  );
  console.log(`\n[collect] 采集结束：问题 ${index} 个（成功 ${successes}，失败 ${failures}），模型调用 ${cap.chatCalls.length} 次`);
  console.log('[collect] 实际模型槽位:');
  for (const m of slots.models) {
    const scenes = Object.entries(m.scenes).map(([k, v]) => `${k}:${v}`).join(',');
    console.log(`  ${m.model}  calls=${m.calls}  scenes=${scenes}  statuses=${JSON.stringify(m.statuses)}`);
  }
  console.log(`[collect] 槽位汇总: ${slotsFile}`);
}

function aggregateSlots(cap) {
  const by = {};
  for (const c of cap.chatCalls || []) {
    // 以官方响应头里的实际模型为主；没有时退回请求体 model。
    const model = c.actual_model || c.model || '(none)';
    const s = by[model] || (by[model] = {
      model,
      calls: 0,
      statuses: {},
      scenes: {},
      agents: {},
      requested_models: {},
      routed_models: {},
      first_ts: c.ts || null,
      last_ts: c.ts || null,
      max_messages: 0,
      tools_max: 0,
      examples: [],
    });
    s.calls++;
    const st = String(c.status ?? 'error');
    s.statuses[st] = (s.statuses[st] || 0) + 1;
    if (c.scene) s.scenes[c.scene] = (s.scenes[c.scene] || 0) + 1;
    if (c.agent_tag) s.agents[c.agent_tag] = (s.agents[c.agent_tag] || 0) + 1;
    if (c.model) s.requested_models[c.model] = (s.requested_models[c.model] || 0) + 1;
    if (c.routed_model) s.routed_models[c.routed_model] = (s.routed_models[c.routed_model] || 0) + 1;
    if (c.ts) {
      if (!s.first_ts || c.ts < s.first_ts) s.first_ts = c.ts;
      if (!s.last_ts || c.ts > s.last_ts) s.last_ts = c.ts;
    }
    s.max_messages = Math.max(s.max_messages, c.messages_count || 0);
    s.tools_max = Math.max(s.tools_max, c.tools_count || 0);
    if (s.examples.length < 3) {
      s.examples.push({ ts: c.ts, scene: c.scene, user_text: (c.user_text_preview || '').slice(0, 120) });
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    totalChatCalls: cap.chatCalls?.length || 0,
    models: Object.values(by).sort((a, b) => b.calls - a.calls),
  };
}

async function summarizeOnly(file) {
  const f = path.resolve(file);
  if (!fs.existsSync(f)) throw new Error(`找不到抓包文件: ${f}`);
  const cap = await summarizeCapture(f);
  const dir = path.dirname(f);
  const slots = aggregateSlots(cap);
  fs.writeFileSync(path.join(dir, 'capture-summary.json'), JSON.stringify(cap, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'model-slots.json'), JSON.stringify(slots, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'model-slots-actual.json'), JSON.stringify(slots, null, 2), 'utf8');
  console.log(`[summarize] 抓包记录 ${cap.totalRecords} 条，配对 ${cap.pairs} 组，模型调用 ${slots.totalChatCalls} 次`);
  console.log('[summarize] 实际模型槽位（按响应 Marvis-Actual-Model / SSE model）:');
  for (const m of slots.models) {
    const scenes = Object.entries(m.scenes).map(([k, v]) => `${k}:${v}`).join(',');
    const requested = Object.entries(m.requested_models).map(([k, v]) => `${k}:${v}`).join(',');
    console.log(`  ${m.model}  calls=${m.calls}  scenes=${scenes}  requested={${requested}}`);
  }
  console.log(`[summarize] 已写入 ${path.join(dir, 'model-slots.json')}`);
}
