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

## zhuweiyou/magpie-marvis（text-bridge 方案）

- 来源：https://github.com/zhuweiyou/magpie-marvis 0.21.5（2027-01-02）
- 吸收内容：`system="Hello"` 文本桥接的请求/响应改写方案、`<tool_call>` / DSML / 属性式标签 / schema 推断等解析逻辑与测试用例，以及设备请求闸门 `request-gate.mjs`、平滑流式 `tool-unpack-stream.mjs`、`tool-schema.mjs` 边界处理（落于本项目对应文件与测试）。上游接口规则变化后的方案切换、qimei 缓存/重试/冷却与复测由本项目完成。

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

以上项目的版权归各自作者所有，按 MIT 许可使用。本项目自身同样以 MIT 许可发布，完整许可正文见 `LICENSE`。

---

## 第三方许可正文

This project is released under the MIT License (see `LICENSE`). The following
third-party work is included or adapted in this repository.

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
