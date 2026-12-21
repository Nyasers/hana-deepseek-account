# Hana DeepSeek Account — DeepSeek 帐号 Hana Provider App

把 DeepSeek 帐号登录接进 HanaAgent，作为一个**原生模型提供方**（`contributes.nativeProviders`）与**语音能力提供方**（TTS / ASR 媒体适配器），并在使用本 App 提供的 `deepseek-flash` 时启用 DeepSeek 的**服务端 Web Tools**。

> 命名：`id` 与目录都是 `hana-deepseek-account`（Hana 自身器官走 `hana-` 族，参照 `hana-builder`；app id 只允许小写字母、数字、点、下划线、单连字符），显示名 `Hana DeepSeek Account`，日志标记是 `hdsa`。

源码在 `src/`，构建产出 `dist/`（它本身就是安装根，不再套 `<id>/` 一层）。SDK 走裸包名 `@hana/app-sdk/server`（devDependency，真身是 vendor 里的 tgz），构建期由 esbuild 内联；安装包里没有 `sdk/`，也没有任何需要现场解析的裸包名。

```
pnpm install
pnpm run release        # build + pack，产物落 releases/
```

| 命令 | 作用 |
| --- | --- |
| `pnpm run build` | esbuild 把 `src/index.mjs` 与内联的 SDK 打成 `dist/bin/index.mjs`（压缩） |
| `pnpm run pack` | 把 `dist/` 打成 zip + 市场 entry，落 `releases/` |
| `pnpm run release` | 上面两步 |
| `pnpm run check` | 只校验交付树（断言文件齐备、无裸包名），不写产物 |
| `pnpm run icon` | 把 `icon.svg` 光栅化成 `assets/icon-256.png`（entry 用） |
| `pnpm run sync:vendor:sdk` | 宿主升级后同步 vendor 里的 SDK 快照 |

打包脚本是自建的（`scripts/pack.mjs`），不复用宿主那套 `extension-pack.mjs`：后者除 zip 外还会产出市场投稿 metadata，且它的 `entry.json` 里的图标需要 sharp 现转。本实现只用 `node:zlib` / `node:crypto`，**CI 里无任何外部依赖**：那张 256×256 图标是 `assets/icon-256.png`，随仓库提交（改图标时跑一次 `pnpm run icon`）。

`minAppVersion` 在 build 时从 `vendor/hana-app-sdk/source-manifest.json` 的 `packedVersion` **现场写入产物**，不靠人手同步：SDK 快照是哪个宿主版本打的，就要求哪个宿主版本。两处数字一旦不一致，宿主要么直接拒装，要么让老宿主跑起一个用新接口写的 App。

许可证是 MPL-2.0（见 `LICENSE`，随包分发），SPDX 标识也写进 entry 的 `license` 字段。

不把 SDK 解包成 `sdk/` 塞进包：那份手抄快照会随宿主升级静默漂移（实测已落后，缺 `media:generate-speech`），且把一个构建期依赖变成了源码树的一部分。

---

## 1. 这是什么

- **一个 OAuth 登录流程**：DeepSeek 平台 PKCE（S256）+ 本机 loopback 回调，回调服务跑在宿主受管 runtime 里。
- **一个原生 provider**：把 `streamSimple(model, context, options)` 的 payload 翻译成 DeepSeek Messages（Anthropic 兼容）SSE，再翻译回宿主消费的流事件。
- 提供两个模型：`deepseek-flash`（DeepSeek-V4.1-Flash）、`deepseek-v4-pro`（DeepSeek-V4-Pro）。
- 提供一个媒体 provider 贡献（`app:hana-deepseek-account:deepseek-account-media`，`authType: "none"`），暴露 DeepSeek TTS（`deepseek-tts`，`stella` / `tide` 音色，显示为 `海星（女声）` / `暗潮（男声）`，`wav` / `pcm`，默认 `wav`）与 DeepSeek ASR（`deepseek-asr`，16-bit PCM WAV / Ogg Opus，≤8 MiB）。媒体适配器从 App 自己的 `storage.global` 读帐号令牌，不依赖宿主代传密钥。
- **服务端 Web Tools（固定启用）**：只在使用本 App 的 `deepseek-flash` 时，在 Messages 请求的 `tools` 里声明 `deepseek_web_search` 与 `deepseek_read_url`，由 DeepSeek 服务端执行搜索与读链接；`deepseek-v4-pro` 不注入。不再注册 `deepseek_search` / `deepseek_fetch` / `deepseek_ocr` 等 App 工具，也没有对应设置开关。

### 文件

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | v2 清单；`contributes.nativeProviders` 里的 descriptor 与 `index.mjs` 里 `ctx.providers.register` 传的逐字段一致 |
| `icon.svg` | 顶层身份图标：静态 SVG，无 script/animation/@import/外链 |
| `ui/provider-icon.svg` | provider 列表图标：`contributes.providers[].icon` 指向 `ui/` 下的相对路径（复制自 DSHana 的 `ui/page-icon.svg`；`currentColor` 单色，宿主按遮罩随主题着色） |
| `LICENSE` | MPL-2.0 许可文本（随包分发） |
| `src/index.mjs` | 入口：`defineApp` 注册 provider 与 TTS / ASR 媒体适配器；含 `login` / `refresh` / `toAuth` / `stream` / `streamSimple` / `submit` / `synthesizeStream` / `transcribe` |
| `src/identity.mjs` | DeepSeek 客户端身份头：平台请求五个 `x-client-*` 头，账号 token 推理请求带 platform + version；版本取构建期注入的 manifest.version |
| `src/model-catalog.mjs` | 解析 `GET /models` 响应：按内置模型映射名称、上下文、输出上限和输入模态，过滤不可用条目 |
| `src/runtime/oauth-callback.mjs` | 受管 runtime 里的本机回调服务（纯 `node:http`）；合法回调挂起，等 App 通过 `/complete` 通知后跳转官方完成页或返回失败页；产物落 `bin/` |
| `build.mjs` | esbuild 构建 → `dist/` |
| `scripts/pack.mjs` | 自建打包（zip + entry）→ `releases/` |
| `assets/icon-256.png` | entry 用的 256×256 图标（`pnpm run icon` 生成，随仓库提交） |
| `releases/*.zip` | 可安装包（不进 git） |

### 装法

把 `releases/hana-deepseek-account-v0.2.0.zip` 装上（市场或宿主 HTTP 的本地安装流程 stage → confirm）。也可以直接把 `dist/` 当安装目录用。

安装后需要在 **设置 → 应用 → 应用能力** 里授予：

- `app/provider.provide`（注册原生 provider）
- `app/provider.auth`（本 App 的认证生命周期）
- `app/media.provide`（注册 TTS / ASR 媒体适配器；1.6.73 的媒体注册闸门）
- `app/runtime.execute`（起受管 runtime）
- `app/runtime.local-machine`（Windows 上 `scoped` 不可用；`native` 需一次性管理员初始化，故不用。见 §3.1）
- `app/runtime.network`（见下面 §3.1，**实测必须**）

当前版本不再申请 `app/process.spawn`：端口探针子进程已移除，改为在临时端口段随机取候选端口、由受管回调服务实际 bind，失败则换号重试。`network.allowLocalhost` 也已删掉（`ctx.network.fetch` 只访问两个公网域名，回调服务走 `ctx.runtime.fetch`）。

> 登录仍需要本机回调服务：浏览器不再展示自定义 callback 页面（收到回调后由服务 302 到官方 `/dsh/authorized`），但 `127.0.0.1:<port>/oauth/callback` 仍要接收授权码，所以 `app/runtime.execute`、`app/runtime.local-machine`、`app/runtime.network` 三项保留。

并在 **设置 → 模型** 里完成一次「登录 DeepSeek 帐号」。

服务端 Web Tools 固定开启：使用本 App 的 `deepseek-flash` 时，请求自动声明 `deepseek_web_search` 与 `deepseek_read_url`；`deepseek-v4-pro` 不声明。不再注册 App 工具，也没有额外的应用设置项。

---

## 2. 结论清单

### 2.1 已跑通（有实测证据）

| 项 | 证据 |
| --- | --- |
| `validate_app.mjs --dir --json` | `{"ok":true,"issues":[],"summary":{"errors":0,"warnings":0}}`，exit 0 |
| `validate_app.mjs --archive --json` | `{"ok":true,"issues":[],"summary":{"errors":0,"warnings":0}}`，exit 0 |
| `validate_app.mjs --dir --json --smoke` | 未通过：隔离 smoke 宿主的权限台账只放行少数能力，不授予 `app/media.provide`，返回 `SMOKE_APPHOST_FAILED`；静态校验与真机装载均正常 |
| `scripts/pack.mjs` 取代宿主打包器 | 宿主那套 `pack_app.mjs` 产出 `dist-extensions/`；本项目用自建脚本 → `releases/` |
| `auth_init` 真实探针 | HTTP 200，`code=0 / biz_code=0`，拿到 `authorize_url` / `authorize_id` / `expires_in`；`authorize_url` 为 `https://platform.deepseek.com/dsh/authorize?...`，`auth_cancel` 返回 `code=0 / biz_code=0`；当前 `x-client-version: 0.2.0` 被平台接受 |
| 假 token 打 `/v1/messages` | HTTP 401，`{"error":{"message":"Authentication Fails (invalid dsh token) ...","type":"authentication_error",...}}` |
| `oauth-callback.mjs` 独立起得来 | `node bin/oauth-callback.mjs <port>`，stdout 精确输出 `DEEPSEEK_OAUTH_READY` |
| `/status` 行为 | 未回调时 `200 {"pending":true}`；收到回调后 `200 {"code":"...","state":"..."}` |
| `/oauth/callback` 行为 | 合法 code 先挂起浏览器响应；`/status` 返回 `code` / `state`；App `auth_exchange` 后 `POST /complete {ok:true,redirectUrl}` 得到 `302` 到官方 `/dsh/authorized` 页，失败为带转义文案的失败页；重复请求 `410`；未知路径 `404` |
| 流事件映射 | 用假宿主跑通 6 个事件（`start` / `thinking_delta` / `text_delta`×2 / `toolcall_end` / `done`），**逐个通过宿主 `FWr` 等价校验** |
| 出站请求体 | 生成的 body 与 `dsh-llm-deepseek` 的 `serialize()` 同形（`stream` / `thinking` / `output_config.effort` / `input_schema` / `tool_result`） |
| 登录编排 | 假宿主下验证：PKCE challenge/verifier 各 43 字符、`state` 独立、`device_code` 通知、回调 runtime 在 `finally` 里停掉、回调服务起不来时降级为粘贴兜底、state 不匹配即失败（回调服务与手动粘贴均校验 state） |
| `refresh` / `toAuth` | `refresh` 回读 storage 中的 grant 并返回；grant 已清时抛错，不再回写旧凭据。`toAuth` 回 `{ baseUrl, headers: { "x-client-platform", "x-client-version", "x-dsh-auth-token", "anthropic-version" } }`，grant 已清时拒绝生成认证头 |
| 登录失效 | 401 仅在存储 token 与本次请求 token 相同时删除 `credential` 并抛固定文案，403 保留 grant；TTS / ASR 的 401 同样按 token 比对，聊天与媒体不会误删新登录 |
| TTS / ASR 媒体适配器 | 模拟宿主测试通过：TTS `submit` 写 WAV / PCM 文件并返回文件名，`synthesizeStream` 产出 `start`/`audio`/`done`（按 2 MiB 切块、总量 50 MiB 上限），ASR 以手拼 multipart 上传 WAV / Ogg Opus 并解析 `text`；401 清 credential、403 保留，日志不含 token |
| 服务端联网搜索 / 读链接真机请求（0.3.x 历史） | 通过：真实帐号令牌直调 provider，`deepseek-flash` 自动发起搜索并总结；旧 0.3.x 的 App 工具与开关现已移除 |
| 真机媒体注册（0.2.0） | 宿主安装并确认后 `runtimeState = loaded`；6 项能力全部 `allowed`（含 `app/media.provide`）。`GET /api/media/speech/providers` 出现 `app:hana-deepseek-account:deepseek-account-media`，`deepseek-tts` 的 `adapterAvailable: true`、`streaming: true`；`GET /api/speech-recognition/providers` 同 provider 出现 `deepseek-asr` 且 `adapterAvailable: true` |
| thinking 历史回传 | 带 `thinkingSignature` 的 thinking 块、toolCall、`is_error` 的 tool_result 都正确落到 wire body |
| 图片输入 | `{type:"image",data,mimeType}` → `{type:"image",source:{type:"base64",media_type,data}}` |

### 2.2 真机验证（用户参与，已通过）

| 项 | 结果 |
| --- | --- |
| **真实登录** | 通过。浏览器授权 → 本机回调接住 code → `auth_exchange` 落库 |
| **真实推理** | 通过。日志：`toAuth` → `streamImpl` → `stream start` → `upstream HTTP 200` → `stream done reason=stop` |
| 真机安装（0.4.0） | 通过。`version = 0.4.0`、`runtimeState = loaded`、无 `runtimeError`；7 项能力全部 `allowed`；`settings-schema` 返回 404；无 App 工具注册（当时历史状态；当前为 6 项能力） |
| 真机会话复测（0.4.0 历史） | 通过：临时会话指定 `app:hana-deepseek-account:deepseek-account` / `deepseek-flash`，发送“搜一下最近的AI新闻，简短列两条”，服务端 Web Tools 实际执行搜索并打开页面，回答末尾附检索过程与参考来源；无 `streamSimple failed`；临时会话已归档删除。 |
| 检索过程分步展示（0.4.3） | 通过：`server_tool_use` / `web_search_tool_result` / `web_fetch_tool_result` 到来时，为每一步创建一个独立 `thinkingSignature = "hdsa-server-trace"` 的 thinking 块并依次发送 `thinking_start` / `thinking_delta` / `thinking_end`；临时会话得到 10 个独立步骤块，正文不含检索过程与参考来源；下一步请求已过滤这些合成块并正常返回 `ok`；临时会话已归档删除。 |
| 宿主工具调用（0.4.5） | 通过：从 system 消息的 `toolsAdded` 提取 17 个宿主工具并写入上游 `tools`；临时会话要求用 `read` 读取本地文件，返回 `reason=toolUse`，宿主执行后再次请求并返回正确文件首行；临时会话已归档删除。 |
| 完整请求/响应透传（0.4.7） | 通过：请求侧补齐 `tool_choice`、`top_p`、`stop_sequences`、`metadata.user_id`、`samplingParams`、自定义 headers、`timeoutMs`、`onResponse`；响应侧补捕获无名 error 帧、要求 `message_stop`、拼接 `signature_delta`。临时会话先完成 `read` 工具调用，再完成带 17 个客户端工具与 2 个服务端 Web Tools 的搜索回答；`validate-app` 与 `pack --check` 通过。 |
| 中间 system 消息透传（0.4.8） | 已实现：首个非空 system 消息仍进入顶层 `body.system`，后续 system 消息按原位置转为 `messages` 的 system 条目；普通临时会话回归通过；宿主当前测试会话未产生中间 system 消息，未直接真机触发该分支。 |
| document / 延迟工具字段透传（0.4.9） | 已实现：`document` 内容块、`tool_reference` / `toolReference`、工具 `defer_loading` 字段均可透传；宿主当前会话没有这些声明，未直接真机触发。 |
| 版本回退与媒体名称（0.2.0） | 通过：`manifest.json` 与 `package.json` 版本设为 `0.2.0`，媒体 provider `app:hana-deepseek-account:deepseek-account-media` 的 `displayName` 改为 `DeepSeek Account Media`；`validate-app --dir`、`--archive` 均 `ok:true`，`pack --check` 通过，28 项单测通过。 |
| 回收子进程权限（0.4.14） | 通过：移除 `src/bin/port-probe.mjs` 与 `app/process.spawn`，改为随机临时端口 + 受管回调服务 bind 失败换号重试；`network.allowLocalhost` 删除；`validate-app --dir`、`--archive` 均 `ok:true`，`pack --check` 通过，28 项单测通过。 |
| 聊天 provider 图标恢复（0.4.13） | 通过：恢复与 native provider 同 id 的聊天静态 provider 贡献（`provider-icon.svg`），与媒体静态条目共存；安装后 `0.4.13` `loaded`，`/api/providers/summary` 返回 `models=2`、`config_status=ok`、`logged_in=true`，`providerIcons` 同时包含聊天与媒体两个 provider；`validate-app --dir`、`--archive` 均 `ok:true`，`pack --check` 通过。 |
| 账号目录刷新与身份头（0.4.11） | 通过：`node --test tests/*.test.mjs` 28 项全过；宿主 `POST /api/providers/fetch-models` 真实调用返回两模型，日志 `refreshModels ok models=2 skipped=0 problems=0`；临时会话 `deepseek-flash` 返回 `ok`，TTS preview 200 `audio/wav`，ASR ready；`validate-app --dir`、`--archive` 均 `ok:true`；安装后 `0.4.11` `loaded`。 |
| 多工具并行结果合并（0.4.10） | 通过：同一 assistant 消息返回 `read` 与 `exec_command` 两个 `tool_use`，宿主产生两条 `toolResult` 后，下一次请求把两条 `tool_result` 合并到紧随其后的同一条 user 消息，DeepSeek 返回 HTTP 200 并正常生成最终回答；`validate-app --dir`、`--archive` 均为 `ok:true`；临时会话已删除。 |
| 宿主 system prompt 传递（0.3.9） | 通过：真机日志 `roles=system:28486,...`、`sysChars=28486 sysTime=1`，确认 `context.messages` 首项的系统提示词已写入上游 `body.system` 并从对话消息中剔除；临时会话问日期返回“2026年12月20日，星期日”，会话已归档删除。 |
| 缓存友好的消息体（0.3.10） | 通过：移除每轮追加的 `<system-reminder>` user 消息，消息数只随宿主原始消息增长；临时会话按宿主 system prompt 里的会话开始时间问日期，返回“2026年12月20日，星期日”；临时会话已归档删除。 |
| 真机会话复测（0.3.2，历史） | 通过：临时会话指定 `app:hana-deepseek-account:deepseek-account` / `deepseek-flash`，发送“搜一下最近的AI新闻”，服务端深度搜索产生多段 thinking 与搜索结果块，最终正常返回两条新闻，无 `streamSimple failed`；临时会话已归档删除。 |
| 真机媒体注册（0.2.0） | 通过。`version = 0.2.0`、`runtimeState = loaded`、无 `runtimeError`；语音与 ASR 目录路由都已列出本 App 的模型 |
| TTS / ASR 真实请求 | 通过。`/api/media/speech/preview` 走本 App 的 `synthesizeStream`，返回 200 `audio/wav`（401,324 字节，cache miss，RIFF/WAVE 头）；把该 WAV 交给 `/api/speech-recognition/transcribe`（`providerId = app:hana-deepseek-account:deepseek-account-media`、`modelId = deepseek-asr`）返回 `status: ready` 且转写文本与合成文本一致；`/api/media/speech/generate` 走 `submit`，任务终态 `done` 并产出 `speech-*.wav` |
| 受管 runtime 就绪与端口 | 通过。随机临时端口 → `service ready`（0.4s 量级），多轮登录稳定 |
| 端到端 `streamSimple` | 通过。宿主真实消费了流事件，会话正常产出回复 |

仍然**只能靠用户参与**的部分：首次授权必须有人在浏览器里点同意。自动化测不了那一步。

---

## 3. 实现要点与踩坑

这一节记的是「看上去能行、实际不行」的那些地方。每一条都是实测或读码确认过的，不是推测。

### 3.1 runtime profile 只能用 `local-machine`

`native` / `local-machine` 都强制要求 `network: "external"`（宿主硬校验）；而 Windows 上 `supportsLoopback` 恒为 `false`，所以 `loopback` 也不成立。

`native` 在 Windows 上还需要一次性**管理员**初始化本机沙箱身份：

```
hana-win-sandbox.exe --initialize-native-identity --native-identity-home <HANA_HOME>
```

未初始化时 `runtime.start` 直接失败（Win32 740）。所以本 App 用 `local-machine`（能力词换成 `app/runtime.local-machine`，不再要 `app/runtime.native`）。

> 代价（如实记）：`local-machine` 的 `enforcement` 是 `none`——这个受管进程以**当前用户身份**运行、**没有文件系统隔离**。它实际只监听 `127.0.0.1` 并转交一次回调。换回 `native` 能收紧，代价是每台机器做一次管理员初始化。

### 3.2 `storage.global.set` 是同步返回 void，不是 Promise

`context.d.ts` 里是 `readonly set: (key: string, value: unknown) => void`。

所以 `await set(...).catch(...)` 会抛 `TypeError: Cannot read properties of undefined (reading 'catch')`。已经改用 `try { set(...) } catch {}`。

### 3.3 `toolcall_end` 的 `toolCall` 必须带 `type: "toolCall"`

宿主校验器要求 `t.toolCall.type !== "toolCall"` 就判非法，整个事件被拒并抛 `App provider emitted an invalid or oversized stream event`。已按校验器补上。

### 3.4 `minAppVersion` 跟 SDK 快照走

不手写。build 时从 `vendor/hana-app-sdk/source-manifest.json` 的 `packedVersion` 写进产物。
当前值 `1.6.73-beta`（SDK 1.1.111-beta → 1.6.73-beta）。手写的风险是两处数字会漂：宿主要么按旧值放行一个用新接口写的 App（运行期才报错），要么按新值拒装本可以跑的包。

### 3.5 错误信息绝不回显响应体

`auth_exchange` 的成功响应里含 `token`，失败响应也可能回显请求片段；`/v1/messages` 的 401 message 里确实带 `****robe` 这样的 key 片段。

所以平台调用失败时只回 `HTTP status + code + biz_code`，401 用固定文案指向「重新登录」。这与 §4.4 的安全约定同一条线。

### 3.6 两个次要观察（未改，记录备查）

- **`network.allowLocalhost: true` 已删。** `ctx.network.fetch` 只打两个公网域名；回调服务走 `ctx.runtime.fetch`（受管服务代理），不经 manifest 的 `network` 白名单。0.4.14 起已从清单移除该键。
- **`cost` 全 0 是占位，不是「免费」。** DeepSeek 没公开这两个模型的单价，所以四个字段都是 0。用量统计里的费用列会显示 0，**不代表不花钱**；真实计费以平台账单为准。

### 3.7 provider 图标：静态 provider 贡献带进去

1.6.73 的 SDK 只给 `contributes.providers[]` 加了可选 `icon`（`ui/` 相对路径的静态 png / webp / svg）；`contributes.nativeProviders` 的 `AppProviderDescriptorV2` 白名单仍没有图标位，`validateAppProviderDescriptorV2` 仍只收 `id/name/models/auth/refreshModels/filterModels/fetchDeferred/cancelDeferred`。

宿主前端的 `provider-icon-registry` 按 provider id 精确查图标；图标表来自 `/api/apps/ui-contributions` 的 `providerIcons`，其 key 就是 `contributes.providers[].id`。所以清单里额外声明一条静态 provider 贡献：`id` 写本 App 的规范 id `app:hana-deepseek-account:deepseek-account`，`authType` 写 `oauth`，`icon` 写 `provider-icon.svg`（在 `ui/` 下）。

装载顺序（1.6.73 源码）：先 `ensureRunning()` 让 App 的 `apply` 跑到 `ctx.providers.register`（此时 coordinator 的 `admitted` 还是 `false`，只记回调不发注册表），再登记 `contributes.providers` 静态条目并计算 `providerIcons`，最后 `providerCoordinator.admit()` 发布 native provider。同 App 同 id 的发布覆盖静态条目，所以最终注册表里仍是原生 provider，图标映射保留在应用记录里供前端读取；实测静态图标条目不会导致设置页模型列表为空。

图标文件用的是 DSHana 的 `page-icon.svg`（DeepSeek 鲸鱼标，`currentColor`，宿主 `provider-icon-registry` 用遮罩渲染，能跟主题变色）；此前那版 `icon.svg` 是多彩底图，做 provider 列表小图标不合适。

登录后模型列表为空的根因不在图标条目，见问题 7：宿主 `initializeChatModelSelection()` 对没有 `model-catalog.v2.json` `defaults` 条目的 App-native provider 会写入 `models_selection: explicit` 与 `models: []`，与静态 provider 贡献无关。

### 3.8 语音媒体：静态 provider 贡献 + App 媒体适配器

1.6.73 的静态 provider 贡献允许 `capabilities.media`（`speechGeneration` / `speechRecognition` 的 `models` 与 `guide`），因此清单里额外声明第二条 provider 贡献 `app:hana-deepseek-account:deepseek-account-media`，`authType: "none"`。模型分别指向本 App 注册的两个协议：`deepseek-account-tts` 与 `deepseek-account-asr`（避开宿主内置 `deepseek-tts` / `deepseek-asr` 协议，不然会被 `cannot override existing media protocol` 拒掉）。

`authType: "none"` 让宿主的媒体凭据闸门返回 `hasCredentials: true` 且不要求宿主保管密钥；适配器在 `submit` / `synthesizeStream` / `transcribe` 时从 App 自己的 `storage.global` 读 `credential.access`，以 `x-dsh-auth-token` 调 `https://api.deepseek.com/v1/tools/*`。这与宿主内置 DeepSeek `api-key` 适配器的 `Authorization: Bearer` 路径不同，对应帐号令牌体系。

App 进程的 `ctx.network.fetch` 只序列化 string / Uint8Array / ArrayBuffer 请求体，FormData 会被转成 `[object FormData]`；ASR 因而手工拼 `multipart/form-data` 字节流（8 MiB 以内）再提交。

### 3.9 媒体适配器上下文里的 signal 过不了 RPC

宿主调用 App 媒体适配器时，`submit(ctx)` / `synthesizeStream(ctx)` 的上下文里可能带 `signal`。它是宿主进程里的 `AbortSignal`，经 `CallbackMediaAdapterInvoke` 的 RPC 序列化后，到达 App 进程只剩一个普通对象（truthy，但没有 `addEventListener`）。如果原样传给 `ctx.network.fetch`，会在请求发出前报 `signal?.addEventListener is not a function`；真机批量 TTS 首次提交就是这样失败的。

处理：`usableSignal()` 只在对象具备 `aborted` 布尔值与 `addEventListener` / `removeEventListener` 时才把它当 `AbortSignal`；`aborted === true` 的普通对象仍会被当成取消处理，其余非信号对象按无信号调用 `network.fetch`。同类问题不只影响 TTS，所有媒体适配器经 RPC 拿到的上下文信号都要先过这一步。

### 3.10 服务端 Web Tools 固定启用，仅限 `deepseek-flash`

本 App 不再注册 `deepseek_search` / `deepseek_fetch` / `deepseek_ocr`，也不再声明 `contributes.settings`、`app/tools.expose-to-model` 或 `app/resources.read`。

`serverWebTools(model)` 只在 `model.id === "deepseek-flash"` 时返回两个服务端工具声明：

- `{ type: "deepseek_web_search", name: "deepseek_web_search" }`
- `{ type: "deepseek_read_url", name: "deepseek_read_url" }`

`deepseek-v4-pro` 不注入（DeepSeek 文档指定 Web Tools 使用 `deepseek-flash`）。宿主传入的其他客户端工具原样追加，不在 App 侧过滤。

上游约束：`deepseek_web_search` 与客户端工具共存时要求 thinking 开启；否则返回 400 `tools: client tools can only be used together with deepseek_web_search in thinking mode`。因此 `reasoning=off` 且存在客户端工具时，本次请求只跳过 `deepseek_web_search`，保留 `deepseek_read_url` 与客户端工具；thinking 开启或没有客户端工具时两者都保留。

SSE 里的 `server_tool_use`、`web_search_tool_result`、`web_fetch_tool_result`、`citations_delta` 不生成宿主结构化块。解析器会在这些事件到达时，为每一步创建一个独立的合成 thinking 块（`thinkingSignature: "hdsa-server-trace"`），并依次发送 `thinking_start` / `thinking_delta` / `thinking_end`，让宿主思考区分步显示搜索词、打开页面与结果；正文不追加检索过程，也不追加参考来源。这些合成 thinking 块发送历史时会自动过滤，不污染后续请求。结构化 citations / server tool 过程仍未进入宿主独立 UI 组件。

上游会把被跳过的 server tool 块也编进 content block 下标。宿主校验器要求 `partial.content` 里每一项都是合法对象，且 `contentIndex` 必须指向 `partial.content` 的实际位置；稀疏数组经 JSON 序列化后会出现 `null`，会被判为非法事件。解析器维护上游下标到宿主紧凑下标的映射：只给 text / thinking / toolUse 分配连续下标，事件 `contentIndex` 用映射后的下标，`partial.content` 因而始终是连续有效数组。

修完后用真实 DeepSeek 响应（含 2 轮思考与搜索块）逐事件跑宿主同形校验：1060 个事件全部通过，最终 253 字 thinking、1612 字回答。

**日期来源**：不再每轮追加 `<system-reminder>`。宿主传入的 `context.messages` 首个 `system` 条目包含 `Session started at` 与当前工作目录等原始信息，App 直接把它写入上游 `body.system`，不修改消息列表，避免每轮新增 user 消息破坏前缀缓存。

### 3.11 官方开源 chat 页面：deepseek-ai/chat-demo

对照的官方开源界面是 [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo)（MIT，2026-11-12 创建；本次对照 commit `cdf9617c5f265d58e0e1805635b2c10a3d41284d`，release `v0.1.4`；在线演示 https://deepseek-ai.github.io/chat-demo/ ）。README 说明它是静态 DeepSeek API 示例，默认用 `deepseek-flash` 走 Anthropic 兼容 Messages / Files API，支持 deep thinking、smart search、link reading、source citations、附件和语音；请求会使用 `deepseek_web_search` / `deepseek_read_url` 与 `latest_reminder` 扩展。

关键实现：

- `src/services/chat/latestReminder.ts`：`createLatestReminder()` 拼接五字段 `formatDate(now), weekday, locationName, 'Web', translate('latestReminderLanguage')`；zh-CN 且无位置时值为 `2026-12-20,星期日,,Web,中文`。
- `src/services/chat/reply.ts`：`toRequestMessages()` 把它作为 `{ role: "latest_reminder", content }` 插在对应 user 消息前，并随历史变化去重。聊天应用的后端接受这个角色作为扩展。
- DSH 没有用这个专有角色：`vendor/deepseek-harness/packages/context/latest-reminder/src/reminder.ts` 的 `renderReminder()` 生成同一行五字段，`index.ts` 把它包成 `<system-reminder>` 普通 user 消息追加在用户输入之后。本 App 不采用这类追加方式，避免每轮新增消息破坏缓存。
- `src/services/api/parseEvent.ts`：解析 `server_tool_use` / `web_search_tool_result` / `web_fetch_tool_result` 与文本块上的 `citations_delta`。
- `src/services/chat/view.ts`：从内容块推导步骤时间线、去重编号的 `sources`，并在正文的引用块末尾插入 `[citation:N]`；`src/components/markdown/Markdown.tsx` 把它渲染成角标，`SearchPanel.tsx` 展示来源卡片，`AssistantMessage.tsx` 显示“已阅读 N 个网页”的汇总。

本 App 的宿主 provider 流契约只支持 text / thinking / toolCall，没有上述结构化块，所以无法直接复现它的搜索步骤卡片与行内 citation 角标；本 App 把检索过程按步骤实时写入多个合成 thinking 块，正文不再追加检索过程或参考来源。日期完全依赖宿主原始 system prompt，不额外改写消息。

### 3.12 宿主系统提示词放在 `context.messages`，不在 `context.systemPrompt`

真机日志显示，宿主调 App provider 时 `context.systemPrompt` 为空，完整系统提示词位于 `context.messages` 的首个 `role: "system"` 消息里（本轮为 28,486 字符，包含 `Session started at`）。原来的 `toWireMessages()` 直接忽略 `role: "system"`，`buildRequestBody()` 又只读 `context.systemPrompt`，所以上游 `body.system` 一直没有收到宿主的系统提示词。

现在 `collectSystemPrompt()` 同时支持 `source.systemPrompt` 与 `source.messages` 里的 system 条目，去重后写入 `body.system`；system 条目不再进入对话消息数组。`stream start` 日志附带 `sysChars` / `sysTime` / `roles` 便于核对，且不记录提示词正文。不再往每轮请求追加 `<system-reminder>` 用户消息，消息前缀保持稳定，避免破坏宿主或上游的提示词缓存。

### 3.13 宿主工具定义在 system 消息的 `toolsAdded` 里，不在顶层 `context.tools`

真机日志显示，App provider 收到的 `context` 只有 `messages`，顶层 `tools` 为空；宿主的 17 个活动工具定义位于首个 `role: "system"` 消息的 `toolsAdded` 数组（`name` / `description` / `parameters`）。原来的 `buildRequestBody()` 只读 `context.tools`，因此上游请求从未带上宿主工具，模型只能把工具名写进正文或尝试服务端搜索。

现在 `collectHostTools()` 优先使用顶层 `context.tools`；没有时从 system 消息的 `toolsAdded` 提取并规范化成 `{ name, description, parameters }`，再按 Anthropic `input_schema` 写入请求。`stream start` 日志同时记录 `tools`（提取后的数量）与 `ctxTools`（顶层数量）。

宿主请求的其余可透传项已补齐：

- `options.reasoning` → `thinking` / `output_config.effort`（含 `minimal` / `xhigh` 映射）
- `options.maxTokens`、`temperature`、`topP/top_p`、`topK/top_k`、`stopSequences/stop_sequences`、`metadata.user_id`、`samplingParams` 中对应字段
- `options.toolChoice` → `tool_choice`（支持 `none` / `auto` / `any` / 具名 `tool`）
- `options.headers` 合并到上游请求头（保护 `x-dsh-auth-token`），`options.timeoutMs` 作为超时
- `options.onPayload` 已支持改写请求体，`options.onResponse` 收到状态与响应头
- 响应侧捕获无名 `error` 帧；要求收到 `message_stop` 才算完整；`signature_delta` 可多段拼接

中间插入的 `system` 消息现在按原位置保留为 `messages` 里的 system 条目；只有首个非空 system 消息与 `source.systemPrompt` 合并进顶层 `body.system`。另外已支持 `document` content block、`tool_reference` / `toolReference` 内容块以及工具声明里的 `defer_loading` 透传。Hana 的延迟工具发现由宿主工具 `tools`（别名 `tool_search` / `tool_help` / `tool_describe` 等）与 `tool_call` 完成，这两个工具已在提取到的 17 个宿主工具里正常透传。仍不支持的有：`redacted_thinking`（DeepSeek 不支持，请求侧主动跳过）、`usage.server_tool_use` 计数（宿主 usage 只消费 token 字段）。

---

## 4. 协议与实现要点

### 4.1 登录

```
App                         宿主受管 runtime              DeepSeek 平台
 |--- pickCandidatePort ---->  随机取一个临时端口候选
 |--- runtime.start --------->| 监听那个 127.0.0.1:<port>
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

降级：回调服务起不来时，仍会随机取一个占位 `redirect_uri` 发起 `auth_init`，
同时挂一个 `manual_code` prompt 让用户粘贴完整回调 URL；谁先到用谁，另一路取消。

### 4.2 为什么 token 的事实源是 App 自己

宿主调 App provider 的 `streamSimple(model, context, options)` 时**不会把凭据传进来**（`options` 里只有 `signal` / `onPayload` / `reasoning` / `maxTokens` / `temperature` / `sessionId` / `toolChoice` / `transport` / `cacheRetention` / `thinkingBudgets` / `timeoutMs` / `maxRetries` 等，没有 `apiKey` / `headers`）。

所以 `login` 与 `refresh` 都写 `ctx.storage.global`，`stream` 从这里读。`login` 仍然把 credential 返回给宿主，让宿主记认证状态。

平台帐号令牌没有固定有效期，也没有 refresh token，登录是否有效只由上游 401 判定：

- `expires` 写远期占位 `2099-12-31`（宿主契约要求有限数字），避免宿主按编出来的过期时间提前调用 `refresh`。
- `refresh` 不做换票，只回读 storage 里仍存在的 grant；grant 已清时明确抛错，不再把旧凭据写回冒充刷新成功。
- `/v1/messages` 返回 401 时删除 `credential`，`toAuth` 与 `refresh` 随后拒绝工作；403 只报请求被拒，不清 grant。
- 宿主自己保存的那份 OAuth 凭据属于宿主存储，App 公共接口没有删除入口；宿主摘要可能仍显示已登录，用户在「设置 → 模型」退出后重新登录即可覆盖。

### 4.3 事件映射

| DeepSeek Messages SSE | yield 的宿主事件 |
| --- | --- |
| `message_start` | `{ type: "start", partial }` |
| `content_block_start`(text/thinking/tool_use) | 只建块，不发事件 |
| `content_block_delta` `text_delta` | `{ type: "text_delta", contentIndex, delta, partial }` |
| `content_block_delta` `thinking_delta` | `{ type: "thinking_delta", ... }` |
| `content_block_delta` `signature_delta` | 存进该块的 `thinkingSignature` |
| `content_block_delta` `input_json_delta` | 累积进 `arguments` |
| `content_block_start`(server_tool_use) | 不生成上游工具块；记录搜索词、打开/读取链接并即时 yield 合成 `thinking_delta`（过程可见） |
| `content_block_start`(web_search_tool_result / web_fetch_tool_result) | 记录结果会话与来源，并即时 yield 合成 `thinking_delta` |
| `content_block_delta` `citations_delta` | 忽略（宿主没有结构化 citation 块，正文也不再追加参考来源） |
| `content_block_stop`(tool_use) | `{ type: "toolcall_end", contentIndex, toolCall: { type:"toolCall", id, name, arguments }, partial }` |
| `message_delta.stop_reason` | `end_turn`→`stop`、`max_tokens`→`length`、`tool_use`→`toolUse` |
| `error` | 抛错（不伪装成正常结束） |
| `message_stop` / 流结束 | `{ type: "done", reason, message }` |

SSE 解析处理跨 chunk 半行、`event:`/`data:` 行、`:` 注释、`ping`、`[DONE]`。

`done.message` 里 `api` / `provider` / `model` 分别取 `model.api` / `model.provider`（宿主给的规范身份，不自己编）/ `model.id`。

### 4.4 安全约定

- token / authorization code **不写任何日志、错误文本、磁盘文件**。唯一落点是 `ctx.storage.global` 的 `credential` 键。
- `bin/oauth-callback.mjs` 的 stdout 上只有就绪标记 `DEEPSEEK_OAUTH_READY`，回调结果只在内存里，由 App 经 `ctx.runtime.fetch("/status")` 取走；浏览器响应通过 `/complete` 放行。
- 出站错误文本一律脱敏；401/403 只给固定文案（上游 401 的 message 会回显 key 片段，已实测）。401 仅在当前存储 token 与本次请求 token 一致时清除本地 grant，403 保留。
- 平台请求带五个 `x-client-*` 身份头，账号 token 的推理 / TTS / ASR 请求带 `x-client-platform` 与 `x-client-version`；版本来自构建期注入的 manifest.version。
- 不读 DSH 的 `.credentials.yaml` 或任何别的 App 的数据目录。
- 不在 App 进程里 `import("node:http")` 或 `listen`；一律走受管 runtime。

---

## 5. 验证命令与回执

校验器是宿主的 `scripts/validate-app.mjs`（技能侧的 wrapper 是 `H:\Hana-CN.data\skills\hana-app-creator\scripts\validate_app.mjs`），
`HANA_APP_TOOLS_ROOT` 指向当前宿主安装目录（本机 `H:\Hana-CN.data\artifacts\server\1.6.73-beta-win32-x64-198b97c747d1c856-g3c03d310691f50e5`）。这一节是**本地验证**，CI 不需要。

```powershell
pnpm test                           # 56 项单测：identity / model-catalog / oauth-callback / login-flow / stream-request / media-adapters
pnpm run release                    # build + pack → releases/


$stage = '.cache\validate\hana-deepseek-account'
Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path '.cache\validate' -Force | Out-Null
Copy-Item -Recurse dist $stage

$env:HANA_APP_TOOLS_ROOT = 'H:\Hana-CN.data\artifacts\server\1.6.73-beta-win32-x64-198b97c747d1c856-g3c03d310691f50e5'
node "$env:HANA_APP_TOOLS_ROOT\scripts\validate-app.mjs" --dir $stage --json
node "$env:HANA_APP_TOOLS_ROOT\scripts\validate-app.mjs" --dir $stage --json --smoke
node "$env:HANA_APP_TOOLS_ROOT\scripts\validate-app.mjs" --archive releases\hana-deepseek-account-v0.2.0.zip --json
```

> `--dir` 传的目录名必须等于 `manifest.id`：`dist` 本身叫 `dist`，要先拷到 `hana-deepseek-account/` 暂存目录再验；仓库根本身也不符合（它有一层 `.hana` 工作树路径，目录名不是 App id）。

### `--dir --json` 回执（先放进以 App id 命名的暂存目录：校验器要求目录名等于 `manifest.id`）

```json
{"ok":true,"issues":[],"summary":{"errors":0,"warnings":0}}
```

（完整回执含 `manifest` / `normalizedIcon` / `uiRoutes`；`normalizedIcon.warnings` 为空。）

归档校验（zip）同为 `ok:true, issues:[]`。

### `--smoke` 的已知限制

加入媒体适配器后，隔离 smoke 运行器在 `scripts/app-validation-smoke.mjs` 的权限台账里只硬编码放行少数能力，不授予 `app/media.provide`。因此本 App 的 `registerAdapter` 会被能力闸门拒绝：

```json
"smoke":{"ok":false,"backend":{"status":"failed","error":"app \"hana-deepseek-account\" is not authorized to provide media adapters — the user has not granted the \"app/media.provide\" permission (Settings → Apps → App capabilities)"}}
```

这是隔离运行器自己的权限白名单缺口，不是 manifest 或产物的装载错误。真机安装时宿主会按声明自动授予 `app/media.provide`，随后 App 正常 `loaded`，媒体目录路由也能列出本 App 的 TTS / ASR 模型（见 §2.2）。

### 打包产物

| 文件 | 说明 |
| --- | --- |
| `releases/hana-deepseek-account-v0.2.0.zip` | 可安装包（zip 根 = 包根；版本带 `v`，与 DSHana 的 `dshana-v<ver>.zip` 同形） |
| `releases/app-hana-deepseek-account-0.2.0.entry.json` | 市场 entry（只有它带 `app-` 前缀；`archive.url` 中的 `{{BASE_URL}}` 由发布侧替换） |

zip 内含 6 个文件：`manifest.json` / `icon.svg` / `LICENSE` / `ui/provider-icon.svg`，以及 `bin/` 下的
`index.mjs` / `oauth-callback.mjs`。
代码全部收在 `bin/`（与 DSHana 的 `bin/app.mjs` + `bin/dsh.mjs` 同形），根下只留契约件。
`README.md` 与 `SPEC.md` / `STATUS.md` 不进包：前两者是仓库文档，后两者是本地工作档。

同一份输入两次构建的 zip 字节一致（固定 DOS 时间戳），可用 SHA256 核对。

---

## 6. 局限

- 只在 Windows 上验过。Windows 上 `scoped` 不可用；`native` 需要一次性管理员初始化（见 §3.1），未初始化时 `runtime.start` 直接失败（真宿主实测）。
- 因此 App 用 `profile: "local-machine"`：不需要管理员初始化，但该受管进程以当前用户身份运行、没有文件系统隔离（`enforcement: "none"`）。
- **回调端口不能写死**：`53692–53696` 在本机全落在 Windows 保留段里（`bind` 返 `EACCES`），写死端口会让回调服务起不来。当前实现改为在临时端口段随机取候选，由受管回调服务实际 bind，失败换号重试；不再 spawn 端口探针子进程，也不再申请 `app/process.spawn`。
- 回调服务起不来时**降级**为宿主原生的「粘贴回调 URL」路径，登录不会因此直接失败。
- **设置页的 provider 摘要**：1.6.73 的 `/providers/summary` 在 `getAllProvidersRaw()` 之外又遍历了 `getOAuthProviderIds()`（来自 `getAll()`，含 App native provider 的 OAuth 条目），所以本 App 的 provider 现在会出现在摘要里；这条在旧宿主上未见。
- **服务端 Web Tools 只支持 `deepseek-flash`**：使用本 App 的 `deepseek-flash` 时固定声明 `deepseek_web_search` / `deepseek_read_url`，`deepseek-v4-pro` 不注入；服务端搜索与读链接不单独计费，只计模型 token。
- **thinking 关闭且有客户端工具时**：DeepSeek 不允许 `deepseek_web_search` 与客户端工具共存（会返回 400），因此本次请求只跳过 `deepseek_web_search`，保留 `deepseek_read_url` 与客户端工具。
- **不注册 App 工具**：`deepseek_search` / `deepseek_fetch` / `deepseek_ocr` 已移除，也没有 `contributes.settings`；不再需要 `app/tools.expose-to-model` 或 `app/resources.read` 能力。
- **服务端返回的 citations 与 `server_tool_use` 明细没有宿主结构化承载位**：App 会把搜索词、打开/读取链接和结果按步骤即时写入各自的合成 thinking 块，正文不再追加过程或来源；没有独立步骤卡片或逐句引用高亮 UI。
- **DeepSeek Files API / 文档问答未接入**：宿主原生 provider 的消息内容块没有 `document` / 文件块，无法把 `file_id` 放进对话；详情见 `feedback-hana-deepseek-tools.md`。
