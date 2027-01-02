# NOTICE

本项目的部分**协议原语与工程模式**提炼自以下以 MIT 许可发布的项目。实现已改写为厂商无关的通用版本：
除下文单列的纯 JS uskey 外，没有复制厂商域名、签名算法、登录页选择器、模型目录或额度表。

## MiraiHub（纯 JS uskey）

- 来源：https://github.com/HanHan666666/MiraiHub（Copyright (c) 2026 HanHan666666，MIT）
- 参考移植：https://github.com/facron2004/magpie-marvis 的 `src/marvis/local-uskey.mjs`
- 吸收内容：纯 JS uskey 签名算法（TLV 模板 + TEA + AES + 自定义 base64），落于本项目 `src/marvis/local-uskey.mjs`。
- 完整许可正文见本文件末尾「第三方许可正文」。

## unclecode/modelprint（指纹探针集）

- 来源：https://github.com/unclecode/modelprint 0.8.0（Copyright (c) 2026 Unclecode / Hossein Tohidi，MIT）
- 吸收内容：`scripts/modelprint/probes/` 探针定义与 `scripts/modelprint/*.mjs` 适配脚本，供 `docs/research/modelprint-fingerprint-method.md` 的方法使用；完整许可见 `scripts/modelprint/LICENSE` 和本文件末尾「第三方许可正文」。

## try2223/magpie-marvis-2api（NAS 登录协议）

- 来源：https://github.com/try2223/magpie-marvis-2api（MIT）
- 吸收内容：NAS 扫码登录（loginType=6）的授权页拼接、callback_url 加密、登录签名、NAS LLM 签名、claim/refresh 流程与测试用例（落于本项目 `src/marvis/nas.mjs`、`src/marvis/protocol.mjs`、`src/hooks/methods.mjs`、`src/hooks/refresh.mjs`、`tests/nas-login.test.mjs`）；用 metadata.nas 区分 NAS 账号与旧 loginType=6 导入账号的适配由本项目完成。

## magpie-community/plugins

- 仓库：https://github.com/magpie-community/plugins
- 许可：MIT
- 版权：Copyright (c) 2026 magpie-community contributors；`packages/codearts` 包内 LICENSE 另列
  Copyright (c) 2026 yuweihao17 / Sakura-Natsu，`packages/zen-free` 包内 LICENSE 另列
  Copyright (c) 2026 xiaozhou26。
- 吸收内容：
  - `packages/codearts`（https://github.com/magpie-community/plugins/tree/main/packages/codearts）：
    `parseSseEvents` / `completionFromChunks` / `foldAnswer` 的 SSE 折叠与 tool_calls 合并思路；
    `peekAnswer` 的 200 内嵌错误窥探与 replay 思路（`src/openai-sse.mjs`）；
    `createConcurrencyGate` 的并发闸参考（未直接采用）
  - `packages/zen-free`（https://github.com/magpie-community/plugins/tree/main/packages/zen-free）：
    `stream.mjs` 的 Chat accumulator、`tool-response.mjs` 的 `framesFrom` 帧解析、
    `TextDecoder(fatal, ignoreBOM)` 与 32 MiB 上限（`src/openai-sse.mjs`）
  - `packages/raccoon`（https://github.com/magpie-community/plugins/tree/main/packages/raccoon）：
    loopback OAuth 的 state 单值校验、Host 校验、单次回调与 CSP 处理（`src/oauth-pkce.mjs`）；
    refresh 单飞 + 60 秒回放（`src/refresh-lock.mjs`）
  - `packages/workbuddy`（https://github.com/magpie-community/plugins/tree/main/packages/workbuddy）：
    refresh 单飞 / 短回放结构（`src/refresh-lock.mjs`）

## zhuweiyou/magpie-marvis（请求桥接方案与测试场景参考）

- 来源：https://github.com/zhuweiyou/magpie-marvis 0.21.5（2027-01-02）
- 吸收内容：`system="Hello"` 文本桥接的请求改写方案、部分文本桥接测试场景，以及此前移植的设备请求闸门 `request-gate.mjs`、平滑流式 `tool-unpack-stream.mjs`、`tool-schema.mjs` 边界处理。当前响应解析器已改为下方通用 `text-call-parser`，不再以该项目的 `text-bridge` 实现为蓝本。

## inboost-dev/agent-tool-parser（通用 text tool-call 解析）

- 来源：https://github.com/inboost-dev/agent-tool-parser（Copyright (c) 2026 InBoost Team，MIT）
- 吸收内容：解析流水线顺序与方言覆盖、cleaners 的 JSON 修复策略（单引号/尾逗号/Python 字面量/未转义引号/截断补全）、`StreamingToolParser` 事件模型、`allowed_tools`/参数归一与 Python 调用语法扫描思路；改写为 JS 落于 `src/marvis/text-call-parser.mjs` 与 `tests/text-call-parser.test.mjs`，并增加引号字面量保护、白名单护栏与流式增量透出。

## yetone/magpie（`textcalls.go` 线上网关经验）

- 来源：https://github.com/yetone/magpie（Copyright (c) 2026 yetone，MIT）
- 吸收内容：流式扣留（标记前缀/引用字面量）、流式与整包统一救援、DSML 全角/半角竖线与命名空间 invoke、GLM `<arg_key>`、half-Hermes `<parameter>`、工具白名单与失败保留正文等护栏；改写为 JS 落于 `src/marvis/text-call-parser.mjs` 与 `src/marvis/text-bridge.mjs`。

## 运行时 npm 依赖

- `jsonrepair@3.15.0` — ISC，Copyright (c) 2020-2026 by Jos de Jong（https://github.com/josdejong/jsonrepair）。用于 `src/marvis/text-call-parser.mjs` 的 JSON 容错修复（含多余闭合括号、截断、非法转义等）。
- `@inhuman.tools/tool-call-normalize@0.5.3` — MIT，Copyright 2026 Merkle Bonsai（https://github.com/here-build/inhuman-harness）。用于标准 Hermes / OpenAI 工具调用的归一化；其传递依赖 `entities@8.1.0`（BSD-2-Clause，Copyright (c) Felix Böhm）与 `@inhuman.tools/error-with-invariant@0.5.1`（MIT，Copyright 2026 Merkle Bonsai）随 npm 安装分发，完整许可正文见各自包内 LICENSE。

## MYCF711 自有 MIT 插件

- `magpie-magicrew-auth` — https://github.com/MYCF711/magpie-magicrew-auth
  - `src/model-context.mjs`：查 `~/.cache/magpie/models.json` 的递归索引与 TTL 缓存模式（`src/model-context.mjs`）
  - `src/hooks/loader.mjs`：工具 schema 兼容改写（`walkSchema` 只走 schema 位置、非布尔 `additionalProperties` → `true`、删 `items:{}`、`items` 子树 union 摊平且不留空 schema）的思路与边界（`src/tool-schema.mjs`）
  - `src/key-store.mjs`：`renewOnce` 按 siteId + account 的并发去重（`src/refresh-lock.mjs`）
- `magpie-officeace` — https://github.com/MYCF711/magpie-officeace
  - `src/login.mjs`：`refreshOnce` 按 refreshToken 键控（`src/refresh-lock.mjs`）
- `magpie-trustoken-auth` — https://github.com/MYCF711/magpie-trustoken-auth
  - `src/oauth.mjs`：`beginOAuth` / PKCE S256 / 127.0.0.1 随机端口回调（`src/oauth-pkce.mjs`）
- `magpie-loomy-auth` — https://github.com/MYCF711/magpie-loomy-auth
  - `tests/mount.test.mjs`：入口唯一函数导出 / 九钩子 / config / loader / usage 的挂载测试结构（`tests/mount.test.mjs`）

以上项目的版权归各自作者所有，按各自许可使用。

---

## 第三方许可正文

The following third-party work is included or adapted in this repository.

原 LICENSE 头部保留的来源归属说明：Based on MYCF711/magpie-marvis (upstream, unmaintained).
4100404 fix based on zuanyhuan-sudo/magpie-marvis-fix (0.2.58).
Single-account request identity / fingerprint logic ported from pigman18/magpie-marvis-single.

## MiraiHub — local uskey signing algorithm

- Project: MiraiHub
- License: MIT
- Copyright: Copyright (c) 2026 HanHan666666
- Adapted file: `src/marvis/local-uskey.mjs`
- Reference used for porting: `src/marvis/local-uskey.mjs` in
  [facron2004/magpie-marvis](https://github.com/facron2004/magpie-marvis), a
  JavaScript port of MiraiHub's uskey signing algorithm.

Only the pure-JavaScript device-ticket (`uskey`) signing algorithm and its
constants were adapted. The integration into this plugin's fingerprint modes,
qimei36 resolution, diagnostics, and request protocol is this project's own
work.

The MiraiHub MIT license text follows:

```text
MIT License

Copyright (c) 2026 HanHan666666

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## unclecode/modelprint — probe set

- Project: [unclecode/modelprint](https://github.com/unclecode/modelprint) 0.8.0
- License: MIT (full text in `scripts/modelprint/LICENSE`)
- Copyright: Copyright (c) 2026 Unclecode (Hossein Tohidi)
- Included files: `scripts/modelprint/probes/` and `scripts/modelprint/VERSION`;
  the local harness scripts under `scripts/modelprint-*.mjs` are adapted from the
  same project's probe contract (see `docs/research/modelprint-fingerprint-method.md`).

Only the probe definitions and the harness adaptation are included. The
fingerprint method notes, local measurements, and the request-throttling
(`--delay`) / risk-abort additions are this project's own work.

## jsonrepair — ISC notice

Copyright (c) 2020-2026 by Jos de Jong

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND ISC DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL ISC BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.

## @inhuman.tools/tool-call-normalize — MIT notice

Copyright 2026 Merkle Bonsai

Licensed under the MIT License; full permission text is the same as the
project's `LICENSE` and the dependency's `LICENSE` file.

## Agent Tool Parser / magpie — MIT notices

- Agent Tool Parser: Copyright (c) 2026 InBoost Team
- magpie: Copyright (c) 2026 yetone

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
