# aicat-wecom-local

`@aicat/wecom-local` 是独立维护的 aicat NPM 消息扩展。本仓库保存扩展实现、包声明与专属 E2E；通用宿主、Room、Agent 调度和 MCP 位于 [aicat](https://github.com/fishioon/aicat)。

Windows 和 macOS 共用只读的 SQLite3MC 数据库读取器，确认 Room 落盘后推进游标。Agent 经 MCP 提交回复后，macOS 使用 AppleScript，Windows 使用 PowerShell 调用企业微信客户端快捷键。脚本搜索目标，回车打开企微选中的结果，再粘贴发送。脚本完成仅代表本地执行确认。

AiCat 根据 Room ID 找到企微原始会话 ID。所有私聊和群聊均会同步到 AiCat，是否自动回复由 Room 的自动处理和触发规则决定。插件发送私聊时，本企业员工优先使用企业邮箱，外部联系人先看备注、再看展示名，缺少可用目标时停发并记录错误。

发送群聊时默认要求群备注命中正则 `^ai\.`（可在插件配置 `group_remark_pattern` 中自定义；留空则按普通逻辑先看群备注、再看群名）。群备注与群名均为空或未命中配置正则时停止发送，保留既有历史。

Windows 需要已登录且未锁定的交互桌面。请使用回车发送模式，保持输入框为空，并避免在发送期间切换窗口或改动剪贴板。搜索使用客户端的首个结果，无法独立核实该结果的会话 ID。

当前账号发出的消息以 `self: true`（自己发送的消息）提交给 aicat，只经 Room 的“自己发送的消息”规则触发 Agent。Agent 回复从数据库回流后同样是 `self: true`；开启该规则时，正则不能匹配 Agent 的回复。平台 Profile、密钥准备、只读数据库、WAL、游标与发送脚本均由本包维护。

本企业员工发来私聊时，扩展核对消息发送者与会话对端，用原生通讯录中的企业 ID 和成员 userid 填写 `sender_identity.authority`、`sender_identity.subject`。外部联系人设置了 `ai.<userid>` 备注时，检查 `ai.` 前缀后原样取后缀作为成员 userid，企业 ID 取当前接入账号所属企业；无 `ai.` 备注或无法核实接入企业时仍正常同步私聊，仅省略 `sender_identity`。群聊、自发和历史消息不附加此私聊身份。宿主在创建或恢复线程时把身份写入固定 MCP Header，并将同一字段交给模型理解发送者；服务端负责会员与关联冲突校验。

支持识别红包祝福语和转账金额、待收款/已收款状态，按非文本消息交给 Agent；字段依据与验收见[红包与转账](docs/payments.md)。

## 开发与打包

```sh
npm ci
npm run check
npm pack --ignore-scripts
```

发布包自带 macOS 通用动态库和 Windows x64、ARM64 动态库。运行 `python3 scripts/build-sqlite3mc.py` 构建 macOS 版本。安装 Zig 后，加 `--target win32-x64` 或 `--target win32-arm64` 构建对应的 Windows 版本。三个目标使用同一份校验过的 SQLite3MC 源码和相同的加密选项。

插件声明固定 username 为 `local`。启用时通过 Channel API v1 的 `connect` 核对当前企业微信身份，返回平台账号 `account_id`。初始化结果保存在账号运行目录。切换企业或账号时会停止收发，恢复原账号后再启用。

消息完整性、嵌套附件与未解析内容的处理见[消息完整性](docs/message-completeness.md)。本轮仅影响新收到的消息，不迁移历史记录。

## 本地数据库

扩展只从数据库和已提交的 WAL 读取消息。首次启用以当前最大消息 ID 为起点。数据库无法打开、表结构不兼容或校验失败时，不接收新消息。旧的可见窗口记录不作为数据库游标使用。

升级前通过 [AICat 离线迁移](https://github.com/fishioon/aicat/blob/main/docs/development.md#渠道账号离线迁移) 核对账号与读取位置。宿主按原始消息时间统一判断是否触发 Agent。

两端都从客户端当前选择的个人资料识别账号，自动准备数据库配置，共用密钥查询、数据库校验和消息读取流程。Windows 默认资料目录为用户文档下的 `WXWork`，读取当前账号的 `Config.cfg` 和 `Data/message.db`。多账号时不根据文件时间或 WAL 猜测。首次成功打开数据库后，AiCat 保存账号绑定与密钥，重连时核对账号和目录后复用。初始化失败时保持停用，不使用读屏或 OCR。

自动初始化直接使用客户端上报的版本号，不限制具体的客户端版本号或可执行文件摘要。客户端更新后，已绑定的账号可继续复用有效配置。如果已安装最新版企业微信，首次初始化仍提示不兼容，请检查插件更新。重定向的 Windows 文档目录和 ARM64 企业微信客户端尚未验证。用户无需填写账号、目录或密钥。启用失败时，扩展页会显示原因。运行日志记录渠道、阶段和扩展声明的错误码，不写入账号凭据。

## 后台验收

```sh
npm run e2e -- --aicat ../aicat
```

验收使用相邻 aicat 工作区的后台构建、本机 NPM registry、隔离 Home 和协议夹具；不依赖已发布的 NPM 版本。报告、日志与截图保存在本仓库 `build/`，不会调用真实账号或显示原生窗口。`--only` 可运行单个场景；真实账号脚本需另外授权后执行。

可用 `python3 e2e/run.py --aicat ../aicat --only wecom-local-agent` 验证独立打包、安装后的消息链路，包括本企业员工、外部联系人备注身份、自发与历史消息身份省略，以及 Agent 输入和显式 MCP 回复。跨服务会员与收藏验收见 netcat 仓库 `web/e2e/assistant-collection.mjs`，覆盖无预绑定的备注身份、无效备注、身份缺失与关联冲突。

## 分发

源码仓库为私有仓库，包尚未发布到公网 NPM。`npm pack` 生成独立归档；NPM 发布与访问控制单独处理。aicat 主仓库与应用资源不包含本扩展源码或归档。

插件会把本地联系人名称与备注、有效群备注与群昵称、头像地址和成员信息同步给 aicat，用于会话列表与历史消息展示。资料更新不重放聊天记录、不触发 Agent，也不覆盖用户自定义的 Room 名称。

插件还会同步当前登录账号自己的姓名、头像，以及名为「个人简介」的自定义属性，通过宿主 `updateDefaults` 提供账号默认 prompt/context。资料更新自动影响后续独立任务，Room 的显式设置优先；不把联系人备注当自身身份，不把资料变更发布成聊天消息。读取格式、冲突处理与验收范围见 [当前登录账号资料](docs/self-profile.md)。
