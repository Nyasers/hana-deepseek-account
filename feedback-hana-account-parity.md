# 让 Hana 的 DeepSeek 账号 provider 更接近 DSH 的账号使用体验

一句话摘要：Hana DeepSeek Account App 已经能用 DeepSeek 帐号登录并作为原生 provider 出字，但宿主 1.6.73-beta 的 App provider 契约还缺退出登录钩子、错误透传、凭据失效通知、模型目录刷新与角标、账号中心承载面和客户端身份元数据，账号体验因此和 DSH 内置的 deepseek-account 有明显差距。

## 背景

- App：`hana-deepseek-account` v0.2.0，`manifest.json:9` 声明 `minAppVersion: "1.6.73-beta"`，通过 `contributes.nativeProviders` 注册 `deepseek-account`（`manifest.json:115-181`），OAuth 登录后提供 `deepseek-flash` 与 `deepseek-v4-pro`，另有 TTS/ASR 媒体适配器。
- 登录方式：调用 DeepSeek 平台 `/auth-api/v0/dsh/auth_init` 与 `auth_exchange`，拿到的帐号令牌只写入 App 自己的 `ctx.storage.global` 的 `credential` 键（`src/index.mjs:38`、`src/index.mjs:636-643`），出站请求带 `x-dsh-auth-token`（`src/index.mjs:723-730`、`src/index.mjs:1264-1279`）。平台令牌没有固定有效期也没有 refresh token，是否有效只看上游 401（`src/index.mjs:47-52`、`README.md:285-290`）。
- 对照对象：DSH（deepseek-harness）的 `packages/account/deepseek-account` 账号服务与 `packages/llm/llm-deepseek` 的模型目录。DSH 在登录态、登出、错误分类、模型列表这些事上由宿主统一处理，Hana 这边的 App 只能依赖宿主提供的契约。
- 核对范围：
  - 宿主 `1.6.73-beta` 安装目录下的 `bundle/index.js`（下文行号均基于该文件）；
  - `@hana/app-sdk` 1.6.73-beta（`vendor/hana-app-sdk/hana-app-sdk.tgz` 解包后的 `dist/app-contract/*.d.ts`）；
  - 本 App 0.4.11 工作树的 `src/index.mjs`、`src/identity.mjs`、`src/model-catalog.mjs`（行号以当前工作树为准）；
  - DSH 位置为 `dshana/vendor/deepseek-harness/packages/...`。

## 问题清单

### 1. 退出登录没有 App 回调

**现状**

- SDK 的 OAuth 实现契约只有 `login` / `refresh` / `toAuth`：`providers.d.ts:227-231`（`AppNativeProviderV2.auth.oauth`）；描述符类型 `AppProviderOAuthDescriptorV2` 只有 `name` / `isSubscription` / `loginLabel`（`providers.d.ts:47-51`）。没有任何 `logout` 钩子。
- 宿主侧同样只有这三个函数：注册校验强制要求这三个回调（bundle `index.js:221946`），暴露给 App 的 RPC 也只有这三个（bundle `index.js:222188-222191`），适配器组装出的 provider 也只有这三个（bundle `index.js:228482-228500`）。
- 因此用户在 Hana「设置 → 模型」退出 DeepSeek 帐号时，宿主只清自己那份凭据；App 写在 `storage.global` 的 `credential` 不会被删（`src/index.mjs:580-587`），也不会调用平台 `POST https://platform.deepseek.com/auth-api/v0/users/logout`。App 侧目前也没有 logout/signOut 逻辑（`src/index.mjs` 中没有相关实现）。
- DSH 的做法：`signOut` 先删本地 grant，再在后台撤销（`deepseek-account/src/index.ts:626-646`）；撤销走 `logout.ts:21-38` 的指数退避重试（默认最多 5 次、首次延迟 1s，`deepseek-account/src/index.ts:88-89`），远端失败不会恢复本地凭据。

**影响**

- 退出后令牌仍留在 App 存储里，平台侧会话也没有撤销。
- 用户若在平台侧改密码或想强制下线，Hana 这边没有任何撤销动作。
- 同一台机器上重新检查存储仍能拿到旧令牌，和「已退出」的界面状态不一致（`README.md:290` 也记了这条限制）。

**期望**

- 在 OAuth 契约里增加可选的 `logout(credential, signal)`，宿主退出登录时调用；或者宿主清除 provider 凭据后发出约定的事件，App 订阅后清理。
- App 收到后删除 `storage.global` 里的 `credential`，并尽力调用平台 logout；失败可后台重试，不阻塞退出流程。

**代码位置**

- 契约：`dist/app-contract/providers.d.ts:47-51`、`:227-231`
- 宿主：`bundle/index.js:221946`、`:222188-222191`、`:228482-228500`
- App：`src/index.mjs:636-643`（唯一写入点）
- DSH：`deepseek-account/src/logout.ts:21-38`、`deepseek-account/src/index.ts:626-646`

### 2. App provider 的错误文案被宿主写死

**现状**

- 宿主流式适配器收到 App 的 `error` 事件时，无条件把 `error.errorMessage` 覆盖成 `"App provider could not complete the request. Check its configuration."`（bundle `index.js:228447`）；当前 App 遇到错误是直接抛异常，走宿主 `catch` 分支，原始 `error.message` 同样被丢弃并换成 `"App provider stream failed"`（bundle `index.js:228458`）。
- App 抛出的异常被 catch 后统一转成 `"App provider stream failed"`（bundle `index.js:228458`），原始 message 只进 `warn` 日志。
- App 其实已经区分了多种错误并给了可读文案：
  - 401 登录失效（`src/index.mjs:1300-1310`）
  - 403 请求被拒（`src/index.mjs:1311-1314`）
  - 其它状态码附脱敏后的上游详情（`src/index.mjs:1315-1323`，脱敏见 `src/index.mjs:126-133`）
  - 媒体路径同理（`src/index.mjs:1615-1624`、`:1648-1649`）
- 这些文案目前都到不了 UI。
- DSH 在 `packages/llm/llm/src/error.ts:17-21` 定义了 `ACCOUNT_QUOTA`、`ACCOUNT_SIGN_IN_REQUIRED`、`ACCOUNT_TOKEN_INVALID` 等错误码；`ui-settings-account` 在收到 `ACCOUNT_QUOTA` 时显示充值指引（`ui-settings-account/src/client/index.ts:308`）。

**影响**

- 登录失效、配额不足、请求参数错误在 Hana 里都只显示一句通用提示。
- 用户不知道要重新登录还是充值，排查只能翻日志。

**期望**

- 宿主保留 App 给出的 `errorMessage`（做长度限制和敏感信息净化后透传）。
- 或在流事件里提供结构化的 `{ code, category, message }`，例如 `AUTH_EXPIRED` / `QUOTA_EXCEEDED` / `BAD_REQUEST`，UI 据此显示重新登录或充值入口。

**代码位置**

- 宿主：`bundle/index.js:228447`、`:228458`
- App：`src/index.mjs:1300-1323`、`:1615-1624`
- DSH：`llm/llm/src/error.ts:17-21`、`ui-settings-account/src/client/index.ts:308`

### 3. 宿主无法接收「OAuth 凭据已失效」通知

**现状**

- 401 时 App 只能删自己的 `storage.global.credential`（`invalidateStoredCredential`，`src/index.mjs:668-685`；调用点 `:1303`、`:1617`），随后 `refresh` / `toAuth` 拒绝工作（`src/index.mjs:687-706`、`:708-733`）。
- 宿主自己保存的那份 OAuth 凭据，App 没有删除入口（`README.md:290`）；契约里也没有主动失效的回调或事件（`providers.d.ts:227-231`）。1.6.73 的 `bundle/index.js` 里没有 `session-expired` 字样。
- 结果：宿主账号摘要仍可能显示已登录，下一次请求才在 `refresh` / `toAuth` 处失败，UI 没有「登录已过期，请重新登录」的提示。
- DSH 的做法：401 或业务码 40003 时清 grant 并 `emit('deepseek-account/session-expired')`（`deepseek-account/src/index.ts:431-446`、`deepseek-account/src/protocol.ts:277`）；UI 通过 `watchExpiry` 订阅（`deepseek-account/src/index.ts:675-692`），事件类型声明在 `deepseek-account/src/types.ts:106`。

**影响**

- 凭据失效后宿主与 App 的状态不一致，用户看到的是「已登录」但请求持续失败。
- 用户必须手动重新登录，且不知道为什么要重登。

**期望**

- 宿主提供 provider 主动失效凭据的接口（如 `ctx.providers.invalidateCredential(providerId, reason)`）。
- 或约定一个错误码：App 在 error 事件里带 `AUTH_EXPIRED` 时，宿主清掉自己那份凭据并刷新账号态。
- 失效后宿主主动通知 UI，提示重新登录。

**代码位置**

- App：`src/index.mjs:668-685`、`:1300-1310`、`:1615-1624`
- 契约：`dist/app-contract/providers.d.ts:227-231`
- DSH：`deepseek-account/src/index.ts:431-446`、`:675-692`、`deepseek-account/src/protocol.ts:277`

### 4. 模型目录能力

**现状**

- 宿主只在用户显式点「读取模型」时调用 App 的 `refreshModels`：`POST /providers/fetch-models` 对 App-native provider 走 `refreshNativeProviderModels`（bundle `index.js:394175-394196`），内部是 `requestExplicit({ force: true })`（bundle `index.js:349490-349503`，注释明确写「Background refreshes never open the network」）。
- 没有首次使用自动加载，也没有定时刷新。
- 宿主适配器里 `allowNetwork: false` 的分支只回放已持久化的 `stored.models`（bundle `index.js:228507-228517`）；联网分支才把 `credential` / `stored` / `force` / `signal` 传给 App（bundle `index.js:228519-228529`）。
- SDK 的 `AppProviderRefreshInputV2` 已经带了 `credential` / `stored` / `allowNetwork` / `force` / `signal`，返回可带 `persist`（`providers.d.ts:195-209`）。
- 模型对象没有 badge：`AppProviderModelV2` 只声明 `id` / `name` / `api` / `baseUrl` / `reasoning` / `input` / `contextWindow` / `maxTokens` / `cost` 等字段（`providers.d.ts:26-40`）；1.6.73 的 `bundle/index.js` 里没有同时出现 `badge` 与 model 的代码行，模型选择器没有角标渲染。
- 本 App 的 `refreshModels` 已经会带账号令牌请求 `GET https://api.deepseek.com/models`，并把结果映射成内置模型表里的条目（`src/index.mjs:1984-2037`，映射逻辑在 `src/model-catalog.mjs:39-138`）；但只有宿主显式调用时才会执行，失败返回 `undefined` 让宿主保留旧列表（`src/index.mjs:2011-2016`、`:2033-2036`）。
- DSH 的做法：
  - `GET /models` 带账号 token（`llm-deepseek/src/listing.ts:1`、`:22-25`）；
  - 按凭据分作用域缓存，首次访问等待结果，过期后后台刷新（`llm-deepseek/src/listing-cache.ts:91-94`、`:114-116`）；
  - 默认 10 分钟刷新一次（`llm-deepseek/src/listing-config.ts:9`，`DEFAULT_MODELS_MAX_AGE_MS = 600_000`）；
  - 刷新失败保留上一份目录（`llm-deepseek/src/listing-cache.ts:170`、`:222`）；
  - 角标取 `client_metadata["deepseek-harness"].badge`（`llm-deepseek/src/listing.ts:143`、`:150-169`；产品名见 `llm/llm/src/attribution.ts:60-65`）。

**影响**

- 平台新增/下架模型或调整限额后，用户必须手动点「读取模型」；不点就一直是安装包里的旧列表。
- 模型选择器里无法显示平台下发的角标（如新模型、限时标记）。
- 按凭据隔离的模型目录没有宿主侧持久化，换账号后容易沿用旧账号的模型列表。

**期望**

- 首次使用（或首次登录后）自动触发一次联网刷新，并允许 App 请求后台定时刷新（或宿主按 TTL 自动调 `refreshModels`）。
- 模型对象支持可选 `badge`（文本 + 语气），并在模型选择器渲染。
- 宿主持久化模型目录时按凭据/账号隔离（例如以凭据摘要为 key），换账号不沿用旧目录，刷新失败保留上一份。

**代码位置**

- 宿主：`bundle/index.js:349490-349503`、`:394175-394196`、`:228507-228529`
- 契约：`dist/app-contract/providers.d.ts:26-40`、`:195-209`
- App：`src/index.mjs:103`、`:1984-2037`；`src/model-catalog.mjs:39-138`
- DSH：`llm-deepseek/src/listing.ts:1`、`:143`、`:150-169`；`listing-cache.ts:91-94`、`:170`、`:222`；`listing-config.ts:9`

### 5. 账号中心承载面缺失

**现状**

- App SDK 的 manifest 只有 `contributes.settings`（App 自己的设置页 schema/ui，`manifest.d.ts:61-74`、`:206`），没有账号资料/余额/通知/登出确认的挂载点；`HanaPluginContextV2` 也没有账号中心相关成员（`context.d.ts:1052-1098`）。
- 宿主「设置 → 模型」只显示登录状态，不展示账号资料。
- DSH 的账号中心能显示：
  - 名称头像与脱敏手机号/邮箱（`deepseek-account/src/details.ts:28-35`）；
  - 充值余额与赠金余额（`deepseek-account/src/details.ts:55-58`）；
  - 通知轮询与已读上报（`deepseek-account/src/notifications.ts:53-98`）；
  - 退出前若有运行中任务先确认（`deepseek-account/src/index.ts:655-668`，UI 侧 `ui-settings-account/src/client/index.ts:257-263`）。
- 这些能力本 App 目前一个都做不了：没有可挂载的 UI 位置。

**影响**

- 用户看不到当前登录的是哪个账号，也无法在 Hana 内查看余额和平台通知。
- 退出登录没有确认环节，正在运行的任务会被直接打断。

**期望**

- 宿主提供账号中心的 UI 插槽（资料、余额、通知、退出确认）。
- 或者至少提供一个设置页自定义只读状态块的入口，让 App 能渲染自己的状态组件，展示账号名、脱敏联系方式、余额和通知。

**代码位置**

- 契约：`dist/app-contract/manifest.d.ts:61-74`、`:206`；`dist/app-contract/context.d.ts:1052-1098`
- DSH：`deepseek-account/src/details.ts:28-35`、`:55-58`；`deepseek-account/src/notifications.ts:53-98`；`deepseek-account/src/index.ts:655-668`；`ui-settings-account/src/client/index.ts:257-263`

### 6. 账号模型请求的身份头

**现状**

- DSH 对使用账号 token 的请求带 `x-client-platform` 和 `x-client-version`（`deepseek-account/src/index.ts:535-538`，实现见 `deepseek-account/src/client-identity.ts:19-21`）；平台请求带五个 `x-client-*` 头（`deepseek-account/src/client-metadata.ts:30-37`）。
- Hana App SDK 的上下文没有宿主版本、平台、语言等元数据（`context.d.ts:1052-1098` 的成员列表里没有），App 只能自己猜：
  - 平台请求的五个头由 `src/identity.mjs:46-59` 拼出，其中平台来自 `process.platform`（`:25-30`）、语言来自 `Intl.DateTimeFormat`（`:5-22`），版本号来自构建期注入的 `manifest.version`（`:33-35`），源码直跑时退回 `0.0.0`；使用处在 `src/index.mjs:183-193`。
  - 推理请求（`/v1/messages`）和 `/models` 请求通过 `clientIdentityHeaders` 只补了 `x-client-platform` 与 `x-client-version`（`src/index.mjs:1270`、`:2005`；实现 `src/identity.mjs:38-43`）。
- 平台侧的版本统计、灰度、客户端识别拿到的都是 App 推断的值，不是宿主真实版本/平台/语言；宿主本身的版本号 App 根本拿不到。

**影响**

- 平台无法按真实宿主版本/平台做灰度或问题定位。
- 每个 App 都要自己维护一份平台/语言推断逻辑，且和宿主界面语言可能不一致。

**期望**

- 在 App SDK 上下文或 provider 注册参数里暴露宿主版本、平台（win32/darwin/linux 及 desktop/web）、语言与时区。
- 或由宿主在转发账号 token 请求时统一注入 `x-client-*` 头。

**代码位置**

- 契约：`dist/app-contract/context.d.ts:1052-1098`
- App：`src/identity.mjs:5-59`、`src/index.mjs:183-193`、`:1270`、`:2005`
- DSH：`deepseek-account/src/index.ts:535-538`、`client-identity.ts:19-21`、`client-metadata.ts:30-37`

### 7. OAuth 首次登录后 App-native provider 的模型选择被初始化成空列表

**现状**

- 宿主 OAuth 登录完成时调用 `onProviderConnected(providerId, { initializeModels })`；首次登录（尚无凭据 `_hn()` 返回 false）时 `initializeModels` 为 `true`，随后调用 `providerRegistry.initializeChatModelSelection(providerId)`（1.6.73 `bundle/index.js` 400395-400529、340977-341000）。
- `initializeChatModelSelection()` 调用 `getInitialChatModelEntries(r)`。该函数只从 `model-catalog.v2.json` 的 `defaults` 块取推荐模型（`CEe()` / `listCatalogDefaultModels`），注释明确说明“插件自带的模型数组不参与初始推荐”。App-native provider 的 id（`app:hana-deepseek-account:deepseek-account`）不在宿主内置 `defaults` 中，因此返回空数组。
- 初始化逻辑随后仍写入 `provider-catalog.json`：`models_selection: "explicit"`、`models: []`。设置页读取 explicit selection 后显示 0 个模型，并给出「请补全 API Key / Base URL，并添加或读取模型」；点击「删除提供商」清掉该 provider 记录后，才会回退显示原生 provider 的 `getModels()` 两个模型。
- 这个问题与 App 是否为聊天 provider 声明静态图标条目无关：实测带静态图标条目时只要 `provider-catalog.json` 没有该 provider 的 explicit 记录，设置页仍显示 `models=2`；代码路径上 `initializeChatModelSelection()` 的推荐模型只取自 `model-catalog.v2.json` 的 `defaults`，不读取静态 provider 条目，因此移除图标条目也无法避免写入空 explicit 记录。
- 另外，`contributes.nativeProviders` 的描述符白名单没有 `icon`，`providerIcons` 只从 `contributes.providers` 的静态条目生成；所以带图标的 App 必须声明同 id 的静态条目，但该静态条目不是空模型问题的原因。

**影响**

- 任何使用 App-native provider 且依赖 `refreshModels`/动态目录、没有宿主内置 `defaults` 的 App，在首次 OAuth 登录后都会出现空模型列表，用户必须手动点一次「删除提供商」才能用。
- `initializeChatModelSelection()` 的语义是「连接时自动启用推荐模型」，但对于没有内置推荐的 App-native provider，写入 `explicit: []` 等价于把用户模型选择永久锁死为空，而不是保留默认。

**期望**

- `initializeChatModelSelection()` 在 catalog 没有该 provider 的 `defaults` 时，应跳过写入（保留 provider 自己的 `getModels()` / discovery 目录），或回退到 `getDefaultModelEntries()` / 首次 `refreshModels()` 的结果，至少不要写入空 `models: []`。
- 同时给 `contributes.nativeProviders` 增加 `icon` 字段，或让 `providerIcons` 也能接受 native provider 的自定义图标，避免 App 为了图标额外声明同 id 静态条目。

**代码位置**

- 宿主：`bundle/index.js` 25836-25878（`model-catalog.v2.json` defaults）、25959-25963（`CEe`）、340963-340979（`onProviderConnected`）、347690-347720（`initializeChatModelSelection`）、347614-347690（`getInitialChatModelEntries` / `_activeNativeModelEntries`）、400370-400529（OAuth start / callback / poll）
- App：`manifest.json`（聊天 provider 静态条目用于图标）、`README.md` §3.7

### 8. App provider 流没有自定义卡/结构化过程事件，无法在不进模型上下文的前提下展示搜索与抓取

**现状**

- App provider 的流事件类型只有 `start` / `text_start` / `thinking_start` / `toolcall_start` / `text_delta` / `thinking_delta` / `toolcall_delta` / `text_end` / `thinking_end` / `toolcall_end` / `done` / `error`（`providers.d.ts:164-188`；宿主序列化白名单也一致）。没有卡片、自定义块、搜索/抓取步骤或 citation 事件。
- `session:send-custom` 在会话正在流式时，即使 `triggerTurn: false`，宿主也会把消息排进当前正在跑的回合并进入模型上下文，同时需要 `app/session.start-turn`；会话空闲时 `triggerTurn: false` 才只记历史（`APPS.md`「会话动词」与「不触发新回合」章节；`bundle/index.js:366668-366720`）。
- `session:append-entry` 不进模型上下文，但聊天记录里不展示，也不进 `messageRenderers` 渲染通道（`APPS.md:948, 1521-1523`）。`messageRenderers` 只对 `display: true` 的 custom message 生效，且仍需 `app/sessions.manage` 才能写宿主会话。
- 结果：App 想在过程流中展示 `deepseek_web_search` / `deepseek_read_url` 的查询、打开页面、来源，只能伪造 thinking 块（会进上下文再过滤），或者等回合结束后写一条显示卡（不是流内实时过程）。

**影响**

- 非思考类信息（搜索词、网页标题、URL、抓取正文摘要）只能伪装成模型思考，污染思考区语义，并在历史回传时依赖过滤。
- 无法像 DSH / DeepSeek 官方 chat 那样在生成中实时展示搜索、打开页面、来源卡片而不进入模型上下文。

**期望**

- 给 App provider 流增加「宿主渲染的卡片/过程块」事件，或增加结构化的 server tool / citation 事件，明确不进入模型上下文、不参与下一轮历史。
- 或者允许流式期间 `session:send-custom` 带 `triggerTurn: false` 只做展示、不进入当前回合上下文（例如显式 `displayOnly` 选项），并配套最小化的会话写权限。

**代码位置**

- 宿主：`providers.d.ts:164-188`、`bundle/index.js:222070`（流事件白名单）、`bundle/index.js:366668-366720`（send-custom）、`bundle/index.js:366720-366750`（append-entry）、SDK `_ui-protocol.d.ts:1189-1198`（messageRenderers）
- App：`src/index.mjs` 当前合成 `hdsa-server-trace` thinking 块的搜索/抓取过程路径、`manifest.json` 媒体/聊天 provider 贡献

## 建议优先级

1. **P0：错误透传（问题 2）+ 凭据失效通知（问题 3）**
   改动小、收益直接，能立刻解决「登录失效/配额不足只能看日志」和「UI 显示已登录但请求全失败」的困惑。
2. **P1：logout 钩子（问题 1）**
   退出登录时能真正撤销令牌并清掉 App 存储，涉及安全与隐私，建议紧跟 P0。
3. **P2：模型目录与 badge（问题 4）**
   首次/定时刷新、按凭据隔离的持久化、角标显示。SDK 的刷新入参已经具备，App 侧也会拉 `/models`，主要是宿主调度与 UI 渲染。
4. **P3：账号中心（问题 5）与客户端身份头（问题 6）**
   前者是较大的 UI 工程，短期可先给只读状态块入口；后者可在 SDK 暴露元数据后由 App 自己补齐，也可以由宿主统一注入。

## 核实说明

- 以上「现状 / 代码位置」均通过读对应版本的源码或类型定义确认；宿主行号来自 1.6.73-beta 的 `bundle/index.js`，App 行号来自当前工作树（v0.4.11 加未提交改动）。
- 标为「期望 / 建议」的部分是需求，不代表宿主已有实现。
- 有一处与最初印象不同：SDK 里 OAuth 的类型名不是 `AppProviderOAuthV2`，而是 `AppNativeProviderV2["auth"]["oauth"]` 与 `AppProviderOAuthDescriptorV2`（`providers.d.ts:47-51`、`:227-231`），两者都只有 `login` / `refresh` / `toAuth`。
- 本文不包含任何真实 token、账号标识或需要真实账号数据才能复现的例子。
