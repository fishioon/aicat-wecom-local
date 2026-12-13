# 消息格式

以企业微信会话内容存档解密后的消息结构为准。参考[官方文档](https://developer.work.weixin.qq.com/document/path/91774)及可读取的[文档镜像](https://qiyeweixin.apifox.cn/doc-417836)。

普通消息和转发子消息共用 `messageBody`。容器仅解析子类型、载荷、时间及顺序，不再为转发维护文本/图片专用的解析器。

| 内容 | 输出结构 |
| --- | --- |
| 文本 | `msgtype: text`，`text.content` |
| 分享链接 | `msgtype: link`，`link.title/description/link_url/image_url` |
| 合并转发 | `msgtype: chatrecord`，`chatrecord.title/item` |
| 合并转发子项 | `type: ChatRecordText/ChatRecordLink/…`，`msgtime` 为秒，`content` 为对应消息体的 JSON 字符串 |
| 混排 | `msgtype: mixed`，`mixed.item[].type/content` |
| 图文消息 | `msgtype: news`，`info.item` |

已核实客户端容器类型 `4/123/673`。子项使用 `f5` 类型与 `f100–199` 中唯一的载荷字段。链接、图片、文件、视频、语音及卡片复用普通消息解析，保留顺序和嵌套结构。缺少封面、作者或描述不再导致可读链接被过滤。

来源是否群聊尚未核实，省略 `from_chatroom`，不固定写成 `false`。不新增 `sender_name`、`original`、`parsing` 等字段，也不建立每条消息的额外原文文件或大消息附件协议。

## 本地来源与存档接口的区别

- 媒体字段沿用已核实的存档字段；本地缓存使用现有 `media_id`，不伪造 SDK 才能提供的 `sdkfileid`。嵌套媒体与普通媒体通过同一 `messages_get_media` 读取，并限定在当前 Room。
- 客户端通知、转账等无已核实存档对应结构的消息，保留现有本地类型与 `info` / `transfer`，不宣称它们是官方格式。
- 未知或损坏的消息沿用 `unknown`；其 `info` 保留 `content_type` 与 Base64 `raw_content`。未知子项保留在原位置，其 `content` 使用同样的内容。这是本地未解析占位，不是存档定义的新类型。不会把缺少媒体引用等同于整条消息未知。
- 递归深度超过 16 层时将该子树保留为未解析原始载荷，避免异常输入无限展开。其余读取、传输大小限制沿用现有实现；本轮不增加原文文件回退机制。

只处理新收到的消息，不迁移或改写历史数据。Room 写盘确认问题另见[待处理问题](known-issues.md)。

## 验收

`e2e/message_content_fixture.py` 从加密数据库经过插件、Room、Agent 输入和 MCP，验证 56 条无封面链接、未知条目原位保留、嵌套转发、图片/文件/语音缓存读取、较大消息完整正文及可选字段缺失。模型与桌面发送使用边界夹具，不向真实账号发送消息。

```sh
python3 e2e/run.py --aicat ../aicat --only wecom-local-replies
```

全套验收：`npm run e2e -- --aicat ../aicat`。
