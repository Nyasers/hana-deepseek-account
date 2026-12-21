# Hana DeepSeek Account

用 DeepSeek 帐号登录 Hana，为聊天和语音提供原生 provider。

> App id：`hana-deepseek-account`；聊天 provider：`app:hana-deepseek-account:deepseek-account`；媒体 provider：`app:hana-deepseek-account:deepseek-account-media`。

## 功能

- **DeepSeek 帐号登录**：平台 PKCE S256 授权 + 本机回调；凭据只保存在 App 自己的 `storage.global`。
- **原生聊天 provider**：提供 `deepseek-flash` 与 `deepseek-v4-pro`，支持帐号模型目录刷新、思考档位、宿主工具和完整请求/响应透传。
- **服务端 Web Tools**：使用 `deepseek-flash` 时自动启用 `deepseek_web_search` 与 `deepseek_read_url`；检索过程按步骤进入思考区，下一轮请求前过滤。
- **语音能力**：DeepSeek TTS（`deepseek-tts`，海星（女声）/ 暗潮（男声），WAV / PCM）与 ASR（`deepseek-asr`，WAV / Ogg Opus）。

## 安装

从市场或 Releases 安装 `hana-deepseek-account-v0.2.0.zip`，然后在 **设置 → 应用 → 应用能力** 授予权限，并在 **设置 → 模型** 登录 DeepSeek 帐号。

需要授予 6 项能力：

- `app/provider.provide`
- `app/provider.auth`
- `app/media.provide`
- `app/runtime.execute`
- `app/runtime.local-machine`
- `app/runtime.network`

登录仍需要本机 `127.0.0.1` 回调服务，所以保留 runtime 三项权限。本版本不申请 `app/process.spawn`。

## 使用

- 聊天：选择 **DeepSeek Account**，模型可选 `deepseek-flash` 或 `deepseek-v4-pro`。
- 搜索：`deepseek-flash` 固定启用服务端 Web Tools；`deepseek-v4-pro` 不启用。
- 语音：在朗读或转写界面选择 **DeepSeek Account Media**。

## 文档

- [架构与实现](docs/architecture.md)：登录、请求/响应映射、Web Tools、语音、身份头
- [开发与验证](docs/development.md)：构建、测试、打包、校验
- [已知限制](docs/limitations.md)：运行环境限制与宿主侧缺口

## 许可

MPL-2.0
