// oauth-callback runtime 的行为测试：state 校验前置、挂起回调 -> /complete 决出跳转或失败页。
// 每个用例起一个独立子进程（随机空闲端口），避免内存态相互影响。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../src/runtime/oauth-callback.mjs", import.meta.url));
const READY_MARKER = "DEEPSEEK_OAUTH_READY";
const VALID_REDIRECT = "https://platform.deepseek.com/dsh/authorized?result=x";
const DEFAULT_STATE = "test-state-0123456789abcdef";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(check, { timeoutMs = 5000, intervalMs = 20, label = "条件" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("等待超时：" + label);
    await delay(intervalMs);
  }
}

async function startServer(t, { state = DEFAULT_STATE, timeoutMs } = {}) {
  const port = await freePort();
  // 参数：port、expectedState、可选的挂起响应超时（毫秒）。不传第三个参数时走默认 120000。
  const args = [SCRIPT, String(port), state];
  if (timeoutMs !== undefined) args.push(String(timeoutMs));
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    await Promise.race([once(child, "exit"), delay(3000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  t.after(stop);

  await waitFor(
    () => {
      if (stdout.includes(READY_MARKER)) return true;
      if (child.exitCode !== null) {
        throw new Error("子进程提前退出：" + stderr);
      }
      return false;
    },
    { timeoutMs: 10000, label: "就绪标记" }
  );

  return {
    base: `http://127.0.0.1:${port}`,
    child,
    state,
    stdout: () => stdout,
    stderr: () => stderr,
    stop,
  };
}

async function getStatus(base) {
  const res = await fetch(base + "/status", { redirect: "manual" });
  return { status: res.status, body: await res.json() };
}

// 回调挂起期间 /status 可能短暂还是 pending，轮询到目标状态为止。
async function waitStatus(base, predicate, timeoutMs = 5000) {
  return waitFor(
    async () => {
      try {
        const { body } = await getStatus(base);
        return predicate(body) ? body : null;
      } catch {
        return null;
      }
    },
    { timeoutMs, label: "status" }
  );
}

function postComplete(base, payload) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return fetch(base + "/complete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    redirect: "manual",
  });
}

function callbackRequest(base, query) {
  return fetch(base + "/oauth/callback" + query, { redirect: "manual" });
}

test("初始 /status 返回 pending，未知路径 404，非 GET 405", async (t) => {
  const srv = await startServer(t);
  const status = await getStatus(srv.base);
  assert.equal(status.status, 200);
  assert.deepEqual(status.body, { pending: true });

  const unknown = await fetch(srv.base + "/nope", { redirect: "manual" });
  assert.equal(unknown.status, 404);
  await unknown.text();

  const postStatus = await fetch(srv.base + "/status", { method: "POST", redirect: "manual" });
  assert.equal(postStatus.status, 405);
  await postStatus.text();
});

test("合法回调先挂起，/complete ok:true 后浏览器 302 跳官方完成页", async (t) => {
  const srv = await startServer(t);
  const code = "SECRET_CODE_abc123";
  const state = srv.state;

  const callbackPromise = callbackRequest(
    srv.base,
    "?code=" + code + "&state=" + state
  );
  let settled = false;
  callbackPromise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );

  const status = await waitStatus(srv.base, (b) => b.code === code || b.error);
  assert.deepEqual(status, { code, state });

  // 浏览器响应在 /complete 之前不应返回。
  await delay(120);
  assert.equal(settled, false, "回调响应应保持挂起");

  const complete = await postComplete(srv.base, { ok: true, redirectUrl: VALID_REDIRECT });
  assert.equal(complete.status, 200);
  assert.deepEqual(await complete.json(), { ok: true });

  const callback = await callbackPromise;
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get("location"), VALID_REDIRECT);
  assert.equal(callback.headers.get("cache-control"), "no-store");
  await callback.text();

  // 完成后再调 /complete 已无挂起回调。
  const again = await postComplete(srv.base, { ok: true, redirectUrl: VALID_REDIRECT });
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), { ok: false, error: "no pending callback" });

  // 凭据只走内存：stdout 仅就绪标记，不含 code/state。
  const out = srv.stdout();
  assert.equal(out.split(READY_MARKER).length - 1, 1);
  assert.ok(!out.includes(code));
  assert.ok(!out.includes(state));
  assert.ok(!srv.stderr().includes(code));
  assert.ok(!srv.stderr().includes(state));
});

test("/complete ok:false 给浏览器转义后的失败页，失败页带 CSP 与关闭脚本", async (t) => {
  const srv = await startServer(t);
  const callbackPromise = callbackRequest(srv.base, "?code=c-fail&state=" + srv.state);
  await waitStatus(srv.base, (b) => b.code === "c-fail");

  const complete = await postComplete(srv.base, { ok: false, message: "<bad>" });
  assert.equal(complete.status, 200);
  assert.deepEqual(await complete.json(), { ok: true });

  const callback = await callbackPromise;
  assert.equal(callback.status, 200);
  assert.match(callback.headers.get("content-type"), /text\/html/);

  // 最小 CSP：禁止外部资源，只放行内联样式与带 nonce 的关闭脚本。
  const csp = callback.headers.get("content-security-policy") || "";
  assert.ok(csp.includes("default-src 'none'"), "响应头应有 CSP");
  assert.ok(csp.includes("style-src 'unsafe-inline'"));
  assert.ok(!csp.includes("script-src 'unsafe-inline'"), "脚本只应通过 nonce 放行");
  const nonceMatch = /script-src 'nonce-([A-Za-z0-9_-]+)'/.exec(csp);
  assert.ok(nonceMatch, "CSP 应带 script nonce");

  const text = await callback.text();
  assert.ok(text.includes('http-equiv="Content-Security-Policy"'), "页面内应有 CSP meta");
  assert.ok(text.includes("&lt;bad&gt;"));
  assert.ok(!text.includes("<bad>"));
  assert.ok(text.includes('nonce="' + nonceMatch[1] + '"'), "内联脚本应带同一 nonce");
  assert.ok(text.includes("window.close"));
});

test("ok:false 的 message 截断到 200 字符", async (t) => {
  const srv = await startServer(t);
  const callbackPromise = callbackRequest(srv.base, "?code=c-long&state=" + srv.state);
  await waitStatus(srv.base, (b) => b.code === "c-long");

  const longMessage = "a".repeat(300);
  const complete = await postComplete(srv.base, { ok: false, message: longMessage });
  assert.equal(complete.status, 200);
  await complete.json();

  const callback = await callbackPromise;
  assert.equal(callback.status, 200);
  const text = await callback.text();
  assert.ok(text.includes("a".repeat(200)));
  assert.ok(!text.includes("a".repeat(201)));
});

test("非法 redirectUrl 返回 400 且不破坏挂起回调", async (t) => {
  const srv = await startServer(t);
  const callbackPromise = callbackRequest(srv.base, "?code=c-invalid&state=" + srv.state);
  await waitStatus(srv.base, (b) => b.code === "c-invalid");

  let settled = false;
  callbackPromise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );

  const badPayloads = [
    { ok: true, redirectUrl: "http://platform.deepseek.com/dsh/authorized?result=x" },
    { ok: true, redirectUrl: "https://evil.example.com/dsh/authorized?result=x" },
    { ok: true, redirectUrl: "https://platform.deepseek.com:8443/dsh/authorized?result=x" },
    { ok: true, redirectUrl: "https://platform.deepseek.com/other?result=x" },
    { ok: true, redirectUrl: "https://platform.deepseek.com/dsh/authorized?result=x#frag" },
    { ok: true, redirectUrl: "https://platform.deepseek.com@evil.example.com/dsh/authorized?result=x" },
    { ok: true, redirectUrl: "https://someone:pw@platform.deepseek.com/dsh/authorized?result=x" },
    { ok: true, redirectUrl: "https://platform.deepseek.com.evil.com/dsh/authorized?result=x" },
    { ok: true, redirectUrl: "not a url" },
    { ok: true, redirectUrl: 123 },
    { ok: true },
  ];

  for (const payload of badPayloads) {
    const complete = await postComplete(srv.base, payload);
    assert.equal(complete.status, 400);
    const body = await complete.json();
    assert.equal(body.ok, false);
  }

  await delay(80);
  assert.equal(settled, false, "非法 /complete 不应提前结束浏览器响应");
  assert.deepEqual((await getStatus(srv.base)).body, { code: "c-invalid", state: srv.state });

  // 挂起态还在，随后用合法 URL 完成。
  const complete = await postComplete(srv.base, { ok: true, redirectUrl: VALID_REDIRECT });
  assert.equal(complete.status, 200);
  assert.deepEqual(await complete.json(), { ok: true });

  const callback = await callbackPromise;
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get("location"), VALID_REDIRECT);
  await callback.text();
});

test("/complete 无挂起回调 409，非法请求 400/405/413", async (t) => {
  const srv = await startServer(t);
  const base = srv.base;

  const noPending = await postComplete(base, { ok: true, redirectUrl: VALID_REDIRECT });
  assert.equal(noPending.status, 409);
  assert.deepEqual(await noPending.json(), { ok: false, error: "no pending callback" });

  const getComplete = await fetch(base + "/complete", { redirect: "manual" });
  assert.equal(getComplete.status, 405);
  await getComplete.text();

  const badJson = await postComplete(base, "{not json");
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).ok, false);

  const badShape = await postComplete(base, { hello: 1 });
  assert.equal(badShape.status, 400);
  await badShape.json();

  const tooLarge = await postComplete(base, { ok: false, message: "x".repeat(70 * 1024) });
  assert.equal(tooLarge.status, 413);
  await tooLarge.text();
});

test("重复回调 410", async (t) => {
  const srv = await startServer(t);
  const callbackPromise = callbackRequest(srv.base, "?code=c-dup&state=" + srv.state);
  await waitStatus(srv.base, (b) => b.code === "c-dup");

  const duplicate = await callbackRequest(srv.base, "?code=c-other&state=" + srv.state);
  assert.equal(duplicate.status, 410);
  await duplicate.text();
  assert.deepEqual((await getStatus(srv.base)).body, { code: "c-dup", state: srv.state });

  const complete = await postComplete(srv.base, { ok: false });
  assert.equal(complete.status, 200);
  await complete.json();

  const callback = await callbackPromise;
  assert.equal(callback.status, 200);
  await callback.text();

  // 完成之后再来回调仍然 410。
  const after = await callbackRequest(srv.base, "?code=c-late&state=" + srv.state);
  assert.equal(after.status, 410);
  await after.text();
});

test("error 参数回调立即失败并通过 /status 上报", async (t) => {
  const srv = await startServer(t);

  const res = await callbackRequest(srv.base, "?error=access_denied&state=" + srv.state);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.includes("登录未完成"));

  const status = await getStatus(srv.base);
  assert.equal(status.status, 200);
  assert.match(status.body.error, /access_denied/);

  const again = await callbackRequest(srv.base, "?code=c-after-error&state=" + srv.state);
  assert.equal(again.status, 410);
  await again.text();
});

test("error 参数但 state 缺失/不匹配：400，不写 result，不占用回调", async (t) => {
  const srv = await startServer(t);

  const missing = await callbackRequest(srv.base, "?error=access_denied");
  assert.equal(missing.status, 400);
  await missing.text();

  const wrong = await callbackRequest(srv.base, "?error=access_denied&state=wrong-state");
  assert.equal(wrong.status, 400);
  await wrong.text();

  assert.deepEqual((await getStatus(srv.base)).body, { pending: true });

  // 伪造的 error 没有占用回调：随后合法回调仍可正常完成。
  const callbackPromise = callbackRequest(srv.base, "?code=c-real&state=" + srv.state);
  await waitStatus(srv.base, (b) => b.code === "c-real");
  const complete = await postComplete(srv.base, { ok: true, redirectUrl: VALID_REDIRECT });
  assert.equal(complete.status, 200);
  await complete.json();
  const callback = await callbackPromise;
  assert.equal(callback.status, 302);
  await callback.text();
});

test("缺少 code 的回调返回 400，不写 result、不挂起响应", async (t) => {
  const srv = await startServer(t);

  const res = await callbackRequest(srv.base, "?state=" + srv.state);
  assert.equal(res.status, 400);
  const text = await res.text();
  assert.ok(text.includes("登录未完成"));

  assert.deepEqual((await getStatus(srv.base)).body, { pending: true });

  const complete = await postComplete(srv.base, { ok: false });
  assert.equal(complete.status, 409);
  await complete.json();
});

test("错误 state 返回 400 且不占用回调，后续合法回调仍成功", async (t) => {
  const srv = await startServer(t);
  const state = srv.state;

  const badStates = [
    "wrong-state",
    "x".repeat(state.length), // 同长度但不同内容
    state.slice(0, -1), // 短一位
    state + "x", // 长一位
    state.toUpperCase(), // 大小写不同
  ];
  for (const bad of badStates) {
    const res = await callbackRequest(
      srv.base,
      "?code=c-evil&state=" + encodeURIComponent(bad)
    );
    assert.equal(res.status, 400, "state 不匹配应返回 400：" + bad);
    const csp = res.headers.get("content-security-policy") || "";
    assert.ok(csp.includes("default-src 'none'"), "400 页也应有 CSP");
    const text = await res.text();
    assert.ok(text.includes("登录未完成"));
    assert.ok(!text.includes("c-evil"));
  }

  // 没有写入 result，也没有挂起响应。
  assert.deepEqual((await getStatus(srv.base)).body, { pending: true });
  const noPending = await postComplete(srv.base, { ok: true, redirectUrl: VALID_REDIRECT });
  assert.equal(noPending.status, 409);
  await noPending.json();

  // 随后的真实回调不会被 410，能正常挂起并完成。
  const code = "c-legit";
  const callbackPromise = callbackRequest(srv.base, "?code=" + code + "&state=" + state);
  await waitStatus(srv.base, (b) => b.code === code);
  const complete = await postComplete(srv.base, { ok: true, redirectUrl: VALID_REDIRECT });
  assert.equal(complete.status, 200);
  await complete.json();
  const callback = await callbackPromise;
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get("location"), VALID_REDIRECT);
  await callback.text();
});

test("缺失/重复/空的 code、state 一律 400，不占用回调", async (t) => {
  const srv = await startServer(t);
  const state = srv.state;

  const badQueries = [
    "?code=c1", // 缺 state
    "?state=" + state, // 缺 code
    "?code=c1&state=", // state 为空
    "?code=&state=" + state, // code 为空
    "?code=c1&code=c2&state=" + state, // code 重复
    "?code=c1&state=" + state + "&state=" + state, // state 重复
    "?code=c1&code=c2&state=" + state + "&state=" + state, // 都重复
    "", // 什么都没有
  ];
  for (const query of badQueries) {
    const res = await callbackRequest(srv.base, query);
    assert.equal(res.status, 400, "应拒绝：" + query);
    await res.text();
  }

  assert.deepEqual((await getStatus(srv.base)).body, { pending: true });
  const noPending = await postComplete(srv.base, { ok: false });
  assert.equal(noPending.status, 409);
  await noPending.json();

  // 真实回调随后到达仍可成功。
  const callbackPromise = callbackRequest(srv.base, "?code=c-ok&state=" + state);
  await waitStatus(srv.base, (b) => b.code === "c-ok");
  const complete = await postComplete(srv.base, { ok: true, redirectUrl: VALID_REDIRECT });
  assert.equal(complete.status, 200);
  await complete.json();
  const callback = await callbackPromise;
  assert.equal(callback.status, 302);
  await callback.text();
});

test("第三个参数 timeoutMs 生效：挂起响应超时后给 504 失败页", async (t) => {
  const srv = await startServer(t, { timeoutMs: 250 });
  const startedAt = Date.now();
  const callback = await callbackRequest(srv.base, "?code=c-timeout&state=" + srv.state);
  const elapsed = Date.now() - startedAt;
  assert.equal(callback.status, 504);
  assert.ok(elapsed >= 150, "应等满 timeoutMs 才超时，实际 " + elapsed + "ms");
  const text = await callback.text();
  assert.ok(text.includes("登录超时"));

  // 超时后挂起响应已释放，/complete 无对象可完成。
  const complete = await postComplete(srv.base, { ok: true, redirectUrl: VALID_REDIRECT });
  assert.equal(complete.status, 409);
  await complete.json();
});

test("缺少 expectedState 参数时拒绝启动且不打印就绪标记", async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [SCRIPT, String(port)], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  child.stderr.resume();
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.ok(!out.includes(READY_MARKER));
});
