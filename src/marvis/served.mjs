// 响应头观测 —— Marvis 服务端回传的模型元信息
//
// 0.4.0 起模型网关响应头会带（大小写不敏感）：
//   Marvis-Actual-Model / Marvis-Model-Level / Marvis-Routed-Model /
//   Marvis-Routed / Marvis-Experiment-Id
// 这些只用于观测和探针诊断，不参与请求。不要把整包响应头写日志（可能含其它敏感头）。

const META_HEADERS = Object.freeze({
  actualModel: "marvis-actual-model",
  modelLevel: "marvis-model-level",
  routedModel: "marvis-routed-model",
  routed: "marvis-routed",
  experimentId: "marvis-experiment-id",
});

function readHeader(headers, name) {
  if (!headers) return "";
  // WHATWG Headers
  if (typeof headers.get === "function") {
    const v = headers.get(name);
    return v == null ? "" : String(v).trim();
  }
  // 迭代器形态（Headers / Map / 数组）或普通对象
  if (typeof headers[Symbol.iterator] === "function") {
    for (const entry of headers) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      if (String(entry[0]).toLowerCase() === name) {
        return entry[1] == null ? "" : String(entry[1]).trim();
      }
    }
    return "";
  }
  if (typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === name) return v == null ? "" : String(v).trim();
    }
  }
  return "";
}

/**
 * 从响应头解析模型元信息。输入可以是 Headers、Map、[key, value] 数组或普通对象。
 * 缺失字段返回空串。
 *
 * @param {any} headers
 * @returns {{ actualModel: string, modelLevel: string, routedModel: string, routed: string, experimentId: string }}
 */
export function parseServedMeta(headers) {
  const out = {};
  for (const [field, header] of Object.entries(META_HEADERS)) {
    out[field] = readHeader(headers, header);
  }
  return out;
}

/** 是否至少有一个观测字段非空 */
export function hasServedMeta(meta) {
  return Boolean(meta) && Object.values(meta).some((v) => String(v || "").trim() !== "");
}

/** 紧凑日志文本（只含上述五个字段，不带任何凭据） */
export function formatServedMeta(meta) {
  if (!hasServedMeta(meta)) return "";
  const parts = [];
  if (meta.actualModel) parts.push(`actual=${meta.actualModel}`);
  if (meta.routedModel) parts.push(`routedModel=${meta.routedModel}`);
  if (meta.routed) parts.push(`routed=${meta.routed}`);
  if (meta.modelLevel) parts.push(`level=${meta.modelLevel}`);
  if (meta.experimentId) parts.push(`experiment=${meta.experimentId}`);
  return parts.join(" ");
}
