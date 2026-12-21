// Hana DeepSeek Account — DeepSeek 帐号 `/models` 目录解析
//
// 把 `GET https://api.deepseek.com/models` 的响应映射成 Hana 宿主的模型对象：
// 只接受内置模型表里已有的 id（Hana 不假装支持新模型），以 builtin 为底，
// 覆盖 name / contextWindow / maxTokens / input 与中间消息模式字段
// （systemPromptUpdate / toolUpdate），其余字段沿用 builtin。
// 逐条校验失败的条目只跳过并记 problems，不因单个坏条目抛出。

/** 本 App 支持声明的输入模态，按 listing 里的顺序保留。 */
const LISTED_INPUT_MODALITIES = ["text", "image"];
const DEFAULT_CONTEXT_WINDOW = 1000000;
const DEFAULT_MAX_TOKENS = 256000;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveSafeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** 取声明且受支持的模态，保持 listing 顺序；值不是数组时返回 null。 */
function knownModalities(value) {
  if (!Array.isArray(value)) return null;
  return LISTED_INPUT_MODALITIES.filter((modality) => value.includes(modality)).sort(
    (left, right) => value.indexOf(left) - value.indexOf(right)
  );
}

/** 与 DSH 解析一致：仅 "in-history" 保留，其余（含缺失）为 "leading-only"。 */
function resolveSystemPromptUpdate(value) {
  return value === "in-history" ? "in-history" : "leading-only";
}

/** 与 DSH 解析一致："in-history" / "addition-only" 保留，其余（含缺失）为 "leading-only"。 */
function resolveToolUpdate(value) {
  return value === "in-history" || value === "addition-only" ? value : "leading-only";
}

/**
 * 把一份已 JSON.parse 的 `/models` 响应解析成宿主可用的模型数组。
 *
 * @param {unknown} body `/models` 响应体。
 * @param {{ builtinModels?: unknown[], defaults?: { contextWindow?: number, maxTokens?: number } }} [options]
 *   builtinModels：Hana 内置模型数组，按 id 匹配；defaults：builtin 与 listing 都缺容量时的兜底值。
 * @returns {{ models: object[], skipped: number, problems: string[] }}
 *   models 保持 listing 顺序、不修改输入对象；skipped 为未进入 models 的条目数。
 * @throws {Error} body 没有 data 数组，或 data 中没有任何可用条目。
 */
export function resolveListedModels(body, { builtinModels, defaults } = {}) {
  const data = isPlainObject(body) ? body.data : undefined;
  if (!Array.isArray(data)) {
    throw new Error('DeepSeek model listing has no "data" array');
  }

  const builtins = new Map();
  for (const model of Array.isArray(builtinModels) ? builtinModels : []) {
    if (isPlainObject(model) && typeof model.id === "string" && model.id && !builtins.has(model.id)) {
      builtins.set(model.id, model);
    }
  }
  const fallbackContextWindow =
    isPlainObject(defaults) && positiveSafeInteger(defaults.contextWindow)
      ? defaults.contextWindow
      : DEFAULT_CONTEXT_WINDOW;
  const fallbackMaxTokens =
    isPlainObject(defaults) && positiveSafeInteger(defaults.maxTokens)
      ? defaults.maxTokens
      : DEFAULT_MAX_TOKENS;

  const models = [];
  const problems = [];
  const seen = new Set();

  for (let index = 0; index < data.length; index += 1) {
    const entry = data[index];
    if (!isPlainObject(entry)) {
      problems.push("listing entry at index " + index + " is not an object");
      continue;
    }
    const id = entry.id;
    if (typeof id !== "string" || id.length === 0) {
      problems.push("listing entry at index " + index + " has no usable id");
      continue;
    }
    if (seen.has(id)) {
      problems.push('model "' + id + '" is listed more than once; keeping the first entry');
      continue;
    }
    seen.add(id);

    const builtin = builtins.get(id);
    if (!builtin) {
      problems.push('model "' + id + '" is not a built-in DeepSeek model');
      continue;
    }

    const capabilities = isPlainObject(entry.api_capabilities)
      ? entry.api_capabilities.anthropic_messages
      : undefined;
    if (!isPlainObject(capabilities)) {
      problems.push('model "' + id + '" declares no api_capabilities.anthropic_messages');
      continue;
    }

    const outputs = entry.output_modalities === undefined ? ["text"] : knownModalities(entry.output_modalities);
    if (!outputs || !outputs.includes("text")) {
      problems.push('model "' + id + '" declares no text output');
      continue;
    }

    const inputs = entry.input_modalities === undefined ? ["text"] : knownModalities(entry.input_modalities);
    if (!inputs || inputs.length === 0) {
      problems.push('model "' + id + '" declares no supported input modality');
      continue;
    }

    if (
      (entry.context_window !== undefined && !positiveSafeInteger(entry.context_window)) ||
      (entry.max_output_tokens !== undefined && !positiveSafeInteger(entry.max_output_tokens))
    ) {
      problems.push('model "' + id + '" declares an invalid context_window or max_output_tokens');
      continue;
    }

    const resolved = { ...builtin };
    if (typeof entry.name === "string" && entry.name.length > 0) resolved.name = entry.name;
    resolved.contextWindow =
      entry.context_window !== undefined
        ? entry.context_window
        : positiveSafeInteger(builtin.contextWindow)
          ? builtin.contextWindow
          : fallbackContextWindow;
    resolved.maxTokens =
      entry.max_output_tokens !== undefined
        ? entry.max_output_tokens
        : positiveSafeInteger(builtin.maxTokens)
          ? builtin.maxTokens
          : fallbackMaxTokens;
    resolved.input = [...inputs];
    resolved.systemPromptUpdate = resolveSystemPromptUpdate(capabilities.system_prompt_update);
    resolved.toolUpdate = resolveToolUpdate(capabilities.tool_update);
    models.push(resolved);
  }

  if (models.length === 0) {
    throw new Error("DeepSeek model listing contains no usable model entry");
  }

  return { models, skipped: data.length - models.length, problems };
}
