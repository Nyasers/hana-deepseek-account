// Hana DeepSeek Account — Hana v2 App: DeepSeek 帐号登录 + 原生模型提供方
//
// SDK 引入形态：`@hana/app-sdk/server` 裸包名（devDependency，真身是 vendor 里的 tgz），
// 构建期由 esbuild 静态内联进 dist/index.mjs；安装包里没有 sdk/ 目录，运行期不解析裸包名。
// 宿主子进程不解析宿主 node_modules，所以内联是硬要求，见 APPS.md「第三方 App 不走这条管线」。
//
// 安全约定：token / authorization code 绝不进入日志、错误文本或任何磁盘文件；
// 唯一落点是 storage.global 的 "credential" 键。

import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { open as openFile, rename as renameFile, rm as rmFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";

import { defineApp } from "@hana/app-sdk/server";
import { appVersion, clientIdentityHeaders, defaultLocale, platformClientHeaders } from "./identity.mjs";
import { resolveListedModels } from "./model-catalog.mjs";

const APP_ID = "hana-deepseek-account";
const PLATFORM_ORIGIN = "https://platform.deepseek.com";
/** 推理与模型列表同源（`MESSAGES_BASE` 是它下面的路径）。 */
const INFERENCE_ORIGIN = "https://api.deepseek.com";
const MESSAGES_BASE = INFERENCE_ORIGIN + "/anthropic";
const MODELS_ENDPOINT = INFERENCE_ORIGIN + "/models";
const LOGIN_ATTEMPT_TIMEOUT_MS = 10 * 60 * 1000;
const CALLBACK_PATH = "/oauth/callback";
const READY_MARKER = "DEEPSEEK_OAUTH_READY";
const SERVICE_ID = "oauth-callback";
/** 起不来就换号重试的次数。 */
const PORT_ATTEMPTS = 12;
const EPHEMERAL_PORT_MIN = 49152;
const EPHEMERAL_PORT_MAX = 65535;
const CREDENTIAL_KEY = "credential";
const DEVICE_KEY = "device_id";
const TTS_PROTOCOL_ID = "deepseek-account-tts";
const ASR_PROTOCOL_ID = "deepseek-account-asr";
const SERVER_TRACE_SIGNATURE = "hdsa-server-trace";
const TTS_ENDPOINT = INFERENCE_ORIGIN + "/v1/tools/tts";
const ASR_ENDPOINT = INFERENCE_ORIGIN + "/v1/tools/asr";
const TTS_FORMATS = ["wav", "pcm"];
const TTS_STREAM_CHUNK_BYTES = 2 * 1024 * 1024;
const TTS_STREAM_MAX_BYTES = 50 * 1024 * 1024;
const ASR_MAX_BYTES = 8 * 1024 * 1024;
/**
 * 平台帐号令牌没有固定有效期，也没有 refresh token；登录是否有效只由上游 401 判定。
 * 宿主 OAuth 凭据契约要求 expires 为有限数字，这里用一个远期时间表示“不过期”，
 * 避免宿主按编出来的过期时间提前调用 refresh。
 */
const CREDENTIAL_EXPIRES_AT = Date.UTC(2099, 11, 31);
/** 平台 token 只应该是可打印、无空白/控制字符的 ASCII 字符串。 */
const TOKEN_PATTERN = /^[\x21-\x7e]+$/;

/**
 * 思考档位：不声明就会落到宿主兜底值 `["off","medium","high"]`（bundle 里的 `Z$e`），
 * 而那是 gpt / 通用模型的词表，不是 DeepSeek 的。DeepSeek 走三档 `low / high / max`，
 * 加上关闭共四档，与宿主自己的 model-catalog 里这两个 id 的条目逐字一致。
 *
 * 词表约束：宿主校验器只认 `high / low / medium / max`（bundle 里的那个 Set），
 * `xhigh` 不算合法档位、只能靠 `thinkingLevelMap` 映射，所以这里不写它。
 *
 * 生效路径：descriptor.models → bundle `let o = r.models.map(...)` → `getModels()`，
 * 不需要走 refreshModels。
 */
const THINKING_LEVELS = ["off", "low", "high", "max"];

const MODELS = [
  {
    id: "deepseek-flash",
    name: "DeepSeek-V4.1-Flash",
    api: "deepseek-account-messages",
    baseUrl: MESSAGES_BASE,
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1048576,
    maxTokens: 393216,
    thinkingLevels: THINKING_LEVELS,
    defaultThinkingLevel: "high",
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    systemPromptUpdate: "in-history",
    toolUpdate: "addition-only",
  },
  {
    id: "deepseek-v4-pro",
    name: "DeepSeek-V4-Pro",
    api: "deepseek-account-messages",
    baseUrl: MESSAGES_BASE,
    reasoning: true,
    input: ["text"],
    contextWindow: 1048576,
    maxTokens: 393216,
    thinkingLevels: THINKING_LEVELS,
    defaultThinkingLevel: "high",
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    systemPromptUpdate: "leading-only",
    toolUpdate: "leading-only",
  },
];

const DESCRIPTOR = {
  id: "deepseek-account",
  name: "DeepSeek Account",
  // 宿主要求带 refreshModels 的 provider 必须提供这个回调，否则注册直接抛错。
  // 它真正的生效时机是用户在设置页点「读取模型」：宿主走
  // refreshNativeProviderModels → requestExplicit(force) → 本回调，
  // 返回值会替掉运行期模型表。所以这里必须能拉到平台模型列表。
  refreshModels: true,
  auth: { oauth: { name: "DeepSeek", isSubscription: true, loginLabel: "登录 DeepSeek 帐号" } },
  models: MODELS,
};

/** 宿主规范化后的 provider id（`app:<appId>:<localId>`），诊断与查询都用它。 */
const PROVIDER_ID = "app:" + APP_ID + ":" + DESCRIPTOR.id;

let hostCtx = null;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function b64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 任何出站响应文本在进入错误信息前先脱敏，避免 token 顺着异常外泄。 */
function sanitize(text) {
  return String(text == null ? "" : text)
    .replace(/dsh_[A-Za-z0-9._-]+/g, "[redacted]")
    .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

function abortError(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error("DeepSeek 帐号登录已取消。");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError(signal);
}

/** 定长常量时间比较；长度不同直接判不等（长度本身不是机密）。 */
function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  try {
    return timingSafeEqual(left, right);
  } catch (_mismatch) {
    return false;
  }
}

/** 可打印、无空白/控制字符的非空 token；异常形状一律当作无效，避免把脏值写进凭据。 */
function isPrintableToken(value) {
  return typeof value === "string" && value.length > 0 && TOKEN_PATTERN.test(value);
}

/** 等待 ms，但 signal 取消时立即醒来；调用方自己检查 signal.aborted。 */
function abortableSleep(ms, signal) {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    signal.addEventListener("abort", wake, { once: true });
  });
}

/**
 * 媒体适配器经宿主 RPC 调用时，上下文里的 AbortSignal 过不了进程边界，
 * 到达 App 进程后可能只剩一个普通对象（truthy，但没有 addEventListener）。
 * 宿主 ctx.network.fetch 只接受真正的 AbortSignal；拿不到就按无信号处理，
 * 否则请求还没发出就会报 `signal?.addEventListener is not a function`。
 */
function usableSignal(value) {
  return value &&
    typeof value === "object" &&
    typeof value.addEventListener === "function" &&
    typeof value.removeEventListener === "function" &&
    typeof value.aborted === "boolean"
    ? value
    : undefined;
}

/** 诊断用：宿主会把未捕获异常吞成通用文案，所以关键节点自己留痕。 */
function log(message) {
  try {
    if (hostCtx && hostCtx.logger && typeof hostCtx.logger.info === "function") {
      hostCtx.logger.info("[hdsa] " + message);
    }
  } catch (_loggingUnavailable) {}
}

function describeError(error) {
  if (!error) return "(no error)";
  const message = error && error.message ? String(error.message) : String(error);
  const stack = error && error.stack ? String(error.stack).split("\n").slice(0, 5).join(" | ") : "";
  return message + (stack ? " :: " + stack : "");
}

// ---------------------------------------------------------------------------
// 平台 HTTP（auth_init / auth_exchange）
// ---------------------------------------------------------------------------

async function platformPost(method, body, signal) {
  const res = await hostCtx.network.fetch(PLATFORM_ORIGIN + "/auth-api/v0/dsh/" + method, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...platformClientHeaders({ version: appVersion(), locale: defaultLocale() }),
    },
    body: JSON.stringify(body),
    signal: usableSignal(signal),
    timeoutMs: 30000,
  });

  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_notJson) {
    json = null;
  }

  const code = json && typeof json.code === "number" ? json.code : null;
  const bizCode =
    json && json.data && typeof json.data.biz_code === "number" ? json.data.biz_code : null;

  if (!res.ok || code !== 0 || bizCode !== 0) {
    // 刻意不回显响应体：auth_exchange 的响应里可能带 token。
    throw new Error(
      "DeepSeek 平台 " +
        method +
        " 失败：HTTP " +
        res.status +
        "，code=" +
        (code === null ? "?" : code) +
        "，biz_code=" +
        (bizCode === null ? "?" : bizCode) +
        "。请稍后重试；若持续失败，请更新本应用或检查网络。"
    );
  }
  return json.data.biz_data;
}

async function deviceId() {
  const stored = await hostCtx.storage.global.get(DEVICE_KEY);
  if (typeof stored === "string" && stored) return stored;
  const fresh = randomUUID();
  await hostCtx.storage.global.set(DEVICE_KEY, fresh);
  return fresh;
}

// ---------------------------------------------------------------------------
// 受管 runtime：本机 OAuth 回调服务
// ---------------------------------------------------------------------------

async function waitServiceReady(runtimeId, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal && signal.aborted) return false;
    let info = null;
    try {
      info = await hostCtx.runtime.get(runtimeId);
    } catch (_runtimeGone) {
      return false;
    }
    if (!info) {
      log("runtime.get returned nothing for " + runtimeId);
      return false;
    }
    if (info.service && info.service.state === "ready") {
      log("service ready on runtime " + runtimeId);
      return true;
    }
    if (info.state === "failed" || info.state === "exited" || info.state === "stopped") {
      log(
        "runtime " + runtimeId + " ended: state=" + info.state +
        " exitCode=" + String(info.exitCode) + " service=" + JSON.stringify(info.service || null)
      );
      return false;
    }
    await abortableSleep(200, signal);
  }
  return false;
}

/**
 * 随机选一个回环端口候选值。
 *
 * 宿主对 service.port 的契约是「必须是声明的确定整数，不是子进程打印出来让宿主去猜的号」
 * （runtime.d.ts 里的原话：never a port a child printed and the host guessed），所以不能给 0。
 * 这里直接在临时端口段里随机取号，由宿主启动的回调服务实际 bind；若撞上占用或
 * Windows 保留段，服务起不来，外层换一个号重试。不再 spawn 端口探针子进程，
 * 因此也不需要 app/process.spawn 能力。
 */
function pickCandidatePort() {
  return randomInt(EPHEMERAL_PORT_MIN, EPHEMERAL_PORT_MAX + 1);
}

/** 起不来就返回 null，由调用方退回宿主的「粘贴回调 URL」路径，不让登录直接失败。 */
async function tryStartCallbackRuntime(signal, state) {
  let lastReason = "";
  for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt += 1) {
    // 已取消就不必再换端口重试。
    throwIfAborted(signal);
    const port = pickCandidatePort();
    let runtimeId = null;
    try {
      const info = await hostCtx.runtime.start({
        runtime: "node",
        entry: "bin/oauth-callback.mjs",
        // Windows 上 scoped 不可用。native 能起（enforcement: "partial"），但本机服务到不了就绪：
        // service.state 停在 "pending"，等不到就绪标记。
        // 因此用 local-machine：它以当前用户身份运行、无文件系统隔离（enforcement: "none"），
        // 但 loopback 服务正常（实测 0.4s 就绪）。
        profile: "local-machine",
        network: "external",
        // [port, state, pendingTimeoutMs]：state 只经命令行传给子进程，不进日志。
        args: [String(port), state, String(LOGIN_ATTEMPT_TIMEOUT_MS)],
        service: { port, readyMarker: READY_MARKER, id: SERVICE_ID },
      });
      runtimeId = info && info.runtimeId ? info.runtimeId : null;
      log(
        "runtime.start port=" + port + " -> " + JSON.stringify({
          runtimeId: info && info.runtimeId,
          state: info && info.state,
          enforcement: info && info.enforcement,
          service: info && info.service,
        })
      );
      // runtime 已启动但期间被取消：不能漏掉 stop，交给 catch 统一收尾。
      throwIfAborted(signal);
      if (runtimeId && (await waitServiceReady(runtimeId, 15000, signal))) {
        log("callback service up on port " + port);
        return { runtimeId, port };
      }
      throwIfAborted(signal);
      lastReason = "端口 " + port + " 未能就绪";
    } catch (error) {
      if (signal && signal.aborted) {
        if (runtimeId) await hostCtx.runtime.stop(runtimeId).catch(() => {});
        throw abortError(signal);
      }
      lastReason = sanitize(error && error.message ? error.message : String(error));
      log("runtime.start failed port=" + port + ": " + describeError(error));
    }
    if (runtimeId) {
      await hostCtx.runtime.stop(runtimeId).catch(() => {});
      // 同名服务只在真正终止后才释放名字，等一拍再试下一轮。
      await abortableSleep(300, signal);
    }
  }
  throwIfAborted(signal);
  log("no callback runtime available; falling back to host-native code paste. last=" + (lastReason || "unknown"));
  return null;
}

// ---------------------------------------------------------------------------
// 登录
// ---------------------------------------------------------------------------

function validatePlatformBrowserUrl(raw, pathname) {
  if (typeof raw !== "string" || !raw) {
    throw new Error("DeepSeek 平台返回的浏览器地址为空。");
  }
  let url;
  try {
    url = new URL(raw);
  } catch (_invalidUrl) {
    throw new Error("DeepSeek 平台返回的浏览器地址无效。");
  }
  if (
    url.protocol !== "https:" ||
    url.origin !== PLATFORM_ORIGIN ||
    url.pathname !== pathname ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error("DeepSeek 平台返回的浏览器地址不符合预期。");
  }
  return url;
}

async function completeCallback(runtimeId, payload) {
  if (!runtimeId) return;
  try {
    const res = await hostCtx.runtime.fetch(runtimeId, "/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      timeoutMs: 5000,
    });
    if (!res.ok) log("callback complete returned HTTP " + res.status);
  } catch (error) {
    log("callback complete failed: " + describeError(error));
  }
}

function cancelAuthorization(authorizeId, verifier) {
  if (!authorizeId) return;
  void platformPost("auth_cancel", { authorize_id: authorizeId, code_verifier: verifier }).catch((error) => {
    log("auth_cancel failed: " + describeError(error));
  });
}

function parseManualCode(raw, expectedState) {
  const text = String(raw == null ? "" : raw).trim();
  if (!text) throw new Error("没有收到回调内容，登录已取消。");

  let code = null;
  let state = null;
  try {
    const url = new URL(text);
    const codes = url.searchParams.getAll("code");
    const states = url.searchParams.getAll("state");
    code = codes.length === 1 && codes[0] ? codes[0] : null;
    state = states.length === 1 && states[0] ? states[0] : null;
  } catch (_notUrl) {
    const stateMatch = /[?&]state=([^&#\s]+)/.exec(text);
    state = stateMatch ? decodeURIComponent(stateMatch[1]) : null;
    const codeAt = text.indexOf("code=");
    if (codeAt >= 0) {
      const rest = text.slice(codeAt + 5);
      const cut = rest.search(/[&#\s]/);
      code = decodeURIComponent(cut >= 0 ? rest.slice(0, cut) : rest);
    } else {
      code = text;
    }
  }

  if (!code) throw new Error("粘贴的内容里没有 code 参数，请粘贴完整回调地址。");
  // state 必须存在且与本次登录一致（常量时间比较），不再放行缺少 state 的粘贴。
  if (!state) throw new Error("粘贴的回调里没有 state 参数，请粘贴完整回调地址。");
  if (!constantTimeEqual(state, expectedState)) {
    throw new Error("OAuth state 校验失败：粘贴的回调与本次登录不一致，已中止。");
  }
  return code;
}

async function waitForCode(options) {
  const interaction = options.interaction;
  const runtimeId = options.runtimeId;
  const expectedState = options.expectedState;
  const redirectUri = options.redirectUri;
  const signal = options.signal || interaction.signal;

  let finished = false;
  const promptControl = new AbortController();
  const relay = () => promptControl.abort();
  if (signal) {
    if (signal.aborted) throw abortError(signal);
    signal.addEventListener("abort", relay, { once: true });
  }

  const poll = runtimeId ? (async () => {
    while (!finished) {
      throwIfAborted(signal);
      let res = null;
      try {
        res = await hostCtx.runtime.fetch(runtimeId, "/status");
      } catch (error) {
        if (finished) return null;
        await sleep(500);
        continue;
      }
      let payload = null;
      try {
        payload = JSON.parse(await res.text());
      } catch (_badJson) {
        payload = null;
      }
      if (payload && payload.error) {
        throw new Error("本机 OAuth 回调失败：" + sanitize(String(payload.error)));
      }
      if (payload && typeof payload.code === "string" && payload.code) {
        if (payload.state !== expectedState) {
          throw new Error("OAuth state 校验失败：回调 state 与本次登录不一致，已中止。");
        }
        return payload.code;
      }
      await sleep(500);
    }
    return null;
  })() : new Promise(() => {});

  const manual = (async () => {
    const raw = await interaction.prompt({
      type: "manual_code",
      message: "若浏览器没有自动完成，把地址栏里的完整回调 URL 粘到这里：",
      // 宿主把那块输入框当等宽区、用于展示设备码，默认占位是 redirect_uri。
      // 放一串 `http://127.0.0.1:<port>/oauth/callback` 在界面上既冗长又容易被当成要填的内容，
      // 而正常路径下回调是自动完成的，这个输入框只是兜底。所以改成状态文案。
      placeholder: "等待授权",
      signal: promptControl.signal,
    });
    return parseManualCode(raw, expectedState);
  })();

  // 两条路都挂一个 no-op catch，避免落败分支后来 reject 变成 unhandled rejection。
  poll.catch(() => {});
  manual.catch(() => {});

  try {
    return await Promise.race([poll, manual]);
  } finally {
    finished = true;
    promptControl.abort();
    if (signal) signal.removeEventListener("abort", relay);
  }
}

async function login(interaction) {
  try {
    return await loginInner(interaction);
  } catch (error) {
    log("login failed: " + describeError(error));
    throw error;
  }
}

async function loginInner(interaction) {
  log("login start");
  const verifier = b64url(randomBytes(32));
  const state = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());

  // 取消与超时从 loginInner 开始就生效，覆盖 runtime 启动、auth_init、等待 code 与 exchange 全过程。
  const attempt = new AbortController();
  const abortFromParent = () => attempt.abort(abortError(interaction.signal));
  const abortForTimeout = () => {
    attempt.abort(new Error("DeepSeek 帐号登录超时，请回到 Hana 重新发起登录。"));
  };
  const deadlineAt = Date.now() + LOGIN_ATTEMPT_TIMEOUT_MS;
  let timer = null;
  let runtimeId = null;
  let authorizeId = null;
  let completionReported = false;
  try {
    if (interaction.signal) {
      if (interaction.signal.aborted) throw abortError(interaction.signal);
      interaction.signal.addEventListener("abort", abortFromParent, { once: true });
    }
    timer = setTimeout(abortForTimeout, LOGIN_ATTEMPT_TIMEOUT_MS);
    timer.unref?.();
    throwIfAborted(attempt.signal);

    const callback = await tryStartCallbackRuntime(attempt.signal, state);
    runtimeId = callback ? callback.runtimeId : null;
    // 没有回调服务时仍要一个 redirect_uri 才能发起 login；随机取一个临时端口仅用于
    // 拼出本机回环地址，这一轮靠用户粘贴回调 URL 完成。
    const port = callback ? callback.port : pickCandidatePort();
    throwIfAborted(attempt.signal);
    const redirectUri = "http://127.0.0.1:" + port + CALLBACK_PATH;
    const init = await platformPost(
      "auth_init",
      {
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
        redirect_uri: redirectUri,
        locale: defaultLocale(),
        login_source: "web",
      },
      attempt.signal
    );
    throwIfAborted(attempt.signal);
    if (!init || typeof init.authorize_url !== "string" || !init.authorize_url) {
      throw new Error("DeepSeek 平台 auth_init 没有返回 authorize_url。");
    }
    const authorizeUrl = validatePlatformBrowserUrl(init.authorize_url, "/dsh/authorize");
    if (typeof init.authorize_id !== "string" || !init.authorize_id) {
      throw new Error("DeepSeek 平台 auth_init 没有返回 authorize_id，无法撤销本次授权。");
    }
    authorizeId = init.authorize_id;
    if (typeof init.expires_in !== "number" || !Number.isFinite(init.expires_in) || init.expires_in <= 0) {
      throw new Error("DeepSeek 平台 auth_init 返回的 expires_in 无效。");
    }
    const expiresInMs = init.expires_in * 1000;
    const remainingMs = deadlineAt - Date.now();
    // 平台给的授权有效期更短时只缩短定时器，绝不延长从 loginInner 起算的绝对超时。
    if (Number.isFinite(expiresInMs) && expiresInMs < remainingMs) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(abortForTimeout, Math.max(0, expiresInMs));
      timer.unref?.();
    }
    log("auth_init ok; authorize_url received");

    // 用 `device_code` 而不是 `auth_url` 来通知，是为了拿到宿主自己的「等待授权中…」
    // 且不渲染设备码区。两条路径的差别（bundle 133734-133740）：
    //   auth_url    : polling 只在 usesCallbackServer 为真时才置位，而 App provider 恒为 false
    //                 （publish 只传六个字段，不含它），所以只能靠 instructions 换取轮询，
    //                 代价是那句文案会被当成设备码渲染、还带「点击复制」。
    //   device_code : `P.polling = !0` 无条件置位，且 userCode 是空字符串时
    //                 `f && (p.instructions = f)` 因 falsy 而不写 instructions。
    // 结果是前端只收到 `{ sessionId, url, polling: true }`，落到 `h && !p && !u` 那一支，
    // 只渲染 i18n 的「等待授权中…」。
    //
    // 语义上这也更贴实情：这一步确实在等外面发生的事，本地输入框只是兜底。
    // verificationUri 必须是个合法 URL（宿主校验），它就是浏览器要打开的授权页。
    interaction.notify({
      type: "device_code",
      userCode: "",
      verificationUri: authorizeUrl.href,
    });

    log("device_code notified; waiting for code (runtime=" + String(runtimeId) + ")");
    const code = await waitForCode({
      interaction,
      runtimeId,
      expectedState: state,
      redirectUri,
      signal: attempt.signal,
    });
    throwIfAborted(attempt.signal);
    if (!code) throw new Error("没有拿到授权码，登录未完成。");
    log("authorization code received");

    const exchanged = await platformPost(
      "auth_exchange",
      {
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        device_id: await deviceId(),
        device_model: process.platform + "-" + process.arch,
        os_version: process.platform + " " + os.release(),
      },
      attempt.signal
    );
    throwIfAborted(attempt.signal);

    if (!exchanged || typeof exchanged.token !== "string" || !exchanged.token) {
      throw new Error("DeepSeek 平台 auth_exchange 没有返回 token。");
    }
    if (!isPrintableToken(exchanged.token)) {
      throw new Error("DeepSeek 平台 auth_exchange 返回的 token 含非法字符。");
    }
    const completion = validatePlatformBrowserUrl(exchanged.authorized_url, "/dsh/authorized");
    completion.searchParams.set("login_source", "web");

    const credential = {
      type: "oauth",
      access: exchanged.token,
      refresh: "", // 平台不发 refresh token
      expires: CREDENTIAL_EXPIRES_AT,
    };
    throwIfAborted(attempt.signal);
    await hostCtx.storage.global.set(CREDENTIAL_KEY, credential);
    completionReported = true;
    await completeCallback(runtimeId, { ok: true, redirectUrl: completion.href });
    return credential;
  } catch (error) {
    if (attempt.signal.aborted) {
      cancelAuthorization(authorizeId, verifier);
      if (runtimeId && !completionReported) {
        completionReported = true;
        await completeCallback(runtimeId, { ok: false, message: "登录已取消。" });
      }
      throw abortError(attempt.signal);
    }
    if (runtimeId && !completionReported) {
      completionReported = true;
      await completeCallback(runtimeId, { ok: false, message: "登录未完成，请回到 Hana 重试。" });
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (interaction.signal) interaction.signal.removeEventListener("abort", abortFromParent);
    if (runtimeId) await hostCtx.runtime.stop(runtimeId).catch(() => {});
  }
}

async function invalidateStoredCredential(reason, rejectedAccess) {
  try {
    if (typeof rejectedAccess === "string" && rejectedAccess) {
      const stored = await hostCtx.storage.global.get(CREDENTIAL_KEY);
      const currentAccess = stored && typeof stored.access === "string" ? stored.access : "";
      if (currentAccess !== rejectedAccess) {
        log("credential invalidation skipped: token changed (" + reason + ")");
        return false;
      }
    }
    await hostCtx.storage.global.delete(CREDENTIAL_KEY);
    log("credential invalidated: " + reason);
    return true;
  } catch (error) {
    log("credential invalidation failed: " + String(error && error.message || error));
    return false;
  }
}

async function refresh(credential) {
  // 同步点：宿主取凭据时经同一套闸门（capability 断言 → isCurrent → 条目/回调），
  // 闸门拦下时这里不会响，可据此把“闸门拦人”与“我们的流有问题”分开。
  log("refresh called (sync)");
  const stored = await hostCtx.storage.global.get(CREDENTIAL_KEY);
  const access = stored && typeof stored.access === "string" ? stored.access : "";
  if (!access) {
    await invalidateStoredCredential("refresh_without_grant");
    throw new Error("DeepSeek 帐号登录已失效或尚未登录：请在「设置 → 模型」里重新登录。");
  }
  // 平台没有 refresh token，也没有换票接口。宿主契约要求 refresh 回调，
  // 这里只回读仍然有效的 grant；凭据已因 401 清除时明确失败，不再把旧凭据写回冒充刷新成功。
  const next = { ...stored, type: "oauth", access, refresh: "", expires: CREDENTIAL_EXPIRES_AT };
  try {
    await hostCtx.storage.global.set(CREDENTIAL_KEY, next);
  } catch (_storageUnavailable) {
    // 存不下也不该让宿主拿不到凭据；内存里的 grant 仍然有效。
  }
  return next;
}

async function toAuth(credential) {
  // 诊断打点：宿主的 provider 适配器会先断言能力再进回调，此处只记形状，
  // 不落任何凭据内容（取值一律折算成布尔）。
  const shape = credential && typeof credential === "object"
    ? "type=" + String(credential.type) + " access=" + (typeof credential.access === "string" && credential.access.length > 0) +
      " refresh=" + (typeof credential.refresh === "string" && credential.refresh.length > 0) +
      " expires=" + (typeof credential.expires === "number" && Number.isFinite(credential.expires)) +
      " keys=" + Object.keys(credential).join(",")
    : "credential=" + String(credential);
  log("toAuth called (sync); " + shape);
  const stored = await hostCtx.storage.global.get(CREDENTIAL_KEY);
  const access = stored && typeof stored.access === "string" ? stored.access : "";
  if (!access) {
    throw new Error("DeepSeek 帐号登录已失效或尚未登录：请在「设置 → 模型」里重新登录。");
  }
  const auth = {
    baseUrl: MESSAGES_BASE,
    headers: {
      ...clientIdentityHeaders({ version: appVersion() }),
      "x-dsh-auth-token": access,
      "anthropic-version": "2023-06-01",
    },
  };
  log("toAuth returning; keys=" + Object.keys(auth).join(",") + " baseUrl=" + auth.baseUrl);
  return auth;
}

// ---------------------------------------------------------------------------
// 出站请求体
// ---------------------------------------------------------------------------

function toWireContent(block, forToolResult) {
  if (!block || typeof block !== "object") return null;
  if (block.type === "text") {
    return typeof block.text === "string" ? { type: "text", text: block.text } : null;
  }
  if (block.type === "image") {
    if (typeof block.data !== "string" || !block.data) return null;
    const mediaType = typeof block.mimeType === "string" && block.mimeType
      ? block.mimeType
      : typeof block.mediaType === "string" && block.mediaType
        ? block.mediaType
        : "image/png";
    return { type: "image", source: { type: "base64", media_type: mediaType, data: block.data } };
  }
  if (block.type === "toolReference" || block.type === "tool_reference") {
    const toolName = typeof block.toolName === "string"
      ? block.toolName
      : typeof block.tool_name === "string"
        ? block.tool_name
        : typeof block.name === "string"
          ? block.name
          : "";
    return toolName.trim() ? { type: "tool_reference", tool_name: toolName.trim() } : null;
  }
  if (forToolResult) return null;
  if (block.type === "document") {
    const source = block.source && typeof block.source === "object" ? block.source : null;
    if (!source) return null;
    const out = { type: "document", source: { ...source } };
    if (typeof block.title === "string" && block.title) out.title = block.title;
    return out;
  }
  if (block.type === "thinking") {
    if (block.thinkingSignature === SERVER_TRACE_SIGNATURE) return null;
    if (block.redacted === true) return null;
    if (typeof block.thinking !== "string" || !block.thinking) return null;
    const out = { type: "thinking", thinking: block.thinking };
    if (typeof block.thinkingSignature === "string" && block.thinkingSignature) {
      out.signature = block.thinkingSignature;
    }
    return out;
  }
  if (block.type === "toolCall") {
    return {
      type: "tool_use",
      id: String(block.id),
      name: String(block.name),
      input: block.arguments && typeof block.arguments === "object" ? block.arguments : {},
    };
  }
  return null;
}

function toWireMessages(message) {
  if (!message || typeof message !== "object") return [];

  if (message.role === "user") {
    if (typeof message.content === "string") {
      return message.content ? [{ role: "user", content: message.content }] : [];
    }
    const blocks = [];
    for (const block of Array.isArray(message.content) ? message.content : []) {
      const wire = toWireContent(block, false);
      if (wire) blocks.push(wire);
    }
    return blocks.length ? [{ role: "user", content: blocks }] : [];
  }

  if (message.role === "toolResult") {
    const blocks = [];
    if (typeof message.content === "string") {
      if (message.content) blocks.push({ type: "text", text: message.content });
    } else {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        const wire = toWireContent(block, true);
        if (wire) blocks.push(wire);
      }
    }
    return [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: String(message.toolCallId),
            content: blocks.length ? blocks : [{ type: "text", text: "" }],
            is_error: message.isError === true,
          },
        ],
      },
    ];
  }

  if (message.role === "assistant") {
    const blocks = [];
    for (const block of Array.isArray(message.content) ? message.content : []) {
      const wire = toWireContent(block, false);
      if (wire) blocks.push(wire);
    }
    return blocks.length ? [{ role: "assistant", content: blocks }] : [];
  }

  return [];
}

function resolveEffort(options) {
  const requested = options && options.reasoning;
  if (requested === false) return "off";
  if (typeof requested === "string") {
    const value = requested.trim().toLowerCase();
    if (value === "off" || value === "none" || value === "disabled") return "off";
    if (value === "low" || value === "minimal") return "low";
    if (value === "high") return "high";
    if (value === "max" || value === "xhigh") return "max";
    if (value === "medium") return "high";
  }
  return "high";
}

function mapToolChoice(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "none") return { type: "none" };
    if (normalized === "auto") return { type: "auto" };
    if (normalized === "any" || normalized === "required") return { type: "any" };
    return undefined;
  }
  if (typeof value === "object") {
    const type = typeof value.type === "string" ? value.type.trim().toLowerCase() : "";
    if (type === "tool" && typeof value.name === "string" && value.name.trim()) {
      return { type: "tool", name: value.name.trim() };
    }
    if (type === "auto" || type === "none" || type === "any") return { type };
  }
  return undefined;
}

function resolveTimeoutMs(options) {
  const value = options && options.timeoutMs;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 600000;
}

function mergeRequestHeaders(base, extra) {
  const headers = { ...base };
  if (!extra || typeof extra !== "object") return headers;
  const protectedHeaders = new Set([
    "x-dsh-auth-token",
    "x-client-bundle-id",
    "x-client-platform",
    "x-client-version",
    "x-client-locale",
    "x-client-timezone-offset",
  ]);
  for (const [rawKey, rawValue] of Object.entries(extra)) {
    const key = String(rawKey || "").trim();
    if (!key) continue;
    const lower = key.toLowerCase();
    if (protectedHeaders.has(lower)) continue;
    if (typeof rawValue === "string") {
      headers[key] = rawValue;
    } else if (rawValue === null) {
      delete headers[key];
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === lower) delete headers[existing];
      }
    }
  }
  return headers;
}

function resolveMaxTokens(model, options) {
  const requested = options && options.maxTokens;
  if (typeof requested === "number" && Number.isFinite(requested) && requested > 0) {
    return Math.floor(requested);
  }
  return model.maxTokens;
}

function serverWebTools(model) {
  // DeepSeek Web Tools 文档指定使用 deepseek-flash；其他模型不注入。
  if (!model || model.id !== "deepseek-flash") return [];
  return [
    { type: "deepseek_web_search", name: "deepseek_web_search" },
    { type: "deepseek_read_url", name: "deepseek_read_url" },
  ];
}

function extractTextContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => block && block.type === "text" && typeof block.text === "string" ? block.text : "")
    .join("");
}

function findPrimarySystemMessage(source) {
  for (const message of Array.isArray(source && source.messages) ? source.messages : []) {
    if (!message || message.role !== "system") continue;
    if (extractTextContent(message.content)) return message;
  }
  return null;
}

function collectSystemPrompt(source) {
  const parts = [];
  const add = (text) => {
    if (typeof text !== "string" || !text) return;
    if (!parts.includes(text)) parts.push(text);
  };
  if (source && typeof source.systemPrompt === "string") add(source.systemPrompt);
  const primary = findPrimarySystemMessage(source);
  if (primary) add(extractTextContent(primary.content));
  return parts.join("\n\n");
}

/**
 * 中间 system 消息的处理模式：模型声明 systemPromptUpdate="in-history" 才写进消息历史，
 * 其余为 leading-only（并入顶层 system）。模型对象缺字段时按 model.id 兜底，
 * 与 manifest 里的声明一致（deepseek-flash 支持 in-history，其余模型只认 leading）。
 */
function resolveSystemPromptUpdateMode(model) {
  const declared = model && typeof model.systemPromptUpdate === "string" ? model.systemPromptUpdate : "";
  if (declared === "in-history") return "in-history";
  if (declared === "leading-only") return "leading-only";
  if (!declared && model && model.id === "deepseek-flash") return "in-history";
  return "leading-only";
}

function collectHostTools(source) {
  const direct = Array.isArray(source && source.tools) ? source.tools : [];
  if (direct.length > 0) return direct;
  // 宿主把当前工具集放在 system 消息的 toolsAdded 里；1.6.73 的 App provider
  // 上下文可能不带顶层 tools，这时从同样的位置取回来。
  const tools = [];
  const seen = new Set();
  for (const message of Array.isArray(source && source.messages) ? source.messages : []) {
    if (!message || message.role !== "system" || !Array.isArray(message.toolsAdded)) continue;
    for (const tool of message.toolsAdded) {
      const name = tool && typeof tool.name === "string" ? tool.name.trim() : "";
      if (!name || seen.has(name)) continue;
      seen.add(name);
      tools.push({
        name,
        description: typeof tool.description === "string" ? tool.description : "",
        parameters: tool.parameters && typeof tool.parameters === "object"
          ? tool.parameters
          : { type: "object", properties: {} },
        ...(tool.defer_loading === true || tool.deferLoading === true ? { defer_loading: true } : {}),
      });
    }
  }
  return tools;
}

async function buildRequestBody(model, context, options) {
  const source = context && typeof context === "object" ? context : {};
  const messages = [];
  const isToolResultUserMessage = (message) =>
    message &&
    message.role === "user" &&
    Array.isArray(message.content) &&
    message.content.some((block) => block && block.type === "tool_result");
  const appendWireMessage = (wire) => {
    const last = messages[messages.length - 1];
    // 同一 assistant 消息里的多个 tool_use，宿主会拆成多条 toolResult 消息；
    // Anthropic 要求所有对应 tool_result 位于紧随其后的同一条 user 消息。
    if (isToolResultUserMessage(wire) && isToolResultUserMessage(last)) {
      last.content.push(...wire.content);
      return;
    }
    messages.push(wire);
  };
  const primarySystem = findPrimarySystemMessage(source);
  const systemMode = resolveSystemPromptUpdateMode(model);
  const leadingSystemParts = [];
  for (const message of Array.isArray(source.messages) ? source.messages : []) {
    if (message === primarySystem) continue;
    if (message && message.role === "system") {
      const text = extractTextContent(message.content);
      if (!text) continue;
      if (systemMode === "in-history") {
        // DSH 形状：in-history 的 system 块保持位置，content 用文本块数组而不是裸字符串。
        messages.push({ role: "system", content: [{ type: "text", text }] });
      } else {
        leadingSystemParts.push(text);
      }
      continue;
    }
    for (const wire of toWireMessages(message)) appendWireMessage(wire);
  }

  const body = {
    model: model.id,
    stream: true,
    messages,
    max_tokens: resolveMaxTokens(model, options),
  };

  const systemParts = [];
  const addSystemPart = (text) => {
    if (typeof text !== "string" || !text) return;
    if (!systemParts.includes(text)) systemParts.push(text);
  };
  addSystemPart(collectSystemPrompt(source));
  for (const text of leadingSystemParts) addSystemPart(text);
  const systemPrompt = systemParts.join("\n\n");
  if (systemPrompt) {
    body.system = systemPrompt;
  }

  const effort = resolveEffort(options);
  body.thinking = { type: effort === "off" ? "disabled" : "enabled" };
  if (effort !== "off") body.output_config = { effort };

  if (options && typeof options.temperature === "number" && Number.isFinite(options.temperature)) {
    body.temperature = options.temperature;
  }
  const topP = options && typeof options.topP === "number" ? options.topP : options && typeof options.top_p === "number" ? options.top_p : undefined;
  if (typeof topP === "number" && Number.isFinite(topP)) body.top_p = topP;
  const topK = options && typeof options.topK === "number" ? options.topK : options && typeof options.top_k === "number" ? options.top_k : undefined;
  if (typeof topK === "number" && Number.isFinite(topK)) body.top_k = topK;
  const stopSequences = options && (options.stopSequences ?? options.stop_sequences ?? options.stop);
  if (Array.isArray(stopSequences)) {
    const stops = stopSequences.filter((item) => typeof item === "string" && item.length > 0).slice(0, 16);
    if (stops.length) body.stop_sequences = stops;
  }
  const sampling = options && options.samplingParams;
  if (sampling && typeof sampling === "object") {
    const samplingPairs = [
      ["temperature", "temperature"],
      ["topP", "top_p"],
      ["top_p", "top_p"],
      ["topK", "top_k"],
      ["top_k", "top_k"],
    ];
    for (const [sourceKey, targetKey] of samplingPairs) {
      const value = sampling[sourceKey];
      if (body[targetKey] === undefined && typeof value === "number" && Number.isFinite(value)) {
        body[targetKey] = value;
      }
    }
    const samplingStops = sampling.stopSequences ?? sampling.stop_sequences ?? sampling.stop;
    if (!body.stop_sequences && Array.isArray(samplingStops)) {
      const stops = samplingStops.filter((item) => typeof item === "string" && item.length > 0).slice(0, 16);
      if (stops.length) body.stop_sequences = stops;
    }
  }
  if (options && options.metadata && typeof options.metadata === "object" && typeof options.metadata.user_id === "string" && options.metadata.user_id.trim()) {
    body.metadata = { user_id: options.metadata.user_id.trim() };
  }

  const rawTools = collectHostTools(source);
  const clientTools = rawTools
    .filter((tool) => tool && typeof tool.name === "string" && tool.name.trim())
    .map((tool) => ({
      name: tool.name.trim(),
      description: typeof tool.description === "string" ? tool.description : "",
      input_schema: tool.parameters && typeof tool.parameters === "object"
        ? tool.parameters
        : tool.input_schema && typeof tool.input_schema === "object"
          ? tool.input_schema
          : { type: "object", properties: {} },
      ...(tool.defer_loading === true || tool.deferLoading === true ? { defer_loading: true } : {}),
    }));

  // 上游约束：deepseek_web_search 与客户端工具共存时要求 thinking 开启；
  // 关闭 thinking 且还有其他客户端工具时跳过服务端搜索，避免上游 400。
  const webTools = serverWebTools(model).filter((tool) => {
    if (tool.type !== "deepseek_web_search") return true;
    if (effort !== "off" || clientTools.length === 0) return true;
    log("webSearch skipped: client tools require thinking mode");
    return false;
  });

  const allTools = [...clientTools, ...webTools];
  if (allTools.length) body.tools = allTools;
  const toolChoice = mapToolChoice(options && options.toolChoice);
  if (toolChoice && allTools.length) {
    if (toolChoice.type !== "tool" || allTools.some((tool) => tool.name === toolChoice.name)) {
      body.tool_choice = toolChoice;
    }
  }

  return body;
}

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

async function* sseLines(res) {
  const body = res && res.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let cut = buffer.indexOf("\n");
        while (cut >= 0) {
          const line = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 1);
          yield line.endsWith("\r") ? line.slice(0, -1) : line;
          cut = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      if (buffer) yield buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
    } finally {
      if (typeof reader.releaseLock === "function") reader.releaseLock();
    }
    return;
  }
  // 宿主目前把 ctx.network.fetch 整体缓冲；没有流时退回整段文本。
  const text = typeof res.text === "function" ? await res.text() : "";
  for (const raw of text.split("\n")) {
    yield raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  }
}

const STOP_REASONS = {
  end_turn: "stop",
  stop_sequence: "stop",
  max_tokens: "length",
  tool_use: "toolUse",
  pause_turn: "stop",
};

function parseToolArguments(raw, toolName) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_badJson) {
    throw new Error(
      "DeepSeek 工具 " + (toolName || "(unknown)") + " 的参数不是合法 JSON：" + sanitize(text)
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "DeepSeek 工具 " + (toolName || "(unknown)") + " 的参数不是 JSON 对象：" + sanitize(text)
    );
  }
  return parsed;
}

function hasToolCall(content) {
  for (const block of content) {
    if (block && block.type === "toolCall") return true;
  }
  return false;
}

function addTraceStep(trace, kind, text) {
  const value = typeof text === "string" ? text.trim() : "";
  if (!value) return null;
  if (trace.steps.some((step) => step.kind === kind && step.text === value)) return null;
  const step = { kind, text: value };
  if (trace.steps.length < 32) trace.steps.push(step);
  return step;
}

function formatTraceStep(step) {
  const text = String(step.text || "").replace(/[\r\n`]/g, " ").slice(0, 220);
  if (step.kind === "search") return "搜索：" + text;
  if (step.kind === "open") return "打开页面：" + text;
  if (step.kind === "read") return "读取链接：" + text;
  if (step.kind === "search_results") return "搜索返回：" + text;
  if (step.kind === "fetch_result") return "页面读取：" + text;
  return text;
}

function finalizeContent(content) {
  const out = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") {
      if (typeof block.text === "string" && block.text) out.push({ type: "text", text: block.text });
      continue;
    }
    if (block.type === "thinking") {
      const keep = (typeof block.thinking === "string" && block.thinking) || block.redacted === true;
      if (!keep) continue;
      const copy = { type: "thinking", thinking: typeof block.thinking === "string" ? block.thinking : "" };
      if (typeof block.thinkingSignature === "string" && block.thinkingSignature) {
        copy.thinkingSignature = block.thinkingSignature;
      }
      if (block.redacted === true) copy.redacted = true;
      out.push(copy);
      continue;
    }
    if (block.type === "toolCall") {
      if (typeof block.id === "string" && block.id && typeof block.name === "string" && block.name) {
        out.push({
          type: "toolCall",
          id: block.id,
          name: block.name,
          arguments: block.arguments && typeof block.arguments === "object" ? block.arguments : {},
        });
      }
    }
  }
  return out;
}

function streamImpl(model, context, options) {
  // 普通函数（非 generator）：这个 log 在**调用当下同步执行**，用于区分
  // “RPC 没落到我们身上”和“返回的 AsyncIterable 过不了序列化”。
  log("streamImpl called (sync) model=" + String(model && model.id));
  return (async function* () {
    try {
      log("streamImpl entered (gen) model=" + String(model && model.id));
      yield* streamInner(model, context, options);
    } catch (error) {
      log("stream failed: " + describeError(error));
      throw error;
    }
  })();
}

async function* streamInner(model, context, options) {
  const stored = await hostCtx.storage.global.get(CREDENTIAL_KEY);
  const access = stored && typeof stored.access === "string" ? stored.access : "";
  if (!access) {
    throw new Error("尚未登录 DeepSeek 帐号：请先在「设置 → 模型」里完成登录。");
  }
  const lastSourceMessage = Array.isArray(context && context.messages) && context.messages.length > 0
    ? context.messages[context.messages.length - 1]
    : null;
  const sourceSystemPrompt = collectSystemPrompt(context);
  const hostTools = collectHostTools(context);
  const sourceRoles = Array.isArray(context && context.messages)
    ? context.messages.map((m) => {
        const role = m && typeof m.role === "string" ? m.role : "?";
        const content = m && typeof m.content === "string"
          ? m.content
          : Array.isArray(m && m.content)
            ? m.content.map((b) => b && typeof b.text === "string" ? b.text : "").join("")
            : "";
        return role + ":" + content.length;
      }).join(",")
    : "";
  log(
    "stream start model=" + model.id + " provider=" + String(model.provider) +
    " baseUrl=" + String(model.baseUrl) +
    " msgs=" + (context && Array.isArray(context.messages) ? context.messages.length : -1) +
    " tools=" + hostTools.length +
    " ctxTools=" + (context && Array.isArray(context.tools) ? context.tools.length : 0) +
    " ctxKeys=" + (context && typeof context === "object" ? Object.keys(context).join("|") : "") +
    " optKeys=" + (options && typeof options === "object" ? Object.keys(options).join("|") : "") +
    " sysChars=" + sourceSystemPrompt.length +
    " sysTime=" + (sourceSystemPrompt.includes("Session started at") ? "1" : "0") +
    " roles=" + sourceRoles +
    " lastUserTs=" + String(lastSourceMessage && lastSourceMessage.timestamp)
  );

  let body = await buildRequestBody(model, context, options);
  if (options && typeof options.onPayload === "function") {
    const replaced = await options.onPayload(body, model);
    if (replaced !== undefined) body = replaced;
  }

  const res = await hostCtx.network.fetch(model.baseUrl + "/v1/messages", {
    method: "POST",
    headers: mergeRequestHeaders(
      {
        "content-type": "application/json",
        "accept": "text/event-stream",
        ...clientIdentityHeaders({ version: appVersion() }),
        "anthropic-version": "2023-06-01",
        "x-dsh-auth-token": access,
      },
      options && options.headers
    ),
    body: JSON.stringify(body),
    signal: usableSignal(options ? options.signal : undefined),
    timeoutMs: resolveTimeoutMs(options),
  });

  log("upstream HTTP " + res.status + " model=" + model.id);

  if (options && typeof options.onResponse === "function") {
    const responseHeaders = {};
    try {
      if (res.headers && typeof res.headers.forEach === "function") {
        res.headers.forEach((value, key) => {
          responseHeaders[key] = value;
        });
      } else if (res.headers && typeof res.headers === "object") {
        for (const [key, value] of Object.entries(res.headers)) {
          if (typeof value === "string") responseHeaders[key] = value;
        }
      }
    } catch (_headersUnreadable) {}
    await options.onResponse({ status: res.status, headers: responseHeaders }, model);
  }

  if (!res.ok) {
    if (res.status === 401) {
      // 401 是帐号令牌失效的唯一可靠信号；清掉本地 grant，下一次请求不再拿旧 token 撞上游。
      // 上游 401 的响应体可能回显凭据片段，因此只给固定文案，不回显正文。
      await invalidateStoredCredential("upstream_401", access);
      try {
        await res.body?.cancel?.();
      } catch (_unreadable) {}
      throw new Error(
        "DeepSeek 帐号登录已失效（HTTP 401）：请在「设置 → 模型」里重新登录 DeepSeek 帐号。"
      );
    }
    if (res.status === 403) {
      // 403 是请求被拒绝，不等于登录失效；保留 grant，避免用户被误登出。
      throw new Error("DeepSeek Messages 请求被拒绝（HTTP 403）。");
    }
    let detail = "";
    try {
      detail = sanitize(await res.text());
    } catch (_unreadable) {
      detail = "";
    }
    throw new Error(
      "DeepSeek Messages 请求失败（HTTP " + res.status + "）。" + (detail ? " " + detail : "")
    );
  }

  const startedAt = Date.now();
  const content = [];
  const blockIndexes = new Map();
  const trace = { steps: [] };
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  const toolJson = new Map();
  const initialInputs = new Map();
  let stopReason = "stop";
  let eventName = "";
  let dataLines = [];
  let started = false;
  let sawMessageStop = false;

  const makeUsage = () => ({
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });

  const makePartial = (reason) => ({
    role: "assistant",
    content: content.filter((block) => block && typeof block === "object").map((block) => Object.assign({}, block)),
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: makeUsage(),
    stopReason: reason || "stop",
    timestamp: startedAt,
  });

  const appendTraceStep = (line) => {
    if (!line) return [];
    const index = content.length;
    content.push({ type: "thinking", thinking: "", thinkingSignature: SERVER_TRACE_SIGNATURE });
    const startPartial = makePartial("stop");
    const block = content[index];
    block.thinking = line;
    const donePartial = makePartial("stop");
    return [
      { type: "thinking_start", contentIndex: index, partial: startPartial },
      { type: "thinking_delta", contentIndex: index, delta: line, partial: donePartial },
      { type: "thinking_end", contentIndex: index, content: line, partial: donePartial },
    ];
  };
  const recordTraceStepEvents = (kind, text) => {
    const step = addTraceStep(trace, kind, text);
    return step ? appendTraceStep(formatTraceStep(step)) : [];
  };

  const applyUsage = (raw) => {
    if (!raw || typeof raw !== "object") return;
    if (typeof raw.input_tokens === "number" && Number.isFinite(raw.input_tokens)) {
      usage.input = raw.input_tokens;
    }
    if (typeof raw.output_tokens === "number" && Number.isFinite(raw.output_tokens)) {
      usage.output = raw.output_tokens;
    }
    if (typeof raw.cache_read_input_tokens === "number" && Number.isFinite(raw.cache_read_input_tokens)) {
      usage.cacheRead = raw.cache_read_input_tokens;
    }
    if (typeof raw.cache_creation_input_tokens === "number" && Number.isFinite(raw.cache_creation_input_tokens)) {
      usage.cacheWrite = raw.cache_creation_input_tokens;
    }
    usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  };

  for await (const line of sseLines(res)) {
    throwIfAborted(options ? options.signal : null);

    if (line === "") {
      if (!dataLines.length) {
        eventName = "";
        continue;
      }
      const payload = dataLines.join("\n");
      const name = eventName;
      dataLines = [];
      eventName = "";
      if (payload === "[DONE]") continue;

      let event = null;
      try {
        event = JSON.parse(payload);
      } catch (_badJson) {
        event = null;
      }
      if (!event || typeof event !== "object") continue;

      const type = typeof event.type === "string" ? event.type : name;
      if (type === "error" || name === "error" || (event.error && typeof event.error === "object")) {
        const message =
          event.error && typeof event.error.message === "string"
            ? sanitize(event.error.message)
            : "上游返回 error 事件";
        throw new Error("DeepSeek Messages 流中断：" + message);
      }
      if (type === "ping") continue;

      if (type === "message_start") {
        applyUsage(event.message && event.message.usage);
        started = true;
        yield { type: "start", partial: makePartial("stop") };
        continue;
      }

      if (type === "content_block_start") {
        const upstreamIndex = event.index;
        const block = event.content_block || {};
        if (typeof upstreamIndex !== "number" || upstreamIndex < 0) continue;
        if (block.type === "server_tool_use") {
          const input = block.input && typeof block.input === "object" ? block.input : {};
          const action = typeof input.action === "string" ? input.action : "";
          if (action === "search" && Array.isArray(input.queries)) {
            for (const query of input.queries) {
              for (const traceEvent of recordTraceStepEvents("search", query)) yield traceEvent;
            }
          } else if (action === "open_page" && typeof input.url === "string") {
            for (const traceEvent of recordTraceStepEvents("open", input.url)) yield traceEvent;
          } else if (action === "read_link" && typeof input.url === "string") {
            for (const traceEvent of recordTraceStepEvents("read", input.url)) yield traceEvent;
          }
        } else if (block.type === "web_search_tool_result") {
          const items = Array.isArray(block.content) ? block.content : [];
          let count = 0;
          for (const item of items) {
            if (item && typeof item === "object" && item.type === "web_search_result") count += 1;
          }
          if (count > 0) {
            for (const traceEvent of recordTraceStepEvents("search_results", count + " 条结果")) yield traceEvent;
          }
        } else if (block.type === "web_fetch_tool_result") {
          const contentValue = block.content;
          const items = Array.isArray(contentValue) ? contentValue : contentValue ? [contentValue] : [];
          for (const item of items) {
            if (item && typeof item === "object" && item.type === "web_fetch_result") {
              const title = item.content && typeof item.content === "object" ? item.content.title : item.title;
              const label = typeof title === "string" && title.trim() ? title : item.url;
              for (const traceEvent of recordTraceStepEvents("fetch_result", label)) yield traceEvent;
            }
          }
        }
        // 上游会把 server_tool_use / web_*_tool_result 也编进 content block 下标；
        // 宿主只接受连续的 text / thinking / toolCall 块，所以这里把上游下标映射到
        // 本 App 的紧凑下标，partial 与事件 contentIndex 都只用紧凑下标，避免稀疏数组被
        // JSON 序列化成 null 后触发宿主流事件校验失败。
        const index = content.length;
        if (block.type === "text") {
          content.push({ type: "text", text: typeof block.text === "string" ? block.text : "" });
          blockIndexes.set(upstreamIndex, index);
        } else if (block.type === "thinking" || block.type === "redacted_thinking") {
          content.push({
            type: "thinking",
            thinking: typeof block.thinking === "string" ? block.thinking : "",
            ...(typeof block.signature === "string" ? { thinkingSignature: block.signature } : {}),
            ...(block.type === "redacted_thinking" ? { redacted: true } : {}),
          });
          blockIndexes.set(upstreamIndex, index);
        } else if (block.type === "tool_use") {
          content.push({
            type: "toolCall",
            id: typeof block.id === "string" ? block.id : "",
            name: typeof block.name === "string" ? block.name : "",
            arguments: {},
          });
          blockIndexes.set(upstreamIndex, index);
          toolJson.set(index, "");
          if (block.input && typeof block.input === "object" && !Array.isArray(block.input)) {
            initialInputs.set(index, block.input);
          }
        }
        continue;
      }

      if (type === "content_block_delta") {
        const upstreamIndex = event.index;
        const delta = event.delta || {};
        const index = typeof upstreamIndex === "number" ? blockIndexes.get(upstreamIndex) : undefined;
        const block = typeof index === "number" ? content[index] : null;
        if (!block) continue;
        if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
          block.text = (typeof block.text === "string" ? block.text : "") + delta.text;
          yield { type: "text_delta", contentIndex: index, delta: delta.text, partial: makePartial("stop") };
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
          block.thinking = (typeof block.thinking === "string" ? block.thinking : "") + delta.thinking;
          yield {
            type: "thinking_delta",
            contentIndex: index,
            delta: delta.thinking,
            partial: makePartial("stop"),
          };
        } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
          block.thinkingSignature = (typeof block.thinkingSignature === "string" ? block.thinkingSignature : "") + delta.signature;
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          toolJson.set(index, (toolJson.get(index) || "") + delta.partial_json);
        }
        continue;
      }

      if (type === "content_block_stop") {
        const upstreamIndex = event.index;
        const index = typeof upstreamIndex === "number" ? blockIndexes.get(upstreamIndex) : undefined;
        const block = typeof index === "number" ? content[index] : null;
        if (block && block.type === "toolCall") {
          const rawJson = toolJson.get(index) || "";
          block.arguments = rawJson.trim()
            ? parseToolArguments(rawJson, block.name)
            : initialInputs.get(index) || {};
          toolJson.delete(index);
          initialInputs.delete(index);
          yield {
            type: "toolcall_end",
            contentIndex: index,
            toolCall: {
              type: "toolCall",
              id: block.id,
              name: block.name,
              arguments: block.arguments,
            },
            partial: makePartial("stop"),
          };
        }
        if (typeof index === "number") blockIndexes.delete(upstreamIndex);
        continue;
      }

      if (type === "message_delta") {
        const delta = event.delta || {};
        if (typeof delta.stop_reason === "string") {
          if (delta.stop_reason === "refusal") {
            const details = event.stop_details || delta.stop_details || null;
            const explanation = details && typeof details.explanation === "string"
              ? sanitize(details.explanation)
              : "";
            throw new Error(
              "DeepSeek 模型拒绝了该请求（stop_reason=refusal）" +
                (explanation ? "：" + explanation : "。")
            );
          }
          if (!Object.prototype.hasOwnProperty.call(STOP_REASONS, delta.stop_reason)) {
            throw new Error("DeepSeek Messages 返回了未知的 stop_reason：" + sanitize(delta.stop_reason));
          }
          stopReason = STOP_REASONS[delta.stop_reason];
        }
        applyUsage(event.usage);
        continue;
      }

      if (type === "message_stop") {
        sawMessageStop = true;
        continue;
      }

      // message_stop 只是收尾信号，真正的事件在循环结束后统一发。
      continue;
    }

    if (line.startsWith(":")) continue; // SSE 注释 / keep-alive
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("data:")) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      continue;
    }
  }

  if (!started) {
    yield { type: "start", partial: makePartial("stop") };
  }
  if (!sawMessageStop) {
    throw new Error("DeepSeek Messages 流提前结束：未收到 message_stop。");
  }

  const blocks = finalizeContent(content);
  const reason = hasToolCall(blocks) && stopReason === "stop" ? "toolUse" : stopReason;
  const message = {
    role: "assistant",
    content: blocks,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: makeUsage(),
    stopReason: reason,
    timestamp: startedAt,
  };
  const textChars = blocks.reduce(
    (n, block) => n + (block && block.type === "text" ? String(block.text || "").length : 0),
    0
  );
  log("stream done reason=" + reason + " blocks=" + blocks.length + " textChars=" + textChars);
  yield { type: "done", reason, message };
}

// ---------------------------------------------------------------------------
// 媒体能力：DeepSeek TTS / ASR
// ---------------------------------------------------------------------------

async function getAccountAccess() {
  const stored = await hostCtx.storage.global.get(CREDENTIAL_KEY);
  const access = stored && typeof stored.access === "string" ? stored.access : "";
  if (!access) {
    throw new Error("DeepSeek 帐号登录已失效或尚未登录：请在「设置 → 模型」里重新登录。");
  }
  return access;
}

async function mediaHttpError(service, res, rawBody, access) {
  // 非 2xx 时不把响应体白白挂在那里：能取消就取消，取消失败也忽略，避免连接悬着不释放。
  const releaseBody = async () => {
    try {
      await res.body?.cancel?.();
    } catch (_unreadable) {}
  };
  if (res.status === 401) {
    await invalidateStoredCredential("media_401", access);
    await releaseBody();
    return new Error(
      "DeepSeek 帐号登录已失效（HTTP 401）：请在「设置 → 模型」里重新登录 DeepSeek 帐号。"
    );
  }
  let raw = rawBody;
  if (raw === undefined) {
    try {
      raw = await res.text();
    } catch (_unreadable) {
      raw = "";
    }
  }
  // rawBody 由调用方传入（已读过）时响应体未消费；读失败时也可能残留未消费部分，统一再尝试释放。
  await releaseBody();
  let detail = "";
  if (raw) {
    const text = String(raw);
    try {
      const parsed = JSON.parse(text);
      detail =
        parsed && parsed.error && typeof parsed.error.message === "string"
          ? parsed.error.message
          : parsed && typeof parsed.message === "string"
            ? parsed.message
            : text;
    } catch (_notJson) {
      detail = text;
    }
  }
  detail = sanitize(detail).slice(0, 240);
  return new Error(`${service} 请求失败（HTTP ${res.status}）${detail ? "：" + detail : ""}`);
}

function readSpeechParams(params) {
  const p = params && typeof params === "object" ? params : {};
  const rawText = typeof p.text === "string" ? p.text : typeof p.prompt === "string" ? p.prompt : "";
  const text = rawText.trim();
  if (!text) throw new Error("DeepSeek TTS 需要非空文本。");
  const speed = p.speed === undefined ? 1 : p.speed;
  if (typeof speed !== "number" || !Number.isFinite(speed) || speed !== 1) {
    throw new Error("DeepSeek TTS 不支持变速（speed 必须为 1）。");
  }
  const format = typeof p.format === "string" && p.format.trim() ? p.format.trim() : "wav";
  if (!TTS_FORMATS.includes(format)) {
    throw new Error(`DeepSeek TTS 不支持格式 "${format}"（仅 wav / pcm）。`);
  }
  const voice = typeof p.voice === "string" && p.voice.trim() ? p.voice.trim() : "stella";
  return { text, format, voice };
}

async function requestTtsAudio({ text, voice, format, signal, service }) {
  const access = await getAccountAccess();
  let res;
  try {
    res = await hostCtx.network.fetch(TTS_ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "audio/wav, audio/pcm, application/json",
        ...clientIdentityHeaders({ version: appVersion() }),
        "x-dsh-auth-token": access,
      },
      body: JSON.stringify({
        text,
        voice_id: voice,
        format,
        filter_markdown: true,
      }),
      signal,
      timeoutMs: 600000,
    });
  } catch (error) {
    if (signal && signal.aborted) throw abortError(signal);
    throw error;
  }
  if (!res.ok) throw await mediaHttpError(service, res, undefined, access);
  const contentType = String(res.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("application/json") || contentType.startsWith("text/")) {
    let raw = "";
    try {
      raw = await res.text();
    } catch (_unreadable) {}
    let detail = raw;
    try {
      const parsed = JSON.parse(raw);
      detail = parsed?.error?.message || parsed?.message || raw;
    } catch (_notJson) {}
    detail = sanitize(detail).slice(0, 240);
    throw new Error(
      `${service} 返回了非音频响应（${contentType || "unknown"}）${detail ? "：" + detail : ""}`
    );
  }
  return res;
}

function validateTtsHead(format, head) {
  if (format !== "wav") return;
  if (
    head.length < 12 ||
    head.toString("ascii", 0, 4) !== "RIFF" ||
    head.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new Error("DeepSeek TTS 返回的 WAV 音频头无效。");
  }
}

async function writeTtsFile(res, generatedDir, format, signal) {
  mkdirSync(generatedDir, { recursive: true });
  const name = "speech-" + randomUUID() + "." + format;
  const tempPath = join(generatedDir, name + ".part");
  const finalPath = join(generatedDir, name);
  let handle = null;
  let total = 0;
  let head = Buffer.alloc(0);
  const append = async (buf) => {
    if (head.length < 12) head = Buffer.concat([head, buf.subarray(0, 12 - head.length)]);
    await handle.write(buf);
    total += buf.byteLength;
  };
  try {
    handle = await openFile(tempPath, "w");
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      try {
        for (;;) {
          throwIfAborted(signal);
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            await append(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          }
        }
      } finally {
        try {
          await reader.cancel();
        } catch (_cancelFailed) {}
        try {
          reader.releaseLock();
        } catch (_alreadyReleased) {}
      }
    } else if (typeof res.arrayBuffer === "function") {
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.byteLength > 0) await append(bytes);
    }
    throwIfAborted(signal);
    if (total <= 0) throw new Error("DeepSeek TTS 返回了空音频。");
    validateTtsHead(format, head);
    await handle.close();
    handle = null;
    await renameFile(tempPath, finalPath);
    log("tts wrote file=" + name + " bytes=" + total);
    return name;
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch (_closeFailed) {}
    }
    try {
      await rmFile(tempPath, { force: true });
    } catch (_cleanupFailed) {}
    throw error;
  }
}

async function submitTtsSpeech(params, ctx) {
  const { text, format, voice } = readSpeechParams(params);
  const c = ctx && typeof ctx === "object" ? ctx : {};
  const generatedDir = typeof c.generatedDir === "string" && c.generatedDir ? c.generatedDir : "";
  if (!generatedDir) throw new Error("DeepSeek TTS 需要宿主提供 generatedDir。");
  const rawSignal = c.attempt?.signal || c.requestControl?.signal;
  if (rawSignal && typeof rawSignal.aborted === "boolean" && rawSignal.aborted) {
    throw abortError(rawSignal);
  }
  const signal = usableSignal(rawSignal);
  throwIfAborted(signal);
  const res = await requestTtsAudio({ text, voice, format, signal, service: "DeepSeek TTS" });
  const filename = await writeTtsFile(res, generatedDir, format, signal);
  const taskId =
    typeof c.attempt?.taskId === "string"
      ? c.attempt.taskId
      : typeof c.taskId === "string"
        ? c.taskId
        : "";
  log("tts submit done file=" + filename);
  return { taskId, files: [filename] };
}

async function* synthesizeTtsStream(params, ctx) {
  const { text, format, voice } = readSpeechParams(params);
  const c = ctx && typeof ctx === "object" ? ctx : {};
  const rawSignal = c.signal || c.attempt?.signal;
  if (rawSignal && typeof rawSignal.aborted === "boolean" && rawSignal.aborted) {
    throw abortError(rawSignal);
  }
  const signal = usableSignal(rawSignal);
  throwIfAborted(signal);
  const res = await requestTtsAudio({ text, voice, format, signal, service: "DeepSeek TTS" });
  const requestId = randomUUID();
  let total = 0;
  let started = false;
  let head = Buffer.alloc(0);
  const startEvent = () => ({
    type: "start",
    format,
    ...(format === "pcm" ? { sampleRate: 24000, channels: 1 } : {}),
  });
  const rememberHead = (buf) => {
    if (head.length < 12) head = Buffer.concat([head, buf.subarray(0, 12 - head.length)]);
  };
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    try {
      for (;;) {
        throwIfAborted(signal);
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (total + buf.byteLength > TTS_STREAM_MAX_BYTES) {
          throw new Error("DeepSeek TTS 流式音频超过 50 MiB 上限。");
        }
        rememberHead(buf);
        if (!started) {
          started = true;
          yield startEvent();
        }
        total += buf.byteLength;
        for (let offset = 0; offset < buf.byteLength; offset += TTS_STREAM_CHUNK_BYTES) {
          const length = Math.min(TTS_STREAM_CHUNK_BYTES, buf.byteLength - offset);
          yield {
            type: "audio",
            chunk: new Uint8Array(buf.buffer, buf.byteOffset + offset, length),
          };
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch (_cancelFailed) {}
      try {
        reader.releaseLock();
      } catch (_alreadyReleased) {}
    }
  } else if (typeof res.arrayBuffer === "function") {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > 0) {
      if (buf.byteLength > TTS_STREAM_MAX_BYTES) {
        throw new Error("DeepSeek TTS 流式音频超过 50 MiB 上限。");
      }
      rememberHead(buf);
      started = true;
      yield startEvent();
      total += buf.byteLength;
      for (let offset = 0; offset < buf.byteLength; offset += TTS_STREAM_CHUNK_BYTES) {
        const length = Math.min(TTS_STREAM_CHUNK_BYTES, buf.byteLength - offset);
        yield {
          type: "audio",
          chunk: new Uint8Array(buf.buffer, buf.byteOffset + offset, length),
        };
      }
    }
  }
  if (total <= 0) throw new Error("DeepSeek TTS 返回了空音频。");
  validateTtsHead(format, head);
  if (!started) yield startEvent();
  yield { type: "done", requestId, usage: null };
}

function detectAsrAudio(bytes) {
  if (
    bytes.byteLength >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WAVE"
  ) {
    let offset = 12;
    let foundFmt = false;
    while (offset + 8 <= bytes.byteLength) {
      const id = bytes.toString("ascii", offset, offset + 4);
      const size = bytes.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      if (id === "fmt ") {
        if (size < 16 || dataStart + 16 > bytes.byteLength) {
          throw new Error("DeepSeek ASR 收到的 WAV fmt 头不完整。");
        }
        const audioFormat = bytes.readUInt16LE(dataStart);
        const bitsPerSample = bytes.readUInt16LE(dataStart + 14);
        if (audioFormat !== 1 || bitsPerSample !== 16) {
          throw new Error("DeepSeek ASR 只支持 16-bit PCM WAV 或 Ogg Opus 音频。");
        }
        foundFmt = true;
        break;
      }
      const next = dataStart + size + (size % 2);
      if (next <= offset || next > bytes.byteLength) break;
      offset = next;
    }
    if (!foundFmt) throw new Error("DeepSeek ASR 收到的 WAV 缺少 fmt 块。");
    return { filename: "audio.wav", mime: "audio/wav" };
  }
  if (bytes.byteLength >= 4 && bytes.toString("ascii", 0, 4) === "OggS") {
    const window = bytes.subarray(0, Math.min(bytes.byteLength, 64 * 1024));
    if (window.indexOf("OpusHead") < 0) {
      throw new Error("DeepSeek ASR 只支持 16-bit PCM WAV 或 Ogg Opus 音频。");
    }
    return { filename: "audio.ogg", mime: "audio/ogg" };
  }
  throw new Error("DeepSeek ASR 只支持 16-bit PCM WAV 或 Ogg Opus 音频。");
}

async function transcribeAccountAudio(params) {
  const p = params && typeof params === "object" ? params : {};
  const filePath = p.file?.realPath || p.file?.filePath;
  if (!filePath || typeof filePath !== "string") {
    throw new Error("DeepSeek ASR 缺少音频文件路径。");
  }
  const stat = statSync(filePath);
  if (!stat.isFile() || stat.size <= 0) throw new Error("DeepSeek ASR 音频文件为空。");
  if (stat.size > ASR_MAX_BYTES) {
    throw new Error("DeepSeek ASR 音频超过 8 MiB 上限。");
  }
  const access = await getAccountAccess();
  const bytes = readFileSync(filePath);
  if (bytes.byteLength > ASR_MAX_BYTES) {
    throw new Error("DeepSeek ASR 音频超过 8 MiB 上限。");
  }
  const audio = detectAsrAudio(bytes);
  const boundary = "----hdsa" + randomUUID().replace(/-/g, "");
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${audio.filename}"\r\nContent-Type: ${audio.mime}\r\n\r\n`,
    "utf8"
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  const body = Buffer.concat([head, bytes, tail]);
  let res;
  try {
    res = await hostCtx.network.fetch(ASR_ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "multipart/form-data; boundary=" + boundary,
        accept: "application/json",
        ...clientIdentityHeaders({ version: appVersion() }),
        "x-dsh-auth-token": access,
      },
      body,
      timeoutMs: 600000,
    });
  } catch (error) {
    throw error;
  }
  const raw = await res.text();
  if (!res.ok) throw await mediaHttpError("DeepSeek ASR", res, raw, access);
  let data;
  try {
    data = JSON.parse(raw);
  } catch (_notJson) {
    throw new Error("DeepSeek ASR 返回了无法解析的响应。");
  }
  if (!data || typeof data.text !== "string") {
    throw new Error("DeepSeek ASR 响应缺少 text 字段。");
  }
  const language = typeof p.language === "string" && p.language.trim() ? p.language.trim() : "";
  log("asr done chars=" + data.text.trim().length + " bytes=" + bytes.byteLength);
  return { text: data.text.trim(), ...(language ? { language } : {}) };
}

const TTS_ADAPTER = {
  id: "deepseek-account-tts",
  protocolId: TTS_PROTOCOL_ID,
  name: "DeepSeek Account TTS",
  displayName: "DeepSeek Account TTS",
  types: ["speech"],
  capabilities: { formats: [...TTS_FORMATS], speedMin: 1, speedMax: 1 },
  submit: submitTtsSpeech,
  synthesizeStream: synthesizeTtsStream,
};

const ASR_ADAPTER = {
  id: "deepseek-account-asr",
  protocolId: ASR_PROTOCOL_ID,
  name: "DeepSeek Account ASR",
  displayName: "DeepSeek Account ASR",
  types: ["speechRecognition"],
  transcribe: transcribeAccountAudio,
};

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

/**
 * 宿主在用户显式「读取模型」时调用这个回调。读取账号有权访问的 `/models`，
 * 再按当前 App 认识的模型映射成宿主目录；失败时返回 undefined，让宿主保留上一份列表。
 * 列表请求的 401 不清除账号登录态（与 DSH 的列表语义一致）。
 */
async function refreshModels(input) {
  const signal = usableSignal(input && input.signal);
  let access = input && input.credential && typeof input.credential.access === "string" ? input.credential.access : "";
  if (!access) {
    const stored = await hostCtx.storage.global.get(CREDENTIAL_KEY);
    access = stored && typeof stored.access === "string" ? stored.access : "";
  }
  if (!access) {
    log("refreshModels skipped: not signed in");
    return undefined;
  }
  try {
    const res = await hostCtx.network.fetch(MODELS_ENDPOINT, {
      method: "GET",
      headers: {
        accept: "application/json",
        ...clientIdentityHeaders({ version: appVersion() }),
        "x-dsh-auth-token": access,
      },
      signal,
      timeoutMs: 10000,
    });
    if (!res.ok) {
      try {
        await res.body?.cancel?.();
      } catch (_unreadable) {}
      log("refreshModels failed: HTTP " + res.status);
      return undefined;
    }
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch (_notJson) {
      body = null;
    }
    const resolved = resolveListedModels(body, { builtinModels: MODELS });
    log(
      "refreshModels ok models=" + resolved.models.length +
      " skipped=" + resolved.skipped +
      " problems=" + resolved.problems.length
    );
    for (const problem of resolved.problems) log("refreshModels: " + problem);
    return { models: resolved.models };
  } catch (error) {
    log("refreshModels failed: " + describeError(error));
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

export const name = "hana-deepseek-account";

export default defineApp(async (sdk) => {
  hostCtx = sdk;
  await sdk.providers.register(DESCRIPTOR, {
    name: DESCRIPTOR.name,
    models: DESCRIPTOR.models,
    auth: { oauth: { login, refresh, toAuth } },
    refreshModels,
    stream: streamImpl,
    streamSimple: streamImpl,
  });
  await sdk.media.registerAdapter(TTS_ADAPTER);
  await sdk.media.registerAdapter(ASR_ADAPTER);
  log("apply done; provider and media adapters registered");
  // 诊断：把本 App 的真实授权状态打出来。宿主在调用 provider 之前会先断言
  // app/provider.provide 与 app/provider.auth，未授予时异常会被吞成固定文案。
  try {
    const caps = await sdk.bus.request("app:capabilities", {});
    log("capabilities: " + JSON.stringify(caps));
  } catch (error) {
    log("capabilities probe failed: " + describeError(error));
  }
});
