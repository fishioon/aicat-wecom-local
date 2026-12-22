# AICat 企业微信客户端

`@aicat/wecom-local` 将 macOS 或 Windows 上的企业微信会话同步到 [AICat](https://github.com/fishioon/aicat) 的 Room。Agent 通过 MCP 明确请求发送，插件操作本机客户端完成发送。

## 使用

1. 登录企业微信，在 AICat「扩展 → 官方推荐」中安装「企业微信客户端」并启用。首次连接从当前最新消息开始，不导入历史记录。
2. 如需筛选，停用渠道，在「消息同步」中修改 JavaScript 备注正则，保存后重新启用。
   - 私聊默认全部同步。填写正则后按对方备注筛选，包括自己发送的消息，发送权限不变。
   - 群聊默认只收发本人群备注匹配 `^ai\.` 的群。公开群名不参与匹配，清空规则会停止所有群聊收发。
3. 在 Room 设置触发规则。已跳过的消息不会补录，已有定时任务需单独关闭。

图片未缓存时，插件可能自动打开会话。发送期间请勿切换窗口或改动剪贴板。Windows 需要已解锁的交互桌面和回车发送模式。客户端按首个搜索结果打开会话，脚本完成不保证送达。

## 开发

```sh
npm ci
npm run check
npm run e2e -- --aicat ../aicat
npm pack --ignore-scripts
```

[账号、数据库与验收](docs/operation.md) · [消息完整性](docs/message-completeness.md) · [账号资料](docs/self-profile.md) · [红包与转账](docs/payments.md)
