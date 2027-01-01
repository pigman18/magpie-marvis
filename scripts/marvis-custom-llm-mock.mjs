#!/usr/bin/env node
/**
 * marvis-custom-llm-mock.mjs —— 本地 OpenAI 兼容 mock 端点，用于抓取官方客户端「自定义模型」请求
 *
 * 配合 scripts/marvis-gateway-probe.mjs 使用：
 *   1) 启动本脚本（默认 127.0.0.1:18080，请求记录写入日志 JSONL）
 *   2) 用 marvis-gateway-probe.mjs action 调 model.action.validate / model.action.create，
 *      把 base_url 指向 http://127.0.0.1:18080/v1/chat/completions
 *   3) 用 marvis-gateway-probe.mjs run custom:<config_id> "<prompt>" 触发 agent.run
 *   4) 查看日志中引擎发来的 OpenAI 请求（含官方 system prompt + tools）；用完记得 model.action.delete
 *
 * 行为（可通过环境变量调整）：
 *   PORT=18080 OUT=<jsonl 路径> TARGET_FILE=C:\code\magpie-marvis\package.json
 *   - 主代理请求：返回 dispatch_task(file-agent) 的流式 tool_calls
 *   - File Agent 请求：返回 read_text(TARGET_FILE) 的流式 tool_calls
 *   - 收到 role=tool 结果后返回最终文本
 *   - 查询改写子任务（"这是一个由系统派发的查询改写任务"）返回合法 JSON
 * 只用于本机研究，日志可能包含官方 system prompt / 工具定义，不要提交或外发。
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.PORT || 18080);
const OUT = process.env.OUT || path.join(os.tmpdir(), 'marvis-custom-llm-requests.jsonl');
const TARGET_FILE = process.env.TARGET_FILE || 'C:\\code\\magpie-marvis\\package.json';
const DEVICE_ID = process.env.DEVICE_ID || 'current_device';
fs.mkdirSync(path.dirname(OUT), { recursive: true });
let callSeq = 0;

function sse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
  for (const c of chunks) res.write('data: ' + JSON.stringify(c) + '\n\n');
  res.write('data: [DONE]\n\n');
  res.end();
}
function textReply(res, model, content) {
  const id = 'chatcmpl-mock-' + Date.now(); const created = Math.floor(Date.now() / 1000);
  sse(res, [
    { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ]);
}
function toolCallReply(res, model, name, argsObj) {
  const id = 'chatcmpl-mock-' + Date.now(); const created = Math.floor(Date.now() / 1000);
  const callId = 'call_mock_' + (++callSeq);
  const args = JSON.stringify(argsObj);
  const half = Math.floor(args.length / 2);
  sse(res, [
    { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: null, tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: args.slice(0, half) } }] }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(half) } }] }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ]);
}

const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null; try { body = JSON.parse(raw); } catch {}
    fs.appendFileSync(OUT, JSON.stringify({ ts: new Date().toISOString(), method: req.method, url: req.url, headers: req.headers, body }) + '\n');
    if (req.method !== 'POST' || !req.url.includes('chat/completions')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: body?.model || 'mock', choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    const model = body?.model || 'mock';
    const msgs = body?.messages || [];
    const last = msgs[msgs.length - 1] || {};
    const lastText = typeof last.content === 'string' ? last.content : JSON.stringify(last.content || '');
    const sysText = typeof msgs[0]?.content === 'string' ? msgs[0].content : '';
    console.log(`[mock] msgs=${msgs.length} roles=${msgs.map((m) => m.role).join(',')} tools=${body?.tools?.length ?? 0} last=${last.role} len=${lastText.length}`);
    if (lastText.includes('这是一个由系统派发的查询改写任务')) {
      textReply(res, model, JSON.stringify({
        retrieve_rewrite: { user_intent: '读取文件版本号', reason: '单一任务', queries: [{ query_text: '读取文件版本号的经验', memory_types: ['experience'] }] },
        content_rewrite: { query: '读取目标文件的版本号' },
      }));
      return;
    }
    if (last.role === 'tool') { textReply(res, model, '工具调用已完成，结果已收到（mock 回复）。'); return; }
    if (last.role === 'user') {
      if (sysText.includes('你是 File Agent')) {
        toolCallReply(res, model, 'read_text', { file_path: TARGET_FILE, _tool_call_intent: '读取目标文件内容', _tool_call_device_id: DEVICE_ID });
      } else {
        toolCallReply(res, model, 'dispatch_task', { agent_name: 'file-agent', current_task: `读取 ${TARGET_FILE}，并只回复其中的关键内容`, global_goal: `读取 ${TARGET_FILE} 的关键内容` });
      }
      return;
    }
    textReply(res, model, 'OK');
  });
});
srv.listen(PORT, '127.0.0.1', () => console.log('[mock] listening ' + PORT + ' log=' + OUT));
