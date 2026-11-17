# aicat-wecom-local

`@aicat/wecom-local` 是独立维护的 aicat NPM 消息扩展。本仓库保存扩展实现、包声明与专属 E2E；通用宿主、Room、Agent 调度和 MCP 位于 [aicat](https://github.com/fishioon/aicat)。

读取 macOS 企业微信客户端的本地会话，确认 Room 落盘后推进游标；通过客户端脚本发送 Agent 经 MCP 提交的文本：插件按会话从本地数据库取联系人备注/名称或群名搜索，打开后核对会话标题一致才粘贴发送，Room 设置里没有外发名称。脚本完成仅代表本地执行确认。

当前账号发出的消息以 `self: true`（自己发送的消息）提交给 aicat，只经 Room 的“自己发送的消息”规则触发 Agent。Agent 回复从数据库回流后同样是 `self: true`；开启该规则时，正则不能匹配 Agent 的回复。平台 Profile、密钥准备、只读数据库、WAL、游标与发送脚本均由本包维护。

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

## 分发

源码仓库为私有仓库，包尚未发布到公网 NPM。`npm pack` 生成独立归档；NPM 发布与访问控制单独处理。aicat 主仓库与应用资源不包含本扩展源码或归档。

插件会把本地联系人名称与备注、群名与群昵称、头像地址和成员信息同步给 aicat，用于会话列表与历史消息展示。资料更新不重放聊天记录、不触发 Agent，也不覆盖用户自定义的 Room 名称。
