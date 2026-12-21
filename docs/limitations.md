# 已知限制

## 运行环境

- 当前只在 Windows 上完成过真机验证。Windows 上 `scoped` 不可用，`native` 需要一次性管理员初始化，因此 App 使用 `profile: "local-machine"`：不需要管理员初始化，但受管回调进程以当前用户身份运行，没有文件系统隔离。
- 回调服务不能写死端口；当前在临时端口段随机取候选，由受管回调服务实际 bind，失败换号重试。回调服务起不来时会降级为手动粘贴回调 URL。
- 隔离 `validate-app --smoke` 的权限台账只放行少数能力，不授予 `app/media.provide`，因此 smoke 会在 `registerAdapter` 处失败；静态校验与真机装载不受影响。

## 宿主侧缺口

以下问题属于 Hana 宿主 1.6.73-beta 的 App provider 契约，App 侧无法独立补齐：

- 退出登录没有 App 回调：宿主只清自己的凭据，App `storage.global` 中的 token 和平台侧会话不会自动撤销。
- App provider 的错误文案会被宿主替换成固定提示，401 / 403 / 上游错误原因只能看日志。
- 401 清掉本地 token 后，宿主没有「OAuth 凭据已失效」通知接口，摘要可能仍显示已登录。
- 模型目录只在手动刷新时请求 `/models`，没有首次自动加载、后台定时刷新和 `badge` 展示。
- 没有账号中心承载面：资料、余额、通知和退出确认无法在 App 内展示。
- 流式过程没有独立的卡片或结构化事件：搜索与抓取步骤只能显示为合成 thinking，没有逐句 citation 或来源侧栏。
- 首次 OAuth 登录后，宿主可能写入空的 explicit 模型选择（`models: []`）；当前规避方式是点一次「删除提供商」清除记录。

## App 侧限制

- 服务端 Web Tools 只用于 `deepseek-flash`；`deepseek-v4-pro` 不注入。`reasoning=off` 且存在客户端工具时，本次请求跳过 `deepseek_web_search`，保留 `deepseek_read_url` 与客户端工具。
- 检索过程以带 `hdsa-server-trace` signature 的 thinking 块展示，并会在下一轮请求前过滤；thinking 文本会计入 Hana 的上下文 token 估算，因此步骤文本保持简短。
- 上游 `citations_delta` 不追加到正文；没有结构化 citation / 来源卡片 UI。
- 不支持 `redacted_thinking`；不向宿主传递 `usage.server_tool_use` 计数。
- DeepSeek Files API / 文档问答未接入；图片输入已转发，但文件级引用没有宿主内容块承载。
- 语音上下文里经 RPC 传来的 signal 可能是普通对象，只有具备完整 AbortSignal 形状的对象才会被当作取消信号。
