"""mitmdump addon: write Marvis client HTTP request/response pairs to JSONL.

Only hosts matching CAPTURE_HOSTS (comma separated) are logged; everything else
(telemetry, updates, static assets) is ignored so the output stays small.
Output contains tokens/cookies/user content; keep it local and never commit it.

Used by scripts/marvis-client-run.mjs --capture.
"""
import json
import os
import time

from mitmproxy import http

OUT = os.environ.get(
    "CAPTURE_OUT",
    os.path.join(os.path.dirname(__file__), "..", "_marvis_capture", "requests.jsonl"),
)
DEFAULT_HOSTS = "yybadaccess.3g.qq.com,marvis-client.yyb.qq.com"
HOSTS = {
    h.strip().lower()
    for h in os.environ.get("CAPTURE_HOSTS", DEFAULT_HOSTS).split(",")
    if h.strip()
}
CHAT_PATH_SUFFIX = "/chat/completions"
MAX_BODY = 4_000_000


def _host_allowed(host: str, path: str) -> bool:
    host = (host or "").lower()
    if host in HOSTS:
        return True
    # Always keep model calls even if the gateway host changes.
    return path.split("?", 1)[0].endswith(CHAT_PATH_SUFFIX)


def _body(msg):
    if msg is None:
        return ""
    # mitmproxy 的 get_text() 对没有 charset 的响应可能按 latin-1 解码，中文会变乱码；
    # 业务接口都是 UTF-8，优先按 UTF-8 解。
    try:
        raw = bytes(msg.content)
        return raw[:MAX_BODY].decode("utf-8")
    except Exception:
        pass
    try:
        text = msg.get_text(strict=False)
        if text is not None:
            return text[:MAX_BODY]
    except Exception:
        pass
    try:
        return bytes(msg.content)[:MAX_BODY].decode("utf-8", "replace")
    except Exception:
        return ""


def _write(ev, flow):
    path = flow.request.path
    if not _host_allowed(flow.request.pretty_host, path):
        return
    rec = {
        "ev": ev,
        "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "method": flow.request.method,
        "host": flow.request.pretty_host,
        "path": path,
        "url": flow.request.pretty_url,
        "req_headers": dict(flow.request.headers),
        "req_body": _body(flow.request),
    }
    if flow.response is not None:
        rec.update(
            {
                "status": flow.response.status_code,
                "resp_headers": dict(flow.response.headers),
                "resp_body": _body(flow.response),
            }
        )
    if getattr(flow, "error", None):
        rec["error"] = str(flow.error)
    os.makedirs(os.path.dirname(os.path.abspath(OUT)), exist_ok=True)
    with open(OUT, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    print(
        f"[{ev}] {rec['ts']} {rec['method']} {rec['host']}{path[:100]} "
        f"-> {rec.get('status')} err={rec.get('error', '')} "
        f"req={len(rec['req_body'])} resp={len(rec.get('resp_body', ''))}",
        flush=True,
    )


def request(flow: http.HTTPFlow):
    _write("request", flow)


def response(flow: http.HTTPFlow):
    _write("response", flow)


def error(flow: http.HTTPFlow):
    _write("error", flow)
