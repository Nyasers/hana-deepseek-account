// Hana DeepSeek Account — 受管 runtime 里的本机 OAuth 回调服务
//
// 纯 node:http，无依赖。App 子进程自己没有监听能力，所以这段代码由宿主用
// profile: "local-machine" 起在受管 runtime 里，只监听 127.0.0.1。
//
// 安全约定：不把 code / state 写进 stdout、stderr 或任何磁盘文件；
// 回调结果只留在内存里，由 App 主进程经 ctx.runtime.fetch("/status") 取走。
// stdout 上唯一允许打印的固定串是就绪标记 DEEPSEEK_OAUTH_READY。

import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";

const READY_MARKER = "DEEPSEEK_OAUTH_READY";
const CALLBACK_PATH = "/oauth/callback";
const COMPLETE_PATH = "/complete";
const MAX_QUERY_LENGTH = 8192;
const MAX_COMPLETE_BODY = 64 * 1024;
const MAX_MESSAGE_LENGTH = 200;
// 挂起的浏览器页面默认最多等 App 完成 auth_exchange 这么久（第三个命令行参数可覆盖），超时给一个失败页。
const DEFAULT_PENDING_TIMEOUT_MS = 120 * 1000;
// App 在 exchange 成功后要跳转的官方完成页。
const REDIRECT_HOST = "platform.deepseek.com";
const REDIRECT_PATHNAME = "/dsh/authorized";

const portArg = Number.parseInt(process.argv[2] ?? "", 10);
const port = Number.isInteger(portArg) && portArg >= 1024 && portArg <= 65535 ? portArg : 53692;
// 第二个参数是本次登录的 state，第三个参数是挂起响应超时（毫秒，可选，默认 120000）。
const expectedState = typeof process.argv[3] === "string" ? process.argv[3] : "";
const timeoutArg = Number.parseInt(process.argv[4] ?? "", 10);
const pendingTimeoutMs =
  Number.isFinite(timeoutArg) && timeoutArg > 0 ? timeoutArg : DEFAULT_PENDING_TIMEOUT_MS;

// 没有 state 就无法校验回调来源：直接拒绝启动（不打印就绪标记，以非零码退出），
// 让宿主判定这次 runtime 失败并换端口/退回粘贴路径，而不是放行任意回调。
if (!expectedState) {
  process.stderr.write("oauth-callback: expected state argument is required\n");
  process.exit(1);
}

// 内存态：pending -> 已收到一次回调（成功或失败）-> 之后一律 410。
let result = null;
// 收到合法 code 后暂不回应浏览器，等 App 调 /complete 再决定跳转或失败页。
// { res, timer }；没有挂起回调时为 null。
let pendingResponse = null;

// 失败页只展示固定文案 + 转义后的短说明：用最小 CSP 锁死外部资源与内联样式以外的能力。
// 内联 <script> 只做 window.close()，靠每次响应新生成的 nonce 放行。
function buildCsp(nonce, includeFrameAncestors) {
  return (
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-" + nonce + "'; " +
    "base-uri 'none'; form-action 'none'" +
    (includeFrameAncestors ? "; frame-ancestors 'none'" : "")
  );
}

function html(body, nonce) {
  return (
    "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">" +
    "<meta http-equiv=\"Content-Security-Policy\" content=\"" + buildCsp(nonce, false) + "\">" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<title>DeepSeek 帐号登录</title>" +
    "<style>body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;margin:0;padding:48px 24px;" +
    "background:#f6f7fb;color:#1f2430;display:flex;justify-content:center}" +
    "main{max-width:32rem;background:#fff;border-radius:14px;padding:32px 28px;" +
    "box-shadow:0 8px 28px rgba(20,30,70,.10)}h1{font-size:1.25rem;margin:0 0 12px}" +
    "p{line-height:1.7;margin:0 0 8px;color:#48506b}</style></head>" +
    "<body><main>" +
    body +
    // 由脚本打开的窗口允许被关闭；不是脚本打开时 close() 会被浏览器忽略，包在 try 里即可。
    "<script nonce=\"" + nonce + "\">try{window.close()}catch(_e){}</script>" +
    "</main></body></html>"
  );
}

function sendHtml(res, status, body) {
  const nonce = randomBytes(16).toString("base64url");
  const payload = Buffer.from(html(body, nonce), "utf8");
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": String(payload.byteLength),
    "cache-control": "no-store",
    "content-security-policy": buildCsp(nonce, true),
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

function sendJson(res, status, value) {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.byteLength),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

function sendEmpty(res, status) {
  res.writeHead(status, { "cache-control": "no-store" });
  res.end();
}

function escapeHtml(value) {
  const map = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(value).replace(/[&<>"']/g, (ch) => map[ch]);
}

// 释放挂起的浏览器响应并停掉兜底定时器。
function releasePending() {
  const pending = pendingResponse;
  pendingResponse = null;
  if (pending) clearTimeout(pending.timer);
  return pending;
}

// 定时器可能先触发，写响应前确认连接还活着。
function isWritable(res) {
  return !res.writableEnded && !res.destroyed;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        const err = new Error("payload too large");
        err.code = "TOO_LARGE";
        req.resume();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

// 只允许跳回 DeepSeek 官方完成页，避免 /complete 变成开放重定向。
function parseRedirectUrl(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  let url;
  try {
    url = new URL(value);
  } catch (_badUrl) {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.hostname !== REDIRECT_HOST) return null;
  if (url.port) return null;
  if (url.pathname !== REDIRECT_PATHNAME) return null;
  if (url.username || url.password || url.hash) return null;
  return url;
}

function single(searchParams, name) {
  const all = searchParams.getAll(name);
  return all.length === 1 && all[0] ? all[0] : null;
}

// state 用常量时间比较；长度不同直接判不等（长度本身不是机密）。
function stateMatches(provided) {
  if (typeof provided !== "string" || !provided) return false;
  const left = Buffer.from(provided, "utf8");
  const right = Buffer.from(expectedState, "utf8");
  if (left.length !== right.length) return false;
  try {
    return timingSafeEqual(left, right);
  } catch (_mismatch) {
    return false;
  }
}

// App 完成 auth_exchange 后调这里，决定挂起的浏览器页面看到什么。
// 不打印请求体，redirectUrl / code / state 都只在内存里流过。
async function handleComplete(req, res) {
  let body;
  try {
    const raw = await readBody(req, MAX_COMPLETE_BODY);
    body = JSON.parse(raw.toString("utf8"));
  } catch (err) {
    if (err && err.code === "TOO_LARGE") {
      sendJson(res, 413, { ok: false, error: "payload too large" });
      return;
    }
    sendJson(res, 400, { ok: false, error: "invalid json" });
    return;
  }

  if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.ok !== "boolean") {
    sendJson(res, 400, { ok: false, error: "invalid body" });
    return;
  }

  if (!pendingResponse) {
    sendJson(res, 409, { ok: false, error: "no pending callback" });
    return;
  }

  if (body.ok === true) {
    const target = parseRedirectUrl(body.redirectUrl);
    if (!target) {
      // 校验失败时保留挂起状态，App 还能用合法 URL 重试。
      sendJson(res, 400, { ok: false, error: "invalid redirectUrl" });
      return;
    }
    const pending = releasePending();
    if (isWritable(pending.res)) {
      pending.res.writeHead(302, {
        location: target.href,
        "content-length": "0",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      pending.res.end();
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  // ok: false：给浏览器一个失败页，message 只作为转义后的短说明。
  const pending = releasePending();
  if (isWritable(pending.res)) {
    const message =
      typeof body.message === "string" ? body.message.trim().slice(0, MAX_MESSAGE_LENGTH) : "";
    const detail = message ? "<p>" + escapeHtml(message) + "</p>" : "";
    sendHtml(
      pending.res,
      200,
      "<h1>登录未完成</h1><p>DeepSeek 帐号授权没有完成，请回到 Hana 重新登录。</p>" + detail
    );
  }
  sendJson(res, 200, { ok: true });
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url ?? "/", "http://127.0.0.1");
  } catch (_badUrl) {
    sendEmpty(res, 400);
    return;
  }

  if (url.pathname === COMPLETE_PATH) {
    if (req.method !== "POST") {
      sendEmpty(res, 405);
      return;
    }
    handleComplete(req, res).catch(() => {
      if (!res.headersSent && isWritable(res)) {
        sendJson(res, 500, { ok: false, error: "internal error" });
      } else if (isWritable(res)) {
        res.end();
      }
    });
    return;
  }

  if (req.method !== "GET") {
    sendEmpty(res, 405);
    return;
  }

  if (url.pathname === "/status") {
    if (result === null) {
      sendJson(res, 200, { pending: true });
      return;
    }
    sendJson(res, 200, result);
    return;
  }

  if (url.pathname !== CALLBACK_PATH) {
    sendEmpty(res, 404);
    return;
  }

  if (url.search.length > MAX_QUERY_LENGTH) {
    sendEmpty(res, 414);
    return;
  }

  // 只接受第一次合法回调。
  if (result !== null) {
    sendEmpty(res, 410);
    return;
  }

  const errorCode = single(url.searchParams, "error");
  const code = single(url.searchParams, "code");
  const state = single(url.searchParams, "state");

  // state 校验前置：缺失/重复/不匹配一律 400，不写 result、不消费 pending、不挂起响应，
  // 这样伪造或串线的请求既拿不到结果，也不会让随后到达的真实回调变成 410。
  if (!state || !stateMatches(state)) {
    sendHtml(
      res,
      400,
      "<h1>登录未完成</h1><p>回调校验失败：state 缺失或与本次登录不一致，请回到 Hana 重新发起登录。</p>"
    );
    return;
  }

  if (errorCode) {
    result = { error: "平台返回授权错误：" + errorCode.slice(0, 64) };
    sendHtml(
      res,
      200,
      "<h1>登录未完成</h1><p>DeepSeek 平台返回了授权错误，请回到 Hana 重试。</p>"
    );
    return;
  }

  if (!code) {
    sendHtml(res, 400, "<h1>登录未完成</h1><p>回调缺少授权码，请回到 Hana 重试。</p>");
    return;
  }

  result = { code, state };
  // 合法回调先挂起浏览器响应，等 App 完成 auth_exchange 后再由 /complete 决出跳转或失败页。
  const timer = setTimeout(() => {
    if (!pendingResponse || pendingResponse.timer !== timer) return;
    const pending = releasePending();
    if (isWritable(pending.res)) {
      sendHtml(
        pending.res,
        504,
        "<h1>登录超时</h1><p>等待 Hana 完成登录超时，请回到 Hana 重新发起登录。</p>"
      );
    }
  }, pendingTimeoutMs);
  timer.unref();
  pendingResponse = { res, timer };
});

server.on("error", () => {
  // 端口冲突等失败：不打印任何含状态/凭据的内容，直接以非零码退出，
  // 让宿主把这次 runtime 判为 failed，App 会换下一个端口重试。
  process.exitCode = 1;
  server.close(() => process.exit(1));
});

server.listen(port, "127.0.0.1", () => {
  // 就绪标记必须精确出现在 stdout 上，宿主才认这个服务。
  process.stdout.write(READY_MARKER + "\n");
});

// 被宿主停止时干净退出。
process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
