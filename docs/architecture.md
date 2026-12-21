# 架构与实现

## 登录

```
App                         宿主受管 runtime              DeepSeek 平台
 |--- pickCandidatePort ---->  临时端口段随机取候选
 |--- runtime.start --------->| 监听 127.0.0.1:<port>
 |--- POST auth_init -------->|                              | (PKCE S256)
 |<-- authorize_url ---------|<-----------------------------|
 |--- notify(device_code) -->  用户浏览器打开并同意
 |                             |<-- GET /oauth/callback?code=...&state=...
 |--- runtime.fetch /status ->|  (轮询，500ms)
 |<-- { code, state } --------|
 |--- POST auth_exchange ---->|                              | (code_verifier)
 |<-- token ------------------|<-----------------------------|
 |--- storage.global.set("credential") ; runtime.stop() ------|
```

- 回调服务收到合法 `code` / `state` 后挂起浏览器响应；App 完成 `auth_exchange` 后通过 `POST /complete` 让服务 302 到官方 `/dsh/authorized` 完成页。失败时返回转义后的失败页。
- 取消或超时会发送 `auth_cancel`；回调服务起不来时降级为宿主原生的「粘贴回调 URL」路径，并同样校验 `state`。
- 平台帐号令牌没有固定有效期，也没有 refresh token，登录是否有效只由上游 401 判定：
  - `expires` 写远期占位 `2099-12-31`，避免宿主提前调用 `refresh`。
  - `refresh` 只回读 storage 里仍存在的 grant，不假装换票；grant 已清时抛错。
  - 请求返回 401 时，只有存储中的 token 仍等于本次请求使用的 token 才删除 `credential`；403 保留 grant。

## 模型目录

- 静态模型：`deepseek-flash`（上下文 1 MiB，输出上限 384 KiB，支持图片输入）、`deepseek-v4-pro`。
- `refreshModels()` 会带帐号 token 请求 `GET https://api.deepseek.com/models`，由 `src/model-catalog.mjs` 按内置模型映射名称、上下文、输出上限、输入模态，并过滤没有 `api_capabilities.anthropic_messages` 的条目；失败时由宿主保留上一份目录。
- 模型级模式字段 `system_prompt_update` / `tool_update` 保留并覆盖默认值。

## 聊天请求

- 宿主系统提示词位于 `context.messages` 的首个 `system` 条目，不在顶层 `context.systemPrompt`；两者合并后写入上游 `body.system`。
- 宿主工具定义优先取 `context.tools`，为空时从 system 条目的 `toolsAdded` 还原；工具声明里的 `defer_loading` 保留到上游。
- 透传字段包括 `reasoning`、`maxTokens`、`temperature`、`topP`、`topK`、`stopSequences`、`metadata.user_id`、`samplingParams`、`toolChoice`、`headers`、`timeoutMs`、`onPayload`、`onResponse`。
- 相邻的 `toolResult` 消息会合并进同一条 user 消息，保证一条 assistant 消息里的多个 `tool_use` 有对应的 `tool_result`。
- 中间 `system` 消息按模型模式处理：`in-history` 保留在消息原位，`leading-only` 合并进顶层 `system`。
- 支持 `document` 内容块、`tool_reference` / `toolReference` 内容块；`redacted_thinking` 请求侧跳过，`usage.server_tool_use` 计数不送到宿主。

## 服务端 Web Tools

- 只在 `model.id === "deepseek-flash"` 时声明 `deepseek_web_search` 与 `deepseek_read_url`。
- `deepseek-v4-pro` 不注入；`reasoning=off` 且存在客户端工具时，只跳过 `deepseek_web_search`，保留 `deepseek_read_url` 与客户端工具。
- 上游 `server_tool_use`、`web_search_tool_result`、`web_fetch_tool_result` 不生成宿主结构化块；解析器为每一步创建带 `thinkingSignature: "hdsa-server-trace"` 的合成 thinking 块，按 `thinking_start` / `thinking_delta` / `thinking_end` 发送。下一轮 `toWireContent()` 会过滤这些合成块。
- `citations_delta` 不进入正文，也不生成宿主 citation 组件；宿主暂未提供独立的检索卡片事件或 display-only 自定义消息通道。

## 语音媒体

- 媒体 provider `app:hana-deepseek-account:deepseek-account-media` 为 `authType: "none"`，模型协议使用独立的 `deepseek-account-tts` / `deepseek-account-asr`，避免覆盖宿主内置协议。
- TTS：`deepseek-tts`，音色 `stella` / `tide`（显示为海星（女声）/ 暗潮（男声）），格式 `wav` / `pcm`，默认 `wav`；流式 PCM 为 24 kHz 单声道，按 ≤ 2 MiB 切片，总量上限 50 MiB。
- ASR：`deepseek-asr`，支持 16-bit PCM WAV 与 Ogg Opus（校验 `OpusHead`），输入上限 8 MiB；由于 `ctx.network.fetch` 会把 FormData 转成字符串，multipart 请求体手工拼接。
- 媒体适配器从 App 自己的 `storage.global` 读取帐号 token；媒体上下文里经 RPC 传来的 signal 可能是普通对象，`usableSignal()` 只把具备 `aborted` 布尔值与 `addEventListener` / `removeEventListener` 的对象当 AbortSignal。

## 身份头与图标

- 平台请求带齐五个 `x-client-*` 头；推理、`/models`、TTS、ASR 请求带 `x-client-platform` 与 `x-client-version`。版本来自构建期注入的 `manifest.version`，调用方自定义 headers 不能覆盖身份头。
- 聊天 provider 图标通过同 id 的静态 provider 贡献 `app:hana-deepseek-account:deepseek-account` 提供；媒体条目同样带 `provider-icon.svg`。静态条目只用于图标与媒体目录，聊天路由仍由 `nativeProviders` 注册的 provider 处理。

## 安全约定

- token / authorization code 不写入日志或错误文本；唯一落点是 `ctx.storage.global` 的 `credential` 键。
- 回调服务的 stdout 只有就绪标记 `DEEPSEEK_OAUTH_READY`；浏览器响应经 `/complete` 放行。
- 出站错误文本一律脱敏；401 / 403 使用固定文案。401 按 token 比对清除本地 grant。
- App 进程不直接 `import("node:http")` 或 `listen`，回调服务运行在受管 runtime 中。
