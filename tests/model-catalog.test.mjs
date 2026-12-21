// Hana DeepSeek Account — 模型目录解析测试
//
// 覆盖 resolveListedModels 的映射、跳过与抛错规则：真实 /models 形状、字段覆盖、
// 坏条目只记 problems、重复 id、未知 id、空 data / 非法 body、输入不被修改。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { resolveListedModels } from "../src/model-catalog.mjs";

const THINKING_LEVELS = ["off", "low", "high", "max"];

function builtinModels() {
  return [
    {
      id: "deepseek-flash",
      name: "DeepSeek-V4.1-Flash",
      api: "deepseek-account-messages",
      baseUrl: "https://api.deepseek.com/anthropic",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1048576,
      maxTokens: 393216,
      thinkingLevels: THINKING_LEVELS,
      defaultThinkingLevel: "high",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
    {
      id: "deepseek-v4-pro",
      name: "DeepSeek-V4-Pro",
      api: "deepseek-account-messages",
      baseUrl: "https://api.deepseek.com/anthropic",
      reasoning: true,
      input: ["text"],
      contextWindow: 1048576,
      maxTokens: 393216,
      thinkingLevels: THINKING_LEVELS,
      defaultThinkingLevel: "high",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
  ];
}

/** 当前实测 `/models` 返回的单条模型形状。 */
function listingEntry(overrides = {}) {
  return {
    id: "deepseek-flash",
    name: "DeepSeek-V4.1-Flash",
    context_window: 1000000,
    max_output_tokens: 256000,
    input_modalities: ["text", "image"],
    output_modalities: ["text"],
    api_capabilities: {
      anthropic_messages: { system_prompt_update: "in-history", tool_update: "addition-only" },
    },
    client_metadata: { "deepseek-harness": { badge: { text: "New", tone: "info" } } },
    ...overrides,
  };
}

function listingBody(entries) {
  return { object: "list", data: entries };
}

test("映射当前真实形状的两个内置模型，保持 listing 顺序与 builtin 字段", () => {
  const body = listingBody([
    listingEntry(),
    listingEntry({ id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", input_modalities: ["text"] }),
  ]);

  const result = resolveListedModels(body, { builtinModels: builtinModels() });

  assert.deepEqual(result.models, [
    {
      id: "deepseek-flash",
      name: "DeepSeek-V4.1-Flash",
      api: "deepseek-account-messages",
      baseUrl: "https://api.deepseek.com/anthropic",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1000000,
      maxTokens: 256000,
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
      baseUrl: "https://api.deepseek.com/anthropic",
      reasoning: true,
      input: ["text"],
      contextWindow: 1000000,
      maxTokens: 256000,
      thinkingLevels: THINKING_LEVELS,
      defaultThinkingLevel: "high",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      systemPromptUpdate: "in-history",
      toolUpdate: "addition-only",
    },
  ]);
  assert.equal(result.skipped, 0);
  assert.deepEqual(result.problems, []);
  assert.equal(Object.hasOwn(result.models[0], "badge"), false);
});

test("system_prompt_update / tool_update 保留合法值，缺失与非法值归 leading-only", () => {
  const cases = [
    { capabilities: { system_prompt_update: "in-history", tool_update: "addition-only" }, expected: ["in-history", "addition-only"] },
    { capabilities: { system_prompt_update: "in-history", tool_update: "in-history" }, expected: ["in-history", "in-history"] },
    { capabilities: { system_prompt_update: "leading-only", tool_update: "leading-only" }, expected: ["leading-only", "leading-only"] },
    { capabilities: {}, expected: ["leading-only", "leading-only"] },
    { capabilities: { system_prompt_update: "addition-only", tool_update: "anything" }, expected: ["leading-only", "leading-only"] },
    { capabilities: { system_prompt_update: true, tool_update: 1 }, expected: ["leading-only", "leading-only"] },
    { capabilities: { system_prompt_update: null, tool_update: null }, expected: ["leading-only", "leading-only"] },
    { capabilities: { system_prompt_update: "IN-HISTORY", tool_update: "ADDITION-ONLY" }, expected: ["leading-only", "leading-only"] },
  ];

  for (const { capabilities, expected } of cases) {
    const entry = listingEntry({ api_capabilities: { anthropic_messages: capabilities } });
    const [model] = resolveListedModels(listingBody([entry]), { builtinModels: builtinModels() }).models;
    assert.deepEqual(
      [model.systemPromptUpdate, model.toolUpdate],
      expected,
      JSON.stringify(capabilities)
    );
  }
});

test("listing 的模式字段覆盖 builtin 默认值，其他 builtin 映射字段不受影响", () => {
  const builtin = builtinModels();
  builtin[0].systemPromptUpdate = "leading-only";
  builtin[0].toolUpdate = "leading-only";

  const entry = listingEntry({
    api_capabilities: {
      anthropic_messages: { system_prompt_update: "in-history", tool_update: "addition-only" },
    },
  });
  const [model] = resolveListedModels(listingBody([entry]), { builtinModels: builtin }).models;

  assert.equal(model.systemPromptUpdate, "in-history");
  assert.equal(model.toolUpdate, "addition-only");
  assert.equal(model.id, "deepseek-flash");
  assert.equal(model.api, "deepseek-account-messages");
  assert.equal(model.baseUrl, "https://api.deepseek.com/anthropic");
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(model.thinkingLevels, THINKING_LEVELS);
  assert.equal(model.defaultThinkingLevel, "high");
  assert.equal(builtin[0].systemPromptUpdate, "leading-only");
  assert.equal(builtin[0].toolUpdate, "leading-only");
});

test("manifest 静态模型的默认模式字段", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
  );
  const provider = manifest.contributes.nativeProviders.find((item) => item.id === "deepseek-account");
  const byId = Object.fromEntries(provider.models.map((model) => [model.id, model]));

  assert.equal(byId["deepseek-flash"].systemPromptUpdate, "in-history");
  assert.equal(byId["deepseek-flash"].toolUpdate, "addition-only");
  assert.equal(byId["deepseek-v4-pro"].systemPromptUpdate, "leading-only");
  assert.equal(byId["deepseek-v4-pro"].toolUpdate, "leading-only");
});

test("name / contextWindow / maxTokens / input 按 listing 覆盖", () => {
  const body = listingBody([
    listingEntry({
      name: "DeepSeek Flash (Listed)",
      context_window: 500000,
      max_output_tokens: 64000,
      input_modalities: ["audio", "image", "text"],
    }),
  ]);

  const [model] = resolveListedModels(body, { builtinModels: builtinModels() }).models;

  assert.equal(model.name, "DeepSeek Flash (Listed)");
  assert.equal(model.contextWindow, 500000);
  assert.equal(model.maxTokens, 64000);
  assert.deepEqual(model.input, ["image", "text"]);
});

test("name 为空或缺失、容量缺失时保留 builtin 值；模态缺省视作 text", () => {
  const entry = listingEntry({ name: "" });
  delete entry.context_window;
  delete entry.max_output_tokens;
  delete entry.input_modalities;
  delete entry.output_modalities;

  const [model] = resolveListedModels(listingBody([entry]), { builtinModels: builtinModels() }).models;

  assert.equal(model.name, "DeepSeek-V4.1-Flash");
  assert.equal(model.contextWindow, 1048576);
  assert.equal(model.maxTokens, 393216);
  assert.deepEqual(model.input, ["text"]);
});

test("builtin 缺容量且 listing 未声明时回落到 defaults", () => {
  const builtin = builtinModels()[0];
  delete builtin.contextWindow;
  delete builtin.maxTokens;
  const entry = listingEntry();
  delete entry.context_window;
  delete entry.max_output_tokens;

  const [model] = resolveListedModels(listingBody([entry]), { builtinModels: [builtin] }).models;
  assert.equal(model.contextWindow, 1000000);
  assert.equal(model.maxTokens, 256000);

  const [custom] = resolveListedModels(listingBody([entry]), {
    builtinModels: [builtin],
    defaults: { contextWindow: 128000, maxTokens: 16384 },
  }).models;
  assert.equal(custom.contextWindow, 128000);
  assert.equal(custom.maxTokens, 16384);
});

test("output_modalities 不含 text 或不是数组时跳过", () => {
  for (const outputModalities of [["image"], [], "text", ["audio"]]) {
    const body = listingBody([listingEntry({ output_modalities: outputModalities })]);
    assert.throws(
      () => resolveListedModels(body, { builtinModels: builtinModels() }),
      /no usable model entry/
    );
  }

  const body = listingBody([
    listingEntry({ output_modalities: ["image"] }),
    listingEntry({ id: "deepseek-v4-pro", input_modalities: ["text"] }),
  ]);
  const result = resolveListedModels(body, { builtinModels: builtinModels() });
  assert.deepEqual(result.models.map((model) => model.id), ["deepseek-v4-pro"]);
  assert.equal(result.skipped, 1);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /deepseek-flash.*no text output/);
});

test("缺 api_capabilities.anthropic_messages 时跳过", () => {
  const variants = [
    (() => {
      const entry = listingEntry();
      delete entry.api_capabilities;
      return entry;
    })(),
    listingEntry({ api_capabilities: {} }),
    listingEntry({ api_capabilities: { anthropic_messages: null } }),
    listingEntry({ api_capabilities: { anthropic_messages: "yes" } }),
    listingEntry({ api_capabilities: { anthropic_messages: [] } }),
  ];

  for (const entry of variants) {
    const body = listingBody([entry, listingEntry({ id: "deepseek-v4-pro", input_modalities: ["text"] })]);
    const result = resolveListedModels(body, { builtinModels: builtinModels() });
    assert.deepEqual(result.models.map((model) => model.id), ["deepseek-v4-pro"]);
    assert.equal(result.skipped, 1);
    assert.equal(result.problems.length, 1);
    assert.match(result.problems[0], /deepseek-flash.*api_capabilities\.anthropic_messages/);
  }
});

test("context_window / max_output_tokens 非法时跳过", () => {
  const badLimits = [
    { context_window: 0 },
    { context_window: -1 },
    { context_window: 1.5 },
    { context_window: "1000000" },
    { context_window: null },
    { max_output_tokens: 0 },
    { max_output_tokens: -256 },
    { max_output_tokens: 2.5 },
    { max_output_tokens: "256000" },
    { max_output_tokens: null },
    { max_output_tokens: Number.MAX_SAFE_INTEGER + 1 },
  ];

  for (const limits of badLimits) {
    const body = listingBody([
      listingEntry(limits),
      listingEntry({ id: "deepseek-v4-pro", input_modalities: ["text"] }),
    ]);
    const result = resolveListedModels(body, { builtinModels: builtinModels() });
    assert.deepEqual(result.models.map((model) => model.id), ["deepseek-v4-pro"]);
    assert.equal(result.skipped, 1);
    assert.equal(result.problems.length, 1);
    assert.match(result.problems[0], /deepseek-flash.*invalid context_window or max_output_tokens/);
  }
});

test("重复 id 只保留第一次出现的条目", () => {
  const body = listingBody([
    listingEntry({ name: "First" }),
    listingEntry({ name: "Second" }),
  ]);

  const result = resolveListedModels(body, { builtinModels: builtinModels() });

  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].name, "First");
  assert.equal(result.skipped, 1);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /deepseek-flash.*more than once/);
});

test("未知 id 跳过并记 problems，不影响已知模型", () => {
  const body = listingBody([
    listingEntry({ id: "deepseek-v5-future" }),
    listingEntry(),
    listingEntry({ id: "deepseek-v4-pro", input_modalities: ["text"] }),
  ]);

  const result = resolveListedModels(body, { builtinModels: builtinModels() });

  assert.deepEqual(result.models.map((model) => model.id), ["deepseek-flash", "deepseek-v4-pro"]);
  assert.equal(result.skipped, 1);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /deepseek-v5-future.*not a built-in/);
});

test("无 id / 非对象条目跳过并记 problems", () => {
  const body = listingBody([
    null,
    "deepseek-flash",
    { name: "no id" },
    listingEntry({ id: "" }),
    listingEntry(),
  ]);

  const result = resolveListedModels(body, { builtinModels: builtinModels() });

  assert.deepEqual(result.models.map((model) => model.id), ["deepseek-flash"]);
  assert.equal(result.skipped, 4);
  assert.equal(result.problems.length, 4);
});

test("body 不是对象或 data 不是数组时抛错", () => {
  const cases = [undefined, null, "list", 42, [], {}, { data: null }, { data: {} }, { data: "list" }];
  for (const body of cases) {
    assert.throws(
      () => resolveListedModels(body, { builtinModels: builtinModels() }),
      { message: 'DeepSeek model listing has no "data" array' }
    );
  }
});

test("data 为空或没有任何可用条目时抛错", () => {
  for (const body of [listingBody([]), listingBody([listingEntry({ id: "deepseek-v5-future" })])]) {
    assert.throws(
      () => resolveListedModels(body, { builtinModels: builtinModels() }),
      { message: "DeepSeek model listing contains no usable model entry" }
    );
  }
});

test("不修改输入的 body 与 builtinModels", () => {
  const builtin = builtinModels();
  const builtinSnapshot = structuredClone(builtin);
  const body = listingBody([
    listingEntry({ name: "Renamed", context_window: 500000, input_modalities: ["image", "text"] }),
  ]);
  const bodySnapshot = structuredClone(body);

  const result = resolveListedModels(body, { builtinModels: builtin });

  assert.deepEqual(body, bodySnapshot);
  assert.deepEqual(builtin, builtinSnapshot);
  assert.notEqual(result.models[0], builtin[0]);
  assert.notEqual(result.models[0].input, builtin[0].input);
});
