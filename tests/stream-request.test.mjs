// 聊天 provider 请求体与 SSE 对齐测试：中间 system 消息模式、tool_use 参数解析、
// thinking 签名、stop_reason 校验、signal 退化。用假宿主 SDK 驱动真实的 stream 实现。
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";

import app from "../src/index.mjs";

function sse(events) {
  return events.map((event) => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join("");
}

function baseModel(overrides = {}) {
  return {
    id: "deepseek-flash",
    name: "DeepSeek-V4.1-Flash",
    api: "deepseek-account-messages",
    provider: "app:hana-deepseek-account:deepseek-account",
    baseUrl: "https://api.deepseek.com/anthropic",
    maxTokens: 4096,
    ...overrides,
  };
}

async function applyApp({ sseText = "", inspectFetch } = {}) {
  const state = { bodies: [], fetchCalls: [] };
  let registered = null;
  const context = {
    dataDir: os.tmpdir(),
    logger: { info: () => {} },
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
        get: async (key) => (key === "credential" ? { type: "oauth", access: "tok_test", refresh: "", expires: 0 } : null),
        set: async () => {},
        delete: async () => {},
      },
      agent: () => ({ get: async () => null, getAll: async () => [], set: async () => {}, delete: async () => {}, keys: async () => [] }),
    },
    network: {
      fetch: async (_url, init) => {
        state.fetchCalls.push(init);
        state.bodies.push(JSON.parse(init.body));
        if (inspectFetch) inspectFetch(init);
        return new Response(sseText, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    },
  };
  await app.apply(context);
  assert.ok(registered, "apply 应注册 provider");
  return { stream: registered.options.stream, state };
}

async function collect(iterable) {
  const events = [];
  for await (const event of iterable) events.push(event);
  return events;
}

const SIMPLE_SSE = sse([
  { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
]);

test("in-history 模型：中间 system 按原位置写成 DSH 文本块数组，不进顶层 system", async () => {
  const { stream, state } = await applyApp({ sseText: SIMPLE_SSE });
  const model = baseModel({ systemPromptUpdate: "in-history" });
  const context = {
    systemPrompt: "BASE",
    messages: [
      { role: "system", content: "BASE" },
      { role: "user", content: "u1" },
      { role: "system", content: "MID", toolsAdded: [{ name: "t1", description: "d", parameters: { type: "object" } }] },
      { role: "assistant", content: [{ type: "text", text: "a1" }] },
      { role: "user", content: "u2" },
    ],
  };
  await collect(stream(model, context, {}));
  const body = state.bodies[0];
  assert.equal(body.system, "BASE");
  assert.deepEqual(body.messages, [
    { role: "user", content: "u1" },
    { role: "system", content: [{ type: "text", text: "MID" }] },
    { role: "assistant", content: [{ type: "text", text: "a1" }] },
    { role: "user", content: "u2" },
  ]);
  // flash 还会注入两个服务端 web 工具，这里只断言宿主提供的 t1 被收集。
  assert.ok(body.tools.some((tool) => tool.name === "t1"));
});

test("leading-only 模型：中间 system 并入顶层 system（\\n\\n 连接），不进 messages", async () => {
  const { stream, state } = await applyApp({ sseText: SIMPLE_SSE });
  const model = baseModel({ id: "deepseek-v4-pro", systemPromptUpdate: "leading-only" });
  const context = {
    systemPrompt: "BASE",
    messages: [
      { role: "system", content: "BASE" },
      { role: "user", content: "u1" },
      { role: "system", content: "MID", toolsAdded: [{ name: "t2", description: "", parameters: {} }] },
      { role: "user", content: "u2" },
    ],
  };
  await collect(stream(model, context, {}));
  const body = state.bodies[0];
  assert.equal(body.system, "BASE\n\nMID");
  assert.deepEqual(body.messages, [
    { role: "user", content: "u1" },
    { role: "user", content: "u2" },
  ]);
  assert.equal(body.tools.length, 1);
  assert.equal(body.tools[0].name, "t2");
});

test("systemPromptUpdate 缺失时按 model.id 兜底：flash -> in-history，其他 -> leading-only", async () => {
  const { stream, state } = await applyApp({ sseText: SIMPLE_SSE });
  const context = {
    messages: [
      { role: "system", content: "BASE" },
      { role: "user", content: "u1" },
      { role: "system", content: "MID" },
      { role: "user", content: "u2" },
    ],
  };
  await collect(stream(baseModel(), context, {}));
  await collect(stream(baseModel({ id: "deepseek-v4-pro" }), context, {}));
  assert.equal(state.bodies[0].messages[1].role, "system");
  assert.equal(state.bodies[0].system, "BASE");
  assert.equal(state.bodies[1].messages.some((m) => m.role === "system"), false);
  assert.equal(state.bodies[1].system, "BASE\n\nMID");
});

test("thinking 签名取 content_block_start.signature，tool_use 无 delta 时用 start.input", async () => {
  const { stream, state } = await applyApp({
    sseText: sse([
      { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "SIG1" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "think" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG2" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_1", name: "read_file", input: { path: "a.txt" } } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ]),
  });
  const events = await collect(stream(baseModel(), { messages: [{ role: "user", content: "u" }] }, {}));
  const done = events.find((event) => event.type === "done");
  assert.equal(done.reason, "toolUse");
  const thinking = done.message.content.find((block) => block.type === "thinking");
  assert.equal(thinking.thinkingSignature, "SIG1SIG2");
  const toolCall = done.message.content.find((block) => block.type === "toolCall");
  assert.deepEqual(toolCall.arguments, { path: "a.txt" });
  assert.equal(state.bodies.length, 1);
});

test("tool_use 的 input_json_delta 非法或非对象时抛错，带工具名与原始文本", async () => {
  for (const [raw, label] of [["{bad", "非法 JSON"], ["[1,2]", "数组"], ["null", "null"], ["42", "基本类型"]]) {
    const { stream } = await applyApp({
      sseText: sse([
        { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "do_thing", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: raw } },
        { type: "content_block_stop", index: 0 },
        { type: "message_stop" },
      ]),
    });
    await assert.rejects(
      collect(stream(baseModel(), { messages: [{ role: "user", content: "u" }] }, {})),
      (error) => {
        assert.match(error.message, /do_thing/);
        assert.ok(error.message.includes(raw), label + " 的错误应包含原始参数文本");
        return true;
      }
    );
  }
});

test("message_delta：refusal 抛带 explanation 的错误，未知 stop_reason 抛错，pause_turn 保留映射", async () => {
  const refusal = await applyApp({
    sseText: sse([
      { type: "message_start", message: { usage: {} } },
      { type: "message_delta", delta: { stop_reason: "refusal" }, stop_details: { explanation: "policy blocked" }, usage: {} },
      { type: "message_stop" },
    ]),
  });
  await assert.rejects(
    collect(refusal.stream(baseModel(), { messages: [{ role: "user", content: "u" }] }, {})),
    /refusal.*policy blocked/s
  );

  const unknown = await applyApp({
    sseText: sse([
      { type: "message_start", message: { usage: {} } },
      { type: "message_delta", delta: { stop_reason: "some_new_reason" }, usage: {} },
      { type: "message_stop" },
    ]),
  });
  await assert.rejects(
    collect(unknown.stream(baseModel(), { messages: [{ role: "user", content: "u" }] }, {})),
    /未知的 stop_reason.*some_new_reason/s
  );

  const pause = await applyApp({
    sseText: sse([
      { type: "message_start", message: { usage: {} } },
      { type: "message_delta", delta: { stop_reason: "pause_turn" }, usage: {} },
      { type: "message_stop" },
    ]),
  });
  const events = await collect(pause.stream(baseModel(), { messages: [{ role: "user", content: "u" }] }, {}));
  assert.equal(events.find((event) => event.type === "done").reason, "stop");
});

test("stream 的 fetch signal：退化对象按无信号处理，真实 AbortSignal 原样传递", async () => {
  const seen = [];
  const { stream } = await applyApp({ sseText: SIMPLE_SSE, inspectFetch: (init) => seen.push(init.signal) });
  await collect(stream(baseModel(), { messages: [{ role: "user", content: "u" }] }, { signal: { aborted: false } }));
  const controller = new AbortController();
  await collect(stream(baseModel(), { messages: [{ role: "user", content: "u" }] }, { signal: controller.signal }));
  assert.equal(seen[0], undefined);
  assert.equal(seen[1], controller.signal);
});
