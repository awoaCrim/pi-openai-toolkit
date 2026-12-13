# pi-openai-toolkit

为 Pi 添加 Responses 压缩、联网搜索和图像生成。沿用 Pi 的模型、端点、认证和会话配置，不另行注册提供商或模型。

[![npm 版本](https://img.shields.io/npm/v/pi-openai-toolkit.svg)](https://www.npmjs.com/package/pi-openai-toolkit)
[![MIT](https://img.shields.io/npm/l/pi-openai-toolkit.svg)](LICENSE)

[English](README.md)

## 安装与快速开始

需要 Node.js **22.19.0+**、Pi **0.87.0+**。当前开发依赖锁定 Pi **1.0.0**；后端功能是否可用，还取决于所选模型、接口和账号权限。

```bash
pi install npm:pi-openai-toolkit
```

在 Pi 中配置好模型和凭据后，照常启动。没有 Toolkit 配置文件时，符合条件的模型默认使用远程压缩；搜索由 Pi 和其他扩展管理，生图默认关闭。

**Provider 范围。** Toolkit 只对 Responses API 模型（`openai-responses`、`openai-codex-responses`、`azure-openai-responses`）生效。使用其他 provider API 时，它等同于未安装：不提供工具、不改写 payload、不注入提示、不因配置中止请求，也不发通知。唯一的例外是压缩：仍走 Pi 原生方法，并遵循已配置的 `context.nativeFallback` 模型。

Toolkit 只读取一个全局配置文件，即使扩展安装在项目内也一样：

```text
~/.pi/agent/extensions/pi-openai-toolkit/config.json
```

新建配置时，按需创建父目录，使用 v2 格式：

```json
{
  "schemaVersion": 2,
  "defaults": {
    "context": { "mode": "remote-compaction" }
  }
}
```

在 Pi 中检查配置：

- `/toolkit-config`：查看当前生效值及其来源
- `/toolkit-config validate`：检查配置错误
- `/toolkit-config migration-preview`：预览旧格式迁移，不写入文件

配置按“内置默认值 → `defaults` → `models["provider/model-id"]`”覆盖。模型键精确匹配、区分大小写，不支持通配符或项目级配置。以下示例按需合并到现有文件，不要覆盖其他设置；没有 `schemaVersion` 的旧配置先看[迁移说明](docs/configuration.md#legacy-compatibility-and-migration)。

## 上下文管理

通过 `defaults.context.mode` 或单个模型的 `context.mode` 选择：

- `remote-compaction`：默认模式，使用服务端返回的加密检查点继续会话
- `pi`：交给 Pi 管理上下文

**远程压缩**支持 `openai-responses`、`openai-codex-responses` 和 `azure-openai-responses`，先尝试 V2。官方 OpenAI API-key 路由遇到符合条件的协议失败时，可再尝试一次独立的 `/v1/responses/compact`，并完整保存返回的加密替换窗口用于重放。OpenAI OAuth、原生 Codex、Azure 和网关保持原有 V2 路由。OpenAI subscription-sharing OAuth 与原生 Codex 登录是两种独立授权，凭据不能互换；模型和后端仍须具备相应权限。

可用 `context.remoteCompaction.model` 指定同一有效 base URL 下的独立压缩模型，不改变当前模型。指定模型的完整 `provider/model-id` 与当前模型相同时，直接复用当前运行信息、鉴权快照和 session，不重复选择模型，也不会仅因模型相同就改用原生文本摘要。普通远程压缩的远程尝试全部失败后，会明确提示并继续文本摘要。`nativeFallback.enabled: false` 只关闭 Toolkit 的指定模型回退层，不关闭 Pi 默认摘要。取消操作、来源不匹配或已封存历史被修改时，仍会取消，不能绕过检查点安全检查。详见[上下文配置](docs/configuration.md#context)和[检查点规则](docs/internals.md#remote-compaction-v2-wire-contract)。

同模型 Remote V2 使用 Pi 的正常请求编码器保留可缓存前缀，不再重新拼装工具声明和指令。上下文钩子会添加历史内容（例如 hosted search 证据）时，请使用 `context.remoteCompaction.inputSource: "pi-context-hook"`；legacy 来源仍不包含这些变换。实际命中取决于后端及输入是否保持一致。远程压缩返回的已知用量计入 Pi 的压缩统计；缺失用量不视为零。

**Remote Windows 已完整移除**，包括四个工具和旧模型选择恢复逻辑。旧窗口会话不能续跑：Toolkit 会拒绝包含旧标记的分支，避免把已退休历史重新发送给模型。请新建会话；原文件不会被改写或删除。闲置窗口配置只提示退役，仍选择 `remote-windows` 的配置则必须明确改用受支持模式。详见[退役说明](docs/configuration.md#removed-remote-windows)。压缩与生图共用的 Codex gateway 传输支持仍然保留。

## Codex Fast

在支持的后端上，`/superfast` 请求 `ultrafast` 档位。再输入一次切回标准档，输入 `/fast` 则切到优先档。`Super Fast ON` 表示请求的档位；实际是否加速、如何计费取决于后端。

Fast 默认关闭。在 Pi 终端或 pi-web 等支持 UI 的 RPC 客户端中输入 `/fast` 开启，再输入一次关闭。切换结果通过通知确认。适用的路由显示 `Fast ON` 或 `Fast OFF`；不适用时隐藏状态项，并保留会话偏好。显示位置由客户端决定。print/JSON 和无 UI 模式不能切换 Fast。无需添加配置；如果希望符合条件的会话默认请求 Fast（Priority），可在 [Toolkit v2 配置](docs/configuration.md#codex-fast-default)中将 `defaults.codexFast.defaultEnabled` 设为 `true`。

支持原生 Codex，以及兼容 Responses 网关中可识别的 GPT/Codex 模型。手动开关只保存在当前会话：reload 和续聊保留状态，新建或 fork 的会话使用配置默认值。开启时请求 Fast，关闭时请求标准档，会覆盖符合条件的对话请求中原有的服务档位，但不改变 reasoning effort 或配置文件。

Fast 可能增加额度消耗或费用。状态栏表示请求模式，不代表后端已确认加速；网关可能拒绝、忽略或降级请求。无法识别的网关模型别名需要已有的 Codex 网关路由标识。适用范围和生命周期见 [Fast 规则](docs/internals.md#codex-fast-session-control)。

## 搜索、生图与传输

### 联网搜索

在 `defaults.webSearch.route` 或精确模型的 `webSearch.route` 中选择：

- `unmanaged`：默认值，不接管搜索；这不等于禁止联网
- `local`：保留已有本地搜索工具（如 `pi-web-access`），不会安装或启用原本未启用的工具
- `hosted`：使用 Responses `web_search` 并返回来源标注，停用冲突的本地搜索工具
- `standalone-alpha`：实验性 `web_run`，通过独立的 `/alpha/search` 请求执行搜索、打开页面等操作

`hosted` 支持上述三类 Responses API，仍需后端和账号支持搜索。`standalone-alpha` 仅支持已验证的 OpenAI/Codex 路由，网关还须提供对应端点及能力。选定路由不可用、缺少认证或发生工具冲突时，不会自动换到另一条路由。完整操作列表见[搜索配置](docs/configuration.md#web-search)。

OpenAI/Codex Responses 的服务端搜索调用和引用会作为分支内的扩展记录写入 Pi 会话。摘要记录不在聊天中显示，支持的客户端仍提供实时提示。后续请求只有在对应回答及历史表示未改变、提供商和模型相同时，才恢复原始搜索条目与引用，以支持 WebSocket 增量和重载后的全量重放，不重复注入摘要。无法核实重放时，已有证据作为明确标注的上下文摘要保留，不覆盖未知或被编辑的输出。记录仅包含 API 实际返回的信息：`completed` 不等于网页访问成功，未返回的 HTTP 状态码和正文无法补回。旧会话从加载新版后的搜索开始记录，不追补过去丢失的数据。

**服务端搜索历史捕获要求 Pi 0.99.0 或更新版本**，因为该版本开始提供官方 `provider_stream_event` 钩子。包的其他功能仍支持 Pi 0.87.x。旧运行时执行服务端搜索时，每个会话会明确警告一次（有 UI 时通知，否则写入 stderr）：搜索仍可执行，但新的搜索证据不会持久化供重载和重放。已有分支记录仍可读取和恢复；不会从回答文本猜测补回缺失证据。

### 图像生成

生图配置只放在全局 `defaults.imageGeneration`。将示例中的 `image-model-id` 替换为后端实际支持的图片模型 ID：

```json
{
  "schemaVersion": 2,
  "defaults": {
    "imageGeneration": {
      "enabled": true,
      "api": "images",
      "defaultModel": "image-model-id",
      "allowedModels": ["image-model-id"]
    }
  }
}
```

启用后，符合条件的会话提供 `openai_generate_image`，支持生成、参考图编辑和批量生成。当前会话模型负责路由和认证，工具使用所选图片模型，不会替换对话模型。默认图片模型为 `grok-imagine-image-2.0`，不代表你的后端一定支持它；`defaultModel` 必须包含在 `allowedModels` 中。

`api: "images"`（默认）使用独立 Images API，`api: "responses"` 使用 Responses 内置 `image_generation` 工具。两者均要求 `openai-responses` 或 `openai-codex-responses` 路由，并且后端支持所选 API 和模型。返回结果须为 base64 编码的 PNG、JPEG 或 WebP。`batchSize` 为 1–10，每张图是一次独立请求，可能单独计费；部分失败会保留已保存的图片。编辑会向提供商发送参考图，请确认这些图片可以上传。详见[生图配置](docs/configuration.md#images)。

### Responses WebSocket 传输

Toolkit 的 WebSocket adapter 默认关闭。对使用 Pi `openai-responses` API 的 GPT 模型，可通过全局配置开启：

```json
{
  "schemaVersion": 2,
  "defaults": {
    "responsesWebSocket": { "enabled": true }
  }
}
```

它沿用当前模型的 provider、base URL、凭据、headers 和 model ID，不注册新的 provider。Pi 的 `transport: "auto"` 会先尝试 WebSocket，并在开始流式输出前回退到 SSE；会话 ID 稳定时还会复用连接，并在历史匹配时只发送新的 continuation 输入。使用 `transport: "websocket-cached"` 可强制要求缓存连接路径，使用 `transport: "sse"` 则保持原有 HTTP/SSE 路径。修改 Toolkit 配置后请重启或 reload Pi。详见[WebSocket 配置](docs/configuration.md#responses-websocket-transport)。

大小保护优先于 WebSocket 传输偏好：实际 UTF-8 `response.create` 帧达到 15 MiB 时，直接使用原始完整 HTTP/SSE 请求。该值是安全余量，不是后端公开承诺的限制；大历史若有有效的小增量，仍走 WebSocket。不因此触发压缩或删除图片、推理，HTTP 响应也不建立 WebSocket 续传基线。`/ws-status` 将“大请求 HTTP”与网络故障后的 SSE 回退分开统计。没有可用续传缓存时，大请求不会先建立 WebSocket。

`/ws-diagnostics [会话 ID] [json]` 将最终请求指纹与传输、全量／增量、本地 WebSocket 连接序号、请求／返回档位及原始响应 token usage 逐请求关联。启用 Responses 适配器时，覆盖 WebSocket、大请求 HTTP、SSE 回退及显式 SSE。每会话保留最近 64 次请求，并单独保留最多 32 次严重 miss（输入至少 50000 token 且缓存比例低于 10%）；最长 24 小时、最多 100 会话。会话重载保留这些证据，进程重启清空。仅在内存保存哈希、计数及脱敏元数据，不保存请求／响应正文、上游 response ID、URL、凭据或 cache key；缺少 usage 保持未知，不当作零，请求档位也不等于返回档位。此功能仅观测，不修改缓存、重试、压缩或档位策略。

## 兼容性与排查

Auto Mode、`/auto` 和 `--auto` 已移除，Toolkit 不再通过此功能审查工具调用。旧 `autoMode` 配置会被忽略并提示警告，可手动删除；其他有效设置继续正常工作。详见[移除说明](docs/configuration.md#removed-auto-mode)。

- 提供商、端点和凭据仍由 Pi 管理，不写进 Toolkit 配置。Azure 的部署映射、`api-version` 和认证说明见[提供商配置](docs/configuration.md#provider-specific-responses-endpoints)
- `pi-virtual` 使用 Pi 解析出的实际提供商和模型检查能力，不按虚拟模型名称推断支持情况
- 压缩和重放时遵守 Pi 模型元数据中的 `inputLimits.images` 缩放与数量限制，不修改持久化会话或原始请求对象
- 无效配置会阻止依赖它的操作。先运行 `/toolkit-config validate`，再检查模型、认证和后端能力；配置校验通过不等于端点可用
- 请求与压缩响应记录默认关闭。排查时才开启 `diagnostics.captureRequests` / `captureResponses`，分享日志前检查是否包含对话内容

完整字段和默认值见[配置参考](docs/configuration.md)与 [JSON Schema](config.schema.json)。协议、检查点和调试细节见[内部实现](docs/internals.md)。

## 开发

在仓库根目录运行：

```bash
npm ci
npm run typecheck
npm test
npm run test:pi
npm run test:search-compat
npm pack --dry-run
```

测试使用 Bun，已列入开发依赖。`test:search-compat` 将已发布的 Pi 0.87.0 和 0.99.0 安装到临时目录，验证旧版警告，以及功能最低版本下通过真实 SSE 流程捕获和重放，并通过 Node 宿主加载器检查压缩前缀、用量统计与重开会话；不请求真实模型服务。修改 README 的 JSON 示例时，同步更新中英文版本，文档测试会检查两者一致。

MIT © awoaCrim 与贡献者。许可证见 [LICENSE](LICENSE)，第三方来源与致谢见 [NOTICE](NOTICE)。
