// 登录主流程（src/index.mjs loginInner）的行为测试：用假的宿主 SDK 驱动真实的 login 实现。
// 覆盖：取消/超时覆盖 runtime 启动全过程、runtime 必被 stop、auth_init/auth_exchange 响应校验、
// 手动粘贴兜底要求 state 一致。不触碰真实平台与真实 runtime。
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";

import app from "../src/index.mjs";

const LOGIN_ATTEMPT_TIMEOUT_MS = 10 * 60 * 1000;
const AUTHORIZE_URL = "https://platform.deepseek.com/dsh/authorize?x=1";
const AUTHORIZED_URL = "https://platform.deepseek.com/dsh/authorized?result=ok";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, { timeoutMs = 3000, intervalMs = 10, label = "条件" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("等待超时：" + label);
    await delay(intervalMs);
  }
}

function platformResponse(bizData) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: bizData } }),
  };
}

// handlers: { auth_init(body), auth_exchange(body), auth_cancel(body),
//             runtimeStart(spec, state), runtimeGet(id, state), status(state) }
async function applyApp(handlers = {}) {
  const state = {
    runtimeStarts: [],
    runtimeStops: [],
    runtimeFetches: [],
    platformCalls: [],
    storage: new Map(),
    logs: [],
  };
  let registered = null;

  // defineApp 的 apply 接收 v2 App 入口 context（dataDir + bus.request + 各 domain），
  // 这里只提供 loginInner 用到的那几个 domain，其余按需实现。
  const context = {
    dataDir: os.tmpdir(),
    logger: { info: (message) => state.logs.push(String(message)) },
    // createAppSdk 会遍历这几个 domain，登录用不到，给空对象占位。
    models: {},
    tools: {},
    hooks: {},
    providers: {
      register: async (descriptor, options) => {
        registered = { descriptor, options };
      },
    },
    media: { registerAdapter: async () => {} },
    bus: { request: async () => ({}) },
    storage: {
      global: {
        get: async (key) => (state.storage.has(key) ? state.storage.get(key) : null),
        set: async (key, value) => {
          state.storage.set(key, value);
        },
        delete: async (key) => {
          state.storage.delete(key);
        },
      },
      agent: () => ({
        get: async () => null,
        getAll: async () => [],
        set: async () => {},
        delete: async () => {},
        keys: async () => [],
      }),
    },
    network: {
      fetch: async (url, init) => {
        const method = String(url).split("/").pop();
        const body = init && init.body ? JSON.parse(init.body) : null;
        state.platformCalls.push({ method, body });
        const handler = handlers[method];
        if (!handler) throw new Error("unexpected platform call: " + method);
        return platformResponse(await handler(body, state));
      },
    },
    runtime: {
      start: async (spec) => {
        state.runtimeStarts.push(spec);
        if (handlers.runtimeStart) return handlers.runtimeStart(spec, state);
        return { runtimeId: "rt-1", state: "starting" };
      },
      get: async (runtimeId) => {
        if (handlers.runtimeGet) return handlers.runtimeGet(runtimeId, state);
        return { runtimeId, state: "running", service: { state: "ready" } };
      },
      stop: async (runtimeId) => {
        state.runtimeStops.push(runtimeId);
      },
      fetch: async (runtimeId, path, init) => {
        state.runtimeFetches.push({ runtimeId, path, init });
        if (path === "/status") {
          const payload = handlers.status ? handlers.status(state) : { pending: true };
          return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
        }
        if (path === "/complete") {
          return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
        }
        throw new Error("unexpected runtime fetch: " + path);
      },
    },
  };

  await app.apply(context);
  assert.ok(registered, "apply 应注册 provider");
  return { state, login: registered.options.auth.oauth.login };
}

function createInteraction(controller) {
  const notifications = [];
  const prompts = [];
  const interaction = {
    signal: controller ? controller.signal : undefined,
    notify: (note) => notifications.push(note),
    prompt: (options) =>
      new Promise((resolve, reject) => {
        prompts.push({ options, resolve, reject });
        const signal = options && options.signal;
        if (!signal) return;
        const fail = () => reject(signal.reason instanceof Error ? signal.reason : new Error("prompt aborted"));
        if (signal.aborted) fail();
        else signal.addEventListener("abort", fail, { once: true });
      }),
  };
  return { interaction, notifications, prompts };
}

function happyHandlers(overrides = {}) {
  return {
    auth_init: async () => ({
      authorize_id: "aid-1",
      authorize_url: AUTHORIZE_URL,
      expires_in: 600,
    }),
    auth_exchange: async () => ({ token: "tok_abc123", authorized_url: AUTHORIZED_URL }),
    auth_cancel: async () => ({}),
    status: (state) => ({ code: "CODE_123", state: state.runtimeStarts[0].args[1] }),
    ...overrides,
  };
}

test("正常登录：args 带 state 与超时常量，成功后写凭据、/complete ok:true、runtime 被 stop", async () => {
  const { state, login } = await applyApp(happyHandlers());
  const controller = new AbortController();
  const { interaction, notifications } = createInteraction(controller);

  const credential = await login(interaction);
  assert.equal(credential.access, "tok_abc123");
  assert.equal(credential.type, "oauth");
  assert.equal(state.storage.get("credential").access, "tok_abc123");

  // runtime 参数：[port, state, LOGIN_ATTEMPT_TIMEOUT_MS]
  assert.equal(state.runtimeStarts.length, 1);
  const args = state.runtimeStarts[0].args;
  assert.equal(args.length, 3);
  assert.match(args[0], /^\d+$/);
  assert.equal(args[2], String(LOGIN_ATTEMPT_TIMEOUT_MS));
  const sentState = args[1];
  assert.ok(sentState.length >= 32);
  // auth_init 用的 state 与传给回调服务的 state 一致。
  const initCall = state.platformCalls.find((c) => c.method === "auth_init");
  assert.equal(initCall.body.state, sentState);

  // 通知的是授权页地址。
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].verificationUri, AUTHORIZE_URL);

  // /complete 收到 ok:true 与带 login_source 的官方完成页。
  const complete = state.runtimeFetches.find((f) => f.path === "/complete");
  assert.ok(complete, "应调用 /complete");
  const completeBody = JSON.parse(complete.init.body);
  assert.equal(completeBody.ok, true);
  assert.ok(completeBody.redirectUrl.startsWith(AUTHORIZED_URL));
  assert.ok(completeBody.redirectUrl.includes("login_source=web"));

  // runtime 被 stop，且日志不含 state / code / token。
  assert.deepEqual(state.runtimeStops, ["rt-1"]);
  const joinedLogs = state.logs.join("\n");
  assert.ok(!joinedLogs.includes(sentState), "日志不应包含 state");
  assert.ok(!joinedLogs.includes("CODE_123"), "日志不应包含 code");
  assert.ok(!joinedLogs.includes("tok_abc123"), "日志不应包含 token");
});

test("取消发生在 runtime 启动期间：已启动的 runtime 被 stop，不再重试端口", async () => {
  const controller = new AbortController();
  const { state, login } = await applyApp(
    happyHandlers({
      runtimeStart: async () => {
        await delay(30);
        return { runtimeId: "rt-slow", state: "starting" };
      },
    })
  );
  const { interaction } = createInteraction(controller);

  setTimeout(() => controller.abort(new Error("用户取消")), 5);
  await assert.rejects(login(interaction), /用户取消/);

  assert.equal(state.runtimeStarts.length, 1, "取消后不应继续换端口重试");
  assert.deepEqual(state.runtimeStops, ["rt-slow"], "已启动的 runtime 必须 stop");
  assert.equal(state.platformCalls.length, 0, "取消后不应再调 auth_init");
});

test("取消发生在等待 service ready 期间：及时停止并 stop runtime", async () => {
  const controller = new AbortController();
  const { state, login } = await applyApp(
    happyHandlers({
      runtimeStart: async () => ({ runtimeId: "rt-pending", state: "starting" }),
      runtimeGet: async (runtimeId) => ({
        runtimeId,
        state: "running",
        service: { state: "pending" },
      }),
    })
  );
  const { interaction } = createInteraction(controller);

  setTimeout(() => controller.abort(new Error("用户取消")), 60);
  const startedAt = Date.now();
  await assert.rejects(login(interaction), /用户取消/);
  const elapsed = Date.now() - startedAt;

  assert.equal(state.runtimeStarts.length, 1, "取消后不应继续换端口重试");
  assert.deepEqual(state.runtimeStops, ["rt-pending"]);
  assert.ok(elapsed < 2000, "取消应打断等待，实际耗时 " + elapsed + "ms");
  assert.equal(state.platformCalls.length, 0);
});

test("auth_init 缺 authorize_id 抛错，runtime 被 stop 并回 /complete ok:false", async () => {
  const { state, login } = await applyApp(
    happyHandlers({
      auth_init: async () => ({ authorize_url: AUTHORIZE_URL, expires_in: 600 }),
    })
  );
  const { interaction } = createInteraction(new AbortController());

  await assert.rejects(login(interaction), /authorize_id/);
  assert.deepEqual(state.runtimeStops, ["rt-1"]);
  assert.equal(state.storage.has("credential"), false);
  const complete = state.runtimeFetches.find((f) => f.path === "/complete");
  assert.ok(complete);
  assert.equal(JSON.parse(complete.init.body).ok, false);
  assert.equal(state.platformCalls.some((c) => c.method === "auth_exchange"), false);
});

test("auth_init 的 expires_in 非正有限数时抛错", async () => {
  for (const bad of [0, -5, "600", null, Number.NaN]) {
    const { state, login } = await applyApp(
      happyHandlers({
        auth_init: async () => ({
          authorize_id: "aid-1",
          authorize_url: AUTHORIZE_URL,
          expires_in: bad,
        }),
      })
    );
    const { interaction } = createInteraction(new AbortController());
    await assert.rejects(login(interaction), /expires_in/, "应拒绝 expires_in=" + String(bad));
    assert.deepEqual(state.runtimeStops, ["rt-1"]);
  }
});

test("auth_init 的 authorize_url 仍要过官方地址校验", async () => {
  const { state, login } = await applyApp(
    happyHandlers({
      auth_init: async () => ({
        authorize_id: "aid-1",
        authorize_url: "https://evil.example.com/dsh/authorize",
        expires_in: 600,
      }),
    })
  );
  const { interaction } = createInteraction(new AbortController());
  await assert.rejects(login(interaction), /浏览器地址/);
  assert.deepEqual(state.runtimeStops, ["rt-1"]);
});

test("expires_in 比绝对 deadline 短时按 expires_in 超时：撤销授权并回 /complete ok:false", async () => {
  const { state, login } = await applyApp(
    happyHandlers({
      auth_init: async () => ({
        authorize_id: "aid-1",
        authorize_url: AUTHORIZE_URL,
        expires_in: 0.05, // 50ms，远短于 10 分钟绝对超时
      }),
      status: () => ({ pending: true }),
    })
  );
  const { interaction } = createInteraction(new AbortController());

  const startedAt = Date.now();
  await assert.rejects(login(interaction), /登录超时/);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 30, "应按 expires_in 等待，实际 " + elapsed + "ms");
  assert.ok(elapsed < 3000, "应按缩短后的 expires_in 超时，实际 " + elapsed + "ms");

  await delay(30);
  const cancel = state.platformCalls.find((c) => c.method === "auth_cancel");
  assert.ok(cancel, "超时应调用 auth_cancel");
  assert.equal(cancel.body.authorize_id, "aid-1");
  assert.ok(typeof cancel.body.code_verifier === "string" && cancel.body.code_verifier.length > 0);

  const complete = state.runtimeFetches.find((f) => f.path === "/complete");
  assert.ok(complete, "超时应回 /complete");
  assert.equal(JSON.parse(complete.init.body).ok, false);
  assert.deepEqual(state.runtimeStops, ["rt-1"]);
  assert.equal(state.storage.has("credential"), false);
});

test("auth_exchange 的 token 含空白/控制字符或为空时抛错且不写凭据", async () => {
  for (const badToken of ["", "bad token", "tok\nline", "tok\tx", "tok\x00x", 123, null]) {
    const { state, login } = await applyApp(
      happyHandlers({
        auth_exchange: async () => ({ token: badToken, authorized_url: AUTHORIZED_URL }),
      })
    );
    const { interaction } = createInteraction(new AbortController());
    await assert.rejects(login(interaction), /token/, "应拒绝 token=" + JSON.stringify(badToken));
    assert.equal(state.storage.has("credential"), false, "不应写入凭据");
    assert.deepEqual(state.runtimeStops, ["rt-1"]);
    assert.equal(JSON.parse(state.runtimeFetches.find((f) => f.path === "/complete").init.body).ok, false);
  }
});

test("回调服务起不来时退回手动粘贴：缺 state 拒绝、state 不匹配拒绝、匹配则完成", async () => {
  const { state, login } = await applyApp(
    happyHandlers({
      runtimeStart: async () => {
        throw new Error("spawn failed: port unavailable");
      },
    })
  );

  // 缺 state 的粘贴：拒绝。
  {
    const { interaction, prompts } = createInteraction(new AbortController());
    const pending = login(interaction);
    pending.catch(() => {});
    await waitFor(() => prompts.length > 0, { label: "prompt" });
    prompts[0].resolve("http://127.0.0.1:5555/oauth/callback?code=MANUAL_CODE");
    await assert.rejects(pending, /没有 state/);
    assert.equal(state.platformCalls.some((c) => c.method === "auth_exchange"), false);
    assert.equal(state.storage.has("credential"), false);
  }

  // state 不匹配的粘贴：拒绝。
  {
    const { interaction, prompts } = createInteraction(new AbortController());
    const pending = login(interaction);
    pending.catch(() => {});
    await waitFor(() => prompts.length > 0, { label: "prompt" });
    prompts[0].resolve("http://127.0.0.1:5555/oauth/callback?code=MANUAL_CODE&state=wrong-state");
    await assert.rejects(pending, /state 校验失败/);
    assert.equal(state.storage.has("credential"), false);
  }

  // state 匹配的粘贴：完成登录，且因为 runtime 起不来，不应有 /complete 调用。
  {
    const { interaction, prompts } = createInteraction(new AbortController());
    const startsBefore = state.runtimeStarts.length;
    const pending = login(interaction);
    await waitFor(() => prompts.length > 0, { label: "prompt" });
    const initCall = state.platformCalls.filter((c) => c.method === "auth_init").pop();
    const stateValue = initCall.body.state;
    prompts[0].resolve(
      "http://127.0.0.1:5555/oauth/callback?code=MANUAL_CODE&state=" + encodeURIComponent(stateValue)
    );
    const credential = await pending;
    assert.equal(credential.access, "tok_abc123");
    assert.equal(state.storage.get("credential").access, "tok_abc123");
    const exchange = state.platformCalls.filter((c) => c.method === "auth_exchange").pop();
    assert.equal(exchange.body.code, "MANUAL_CODE");
    assert.equal(state.runtimeStarts.length - startsBefore, 12, "端口重试次数用尽后回退");
    assert.equal(state.runtimeStops.length, 0, "没有成功启动的 runtime 无需 stop");
  }
});
