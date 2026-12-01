# aicat-wecom-local

`@aicat/wecom-local` 是独立维护的 aicat NPM 消息扩展。本仓库保存扩展实现、包声明与专属 E2E；通用宿主、Room、Agent 调度和 MCP 位于 [aicat](https://github.com/fishioon/aicat)。

读取 macOS 企业微信客户端的本地会话，确认 Room 落盘后推进游标；通过客户端脚本发送 Agent 经 MCP 提交的文本：插件按会话从本地数据库取联系人备注/名称或群名搜索，回车打开企微选中的结果，再粘贴发送，Room 设置里没有外发名称。脚本完成仅代表本地执行确认。

当前账号发出的消息以 `self: true`（自己发送的消息）提交给 aicat，只经 Room 的“自己发送的消息”规则触发 Agent。Agent 回复从数据库回流后同样是 `self: true`；开启该规则时，正则不能匹配 Agent 的回复。平台 Profile、密钥准备、只读数据库、WAL、游标与发送脚本均由本包维护。

本企业员工发来私聊时，扩展核对消息发送者与会话对端，用原生通讯录中的企业 ID 和成员 userid 填写 `sender_identity.authority`、`sender_identity.subject`。外部联系人私聊使用服务端写入的客服备注 `ai.<userid>` 解析成员 userid（检查 `ai.` 前缀后原样取后缀），企业 ID 取当前接入账号所属企业。无有效备注或无法核实接入企业时不放行私聊；群聊、自发和历史消息不附加此私聊身份。宿主在创建或恢复线程时把身份写入固定 MCP Header，并将同一字段交给模型理解发送者；服务端负责会员与关联冲突校验。

支持识别红包祝福语和转账金额、待收款/已收款状态，按非文本消息交给 Agent；字段依据与验收见[红包与转账](docs/payments.md)。

## 开发与打包

```sh
npm ci
npm run check
npm pack --ignore-scripts
```

## 后台验收

```sh
npm run e2e -- --aicat ../aicat
```

验收使用相邻 aicat 工作区的后台构建、本机 NPM registry、隔离 Home 和协议夹具；不依赖已发布的 NPM 版本。报告、日志与截图保存在本仓库 `build/`，不会调用真实账号或显示原生窗口。`--only` 可运行单个场景；真实账号脚本需另外授权后执行。

可用 `python3 e2e/run.py --aicat ../aicat --only wecom-local-agent` 验证独立打包、安装后的消息链路，包括本企业员工、外部联系人备注身份、自发与历史消息身份省略，以及 Agent 输入和显式 MCP 回复。跨服务会员与收藏验收见 netcat 仓库 `web/e2e/assistant-collection.mjs`，覆盖无预绑定的备注身份、无效备注、身份缺失与关联冲突。

## 分发

源码仓库为私有仓库，包尚未发布到公网 NPM。`npm pack` 生成独立归档；NPM 发布与访问控制单独处理。aicat 主仓库与应用资源不包含本扩展源码或归档。

插件会把本地联系人名称与备注、群名与群昵称、头像地址和成员信息同步给 aicat，用于会话列表与历史消息展示。资料更新不重放聊天记录、不触发 Agent，也不覆盖用户自定义的 Room 名称。

插件还会同步当前登录账号自己的姓名、头像，以及名为「个人简介」的自定义属性，通过宿主 `updateDefaults` 提供账号默认 prompt/context。资料更新自动影响后续独立任务，Room 的显式设置优先；不把联系人备注当自身身份，不把资料变更发布成聊天消息。读取格式、冲突处理与验收范围见 [当前登录账号资料](docs/self-profile.md)。
