# TeleWatchdog · Telegram Serverless

Telegram 入群审核机器人。Bot 逻辑、SQLite 数据库和 Mini App 都部署在 Telegram 自己的 Serverless 平台。

## 入群流程

Telegram Serverless 没有 Cron。为避免验证和入群之间出现不稳定的“重新申请”衔接，采用 **验证通过后直接批准原来那一条申请**：

1. 用户申请加入，Bot 收到申请，配置 AI 后，每条真实申请都送审：提交可读取的头像、昵称和 bio；缺头像或 bio 时仍判断已有资料。不按关键词直接拒绝。
2. 头像、昵称、bio 中任一项有明确广告特征，AI 高置信判定后直接拒绝；只有资料齐全且符合 Gemini 严格真人标准的申请才自动批准。其余用户收到验证小程序入口，**原申请保持待审，不关闭**。
3. 申请人在 10 分钟内完成系统生物识别或 Turnstile 验证。
4. 验证通过后，Bot 直接批准这一次待审申请，页面显示“已批准入群”，用户返回 Telegram 即可进群。

全程只有一次申请，不需要“继续入群”，因此不会遇到客户端缓存旧“已发送加入请求”状态的问题。

超时清理不引入外部服务，使用 TG 内的机会式任务队列：

- 验证私信只在原申请时间起 5 分钟内发出。遇到限流、网络异常或结果不明确时，保留原申请和同一验证链接，等后续活动触发最多两次补发（至少分别等待 15 秒、30 秒，遵守更长的 `retry_after`）。如果响应丢失，用户可能收到相同链接多次。超过联系窗口或用尽重试仍可从小程序完成验证，原验证期限不延长。首次发送明确被用户屏蔽等情况仍进入关闭队列。
- 达到封禁阈值但 Telegram 未确认封禁时记录告警，不重复计数或回放拒绝。后续新的计数事件会重新检查阈值。
- 新入群申请、群消息、频道动态、私聊、管理员状态更新和小程序操作都会提供清理机会。收到群消息或频道动态时仅顺带清理，不额外回复。
- 小程序保持可见时，倒计时到期会请求 TG 后端检查并关闭本次申请；回到页面也会检查。客户端只提供唤醒，身份、所属申请、到期时间始终由服务端判断，最多尝试 3 次，并遵守服务端退避时间。关闭小程序后不能依赖这个触发点。
- 验证到期立即失效；`request_closed` 单独表示 Telegram 是否已经确认申请关闭。拒绝失败不会被当成成功，也不会删除未关闭的申请记录。
- 清理按批执行，全局扫描有 5 秒冷却，每次最多 10 条（小程序操作顺带扫描最多 3 条），每批约 2.5 秒后不再开始下一条；单次 Bot API 请求本身仍可能更久。当前小程序的申请优先检查，不受批扫描冷却影响。
- 网络错误使用 15 秒起步、最长 15 分钟的指数退避；权限错误至少等待 5 分钟；Bot API 限流时暂停后续拒绝并遵守 `retry_after`。到达重试时间后仍需下一次活动唤醒，不是后台定时重试。
- 验证、批准、拒绝之间使用条件更新和 2 分钟处理租约，避免并发重复操作，异常中断后可恢复。新申请不会先对同一用户的旧记录执行超时拒绝；旧快照也不能修改已经替换的申请记录。Telegram 的批准/拒绝 API 仅接受群和用户、不接受申请版本，因此无法完全消除用户撤回重申请与 API 调用本身之间的极短竞态。
- 新申请先入库、使旧 token 失效，再进行头像/AI 审核；审核的迟到结果不能操作新申请。AI/机器人账号拒绝与超时拒绝共用持久化重试队列。
- 批准 API 的网络/5xx 错误可能是“已经批准，但响应丢失”，不能直接认定失败；批准成功后写库失败也保留待核实状态。超时清理遇到这类记录先核对成员身份，确认已经在群里则恢复为已批准；查成员失败时保留重试，不贸然拒绝。

**平台边界：完全没有任何更新、也没有打开的小程序时，TG 后端不会被唤醒，无法保证在第 10 分钟准时拒绝。** 过期申请不能通过验证，实际关闭会在后续活动中补处理。

## 测试 Bot

- Bot：<https://t.me/Asistanto_Bot>（阿笨-群组看门狗）
- Mini App：<https://app5988483561.tgcloud.ai/>

在 Bot 私聊中发送：

| 命令 | 用途 |
| --- | --- |
| `/start` | 使用说明 |
| `/test` | 独立验证演示，不操作真实群组申请 |
| `/status` | AI、Turnstile 配置状态和当前用户待验证数量 |
| `/help` | 群组配置说明 |

直接用浏览器打开网页没有 Telegram 身份，不能验证。请从 Bot 的按钮打开。

### 真实群组测试

1. 将 Bot 添加为管理员，授予 **邀请用户 / 审批入群申请** 权限。
2. 如需重复拒绝后的封禁，授予 **封禁用户** 权限。
3. 开启“需要管理员批准”。
4. 用另一个账号申请加入，打开私聊中的验证入口并完成验证。

验证后即自动批准，无需再次申请。

## 开发与部署

需要 Node.js 22.13 或更新版本。

```sh
npm install
```

通过 `@BotFather → Bot → Serverless → CLI Access` 获取 `app123:...` 格式的 **CLI Token**。它不同于 Bot API Token。

复制 `.env.tgcloud.example` 为 `.env.tgcloud.local`，写入 Token。如本地网络需要代理，可配置 `TGCLOUD_PROXY`。

```sh
npm run check                 # 打包哈希工具、复制前端、检查模块导入和语法
npm test                      # SQLite + V8 模块集成测试
npm run deploy                # 构建并 tgcloud push
npm run migrate               # 应用新增表/字段
npm run configure             # 将 config.local.json 写入 TG 数据库
npm run status
npm run tgcloud -- webhook
```

首次部署建议：

```sh
npm run build
npm run tgcloud -- push tgcloud/schema.js
npm run migrate
npm run configure
npm run deploy
```

### 已有项目升级超时清理

本次新增 `pending_joins.cleanup_attempts` 和 `cleanup_retry_at`，均为默认值 0 的整数列。先只部署 schema 并迁移，再发布依赖新列的代码，避免代码先上线、数据库尚无新列：

```sh
npm run build
npm run tgcloud -- push tgcloud/schema.js
npm run migrate
npm run deploy
```

旧版仍留存的 `expired` 且 `request_closed=0` 记录会重新进入补清理；已经被旧版删掉的记录无法凭空恢复。部署会自动同步 webhook 的更新类型，新增 `channel_post` 无需手动设置 webhook。

CLI 自动管理 Telegram webhook，不需要手动设置 Bot Token。`npm run tgcloud -- run ...` 可以在真实 TG 沙箱测试本地模块。

## 可选 AI 与 Turnstile 配置

复制 `config.example.json` 为 `config.local.json`。该文件和 `.env.tgcloud.local` 都被 Git 忽略。

```json
{
  "AI_PROVIDER": "gemini_decisions",
  "AI_BASE_URL": "https://generativelanguage.googleapis.com/v1beta",
  "AI_API_KEY": "your-key",
  "AI_MODEL": "gemini-decision-1",
  "AI_AUTO_APPROVE": "strict",
  "TURNSTILE_SITE_KEY": "your-site-key",
  "TURNSTILE_SECRET": "your-secret"
}
```

然后执行 `npm run configure`。配置通过带 CLI 凭据的临时管理函数写入 TG 数据库，管理函数不会作为 Mini App endpoint 部署；配置值不会被打印或发送给前端。

Gemini 可选 `gemini-decision-1`（默认）或 `gemini-decision-2`。已有 Gemini 配置只换模型时，不要用不完整的配置文件覆盖整条记录。先在 AI Studio 确认项目的免费层和配额，运行 `node scripts/decision-model.mjs BOT_USERNAME` 核对当前模型（用户名不带 @），再在命令末尾加 `gemini-decision-2` 切换，或加 `gemini-decision-1` 切回。该命令仅通过 CLI 临时运行，不会部署接口、调用模型或修改其他设置。

- 未配置 AI：所有申请进入验证，不自动放行。仅有职业、联系方式、普通链接、警示语等不算明确广告；缺少任一资料的 AI 拒绝不累计到自动封禁。
- `AI_PROVIDER: "gemini_decisions"` 直连 Google Decisions API；严格自动批准默认开启，可写为 `AI_AUTO_APPROVE: "strict"`；现有或新的 `"off"` 会关闭。Google AI Studio 免费项目的 API Key 即可使用，不需要开通计费；应用无法通过 Key 判定项目是否启用了计费，请在 AI Studio 确认。
- 严格自动批准要求头像、昵称和 bio 都存在，并同时满足：个人资料一致且有明确个人信息、自然的非商业真人照片，两项概率和置信度都至少 0.99；明显广告风险和其他可疑风险，两项概率都不高于 0.01 且置信度至少 0.99。链接/联系方式、卡通头像、模板资料或任何模糊情况走验证，不仅因这些情况拒绝。Gemini 的明显广告分数和置信度均达到 0.95 时拒绝本次申请；只有资料完整且符合原计次条件（明显广告分数和置信度均达到 0.99，四项模型分数均在 0.01–0.99 内），才计入重复拒绝次数。0 或 1 是有效分数，可用于判断是否拒绝本次申请，但不会放宽累积封禁或严格自动批准条件。
- **0.99 是模型分数，不是 99% 真人保证，更不是真人证明。** 盗用照片或精心伪装的账号仍可能被误放行，四项问题也不构成独立身份凭证。如果不能接受仅凭资料就自动批准，请关闭严格 AI 自动批准。
- Gemini 超额、过滤、返回异常或缺字段时均走现有验证；自动批准使用原申请的版本锁和批准恢复机制，不生成新邀请链接。Telegram 批准发生不确定网络/写库错误时保留核实状态，不能贸然拒绝。
- Google 免费层有配额，并可能使用输入改善产品；配置 AI 后会把申请人的可用头像、昵称、简介发送给所选提供商，不发送 Telegram 用户 ID、群组信息、Bot Token 或私聊记录。
- 保留 OpenAI 兼容接口：设置 `AI_PROVIDER: "openai"`、原 API 基址和视觉模型，`AI_AUTO_APPROVE: "off"`。旧配置未填写 provider 时也走此路径，该路径仍不自动放行。
- 未配置 Turnstile：真实入群使用 Telegram `BiometricManager`；`/test` 另有隔离的演示按钮。
- Turnstile 使用时，将生产域名 `app<bot_id>.tgcloud.ai` 加入已有 widget 的允许域名；服务端要求 `success === true`、`action === "join"` 且 hostname 精确匹配。
- 空字符串表示停用对应集成。Turnstile 测试密钥不能用于真实入群。
- 旧 Cloudflare Worker 的密钥不会自动迁移；需要你从原密钥来源填入。

如果希望完全不使用 Cloudflare 服务，可不配置 Turnstile；运行和存储本身均不依赖 Cloudflare。

### 生物识别说明

页面使用 Telegram `BiometricManager`：首次保存随机凭据后要求一次系统认证，后续通过系统认证取回凭据；数据库仅保存其 SHA-256 哈希。Telegram Serverless 验证 Mini App 的用户身份。

`BiometricManager` 不提供可供服务器验证的硬件认证证明，首次注册仍依赖客户端流程。不能把首次生物凭据注册视作硬件证明。目前配置 Turnstile 会提供服务端 CAPTCHA，但生物识别依然是另一种可选方式，并不强制所有人完成 CAPTCHA。

## 目录

```text
tgcloud/schema.js          TG SQLite 数据表
tgcloud/handlers/          消息、入群申请、管理员状态处理
tgcloud/endpoints/         Mini App 的身份校验与验证接口
tgcloud/lib/               审核、验证、放行逻辑
tgcloud/lib/vendor/        构建时内联的 @noble/hashes（MIT）
web/                      静态 Mini App 源码（页面显示“已批准入群”）
dist/                     前端部署产物
scripts/                  构建、检查、配置、代理兼容 CLI
tests/                    关键入群流程集成测试
tgcloud.jsonc             TG 静态托管配置
docs/tgcloud-sdk.md        官方 SDK 参考
src/index.ts              原 Cloudflare Worker 实现
```

后端沙箱只能导入 `sdk` 和 `tgcloud/` 内的 JS。没有 Node、Web Crypto、URL、btoa、setTimeout；头像使用 `api.getFileContent` 获取，出站 HTTP 使用 `sdk.fetch`，随机验证 token 使用 SQLite `randomblob` 生成。

原 Worker 可用 `dev:worker`、`check:worker`、`deploy:worker` 脚本运行，当前默认部署目标为 TG。

参考：[Telegram Serverless](https://core.telegram.org/bots/serverless) · [Telegram Bot API](https://core.telegram.org/bots/api)
