# 开发与验证

## 环境

- Node.js ≥ 22.2；构建与打包使用 `esbuild` 与 Node 内建模块。
- 包管理器：`pnpm`。

## 命令

```bash
pnpm install
pnpm run build          # esbuild 构建 → dist/
pnpm run pack           # 打包 zip + 市场 entry → releases/
pnpm run release        # build + pack
pnpm run check          # pack --check，只校验交付树，不写产物
pnpm test               # node --test tests/*.test.mjs
```

当前测试覆盖 `identity`、`model-catalog`、`oauth-callback`、`login-flow`、`stream-request`、`media-adapters`，共 56 项。

## 目录

| 路径 | 作用 |
| --- | --- |
| `src/index.mjs` | 入口：注册原生 provider 与 TTS / ASR 适配器 |
| `src/identity.mjs` | 客户端身份头 |
| `src/model-catalog.mjs` | `/models` 响应映射与过滤 |
| `src/runtime/oauth-callback.mjs` | 受管 runtime 内的本机回调服务 |
| `ui/provider-icon.svg` | provider 列表图标 |
| `scripts/pack.mjs` | 自建打包（zip + entry） |
| `tests/` | 单测 |
| `docs/` | 架构、开发与限制文档 |

## 本地校验

校验器随宿主安装，位于 `$HANA_APP_TOOLS_ROOT/scripts/validate-app.mjs`。`--dir` 的目录名必须等于 `manifest.id`，因此先把 `dist/` 拷到以 `hana-deepseek-account` 命名的暂存目录再验：

```powershell
$stage = '.cache\validate\hana-deepseek-account'
Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path '.cache\validate' -Force | Out-Null
Copy-Item -Recurse dist $stage

node "$env:HANA_APP_TOOLS_ROOT\scripts\validate-app.mjs" --dir $stage --json
node "$env:HANA_APP_TOOLS_ROOT\scripts\validate-app.mjs" --dir $stage --json --smoke
node "$env:HANA_APP_TOOLS_ROOT\scripts\validate-app.mjs" --archive releases\hana-deepseek-account-v0.2.0.zip --json
```

`validate-app --dir` 与 `--archive` 应返回 `ok:true`、0 error / 0 warning；`pack --check` 通过。隔离 `--smoke` 的已知限制见 [已知限制](limitations.md)。

## 打包

- `minAppVersion` 在构建时从 `vendor/hana-app-sdk/source-manifest.json` 的 `packedVersion` 写入 `manifest.json`，不手写同步。
- 产物：
  - `releases/hana-deepseek-account-v<version>.zip`：安装包，zip 根级含 `manifest.json`、`icon.svg`、`LICENSE`、`ui/provider-icon.svg` 与 `bin/index.mjs`、`bin/oauth-callback.mjs`。
  - `releases/app-hana-deepseek-account-<version>.entry.json`：市场条目，`archive.url` 使用 `{{BASE_URL}}` 占位，由发布侧替换。
- 同一输入构建两次得到相同的 zip 字节；`releases/` 不进 Git。

## 发布

推送 `v<version>` tag 会触发 `.github/workflows/release.yml`：创建 draft release、构建并上传 zip 与 entry，确认两个资产都存在后转为正式 release。CI（`.github/workflows/ci.yml`）在 push 到 master 与 PR 上执行构建、测试产物与布局校验。
