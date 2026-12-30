# 企业微信客户端 `content_type` 与 Protobuf 映射表

本表整理自两部分证据：
1. **客户端分类家族**：macOS arm64 企业微信 `5.0.13 (95049)` 二进制中 `MESSAGE` 表按 `content_type` 过滤的原生 SQL 条件；
2. **字段与缓存映射**：已通过真实加密 `message.db` 样本与本地 `Caches/` 目录核实的 Protobuf 字段编号与缓存键规则。

按照仓库约定，仅对已核实样本的 `content_type` 输出对应会话存档 `msgtype` 和字段；尚未核实字段结构的类型保留为未解析。

## 客户端 `content_type` 分类家族（企业微信 5.0.13）

| 类别 | 客户端 `content_type` 集合 | 说明 |
| --- | --- | --- |
| 文本 | `0`, `2`, `6`, `1001`, `1002`, `1003`, `1006` | `0`/`2` 为常规文本与带 `@` 提及分段；`1001`~`1006` 为系统/文本类变体 |
| 图片 | `7`, `14`, `48`, `101`, `653` | `14` 为企微内部图片（DER 传输封装）；`101` 为外部微信互通图片 |
| 表情 | `29` | 企微自定义表情与外部微信表情（`emotion`） |
| 文件 | `8`, `15`, `20`, `49`, `102`, `221`, `570`, `651`, `654`, `656` | `15`/`16` 为企微内部文件；`102` 为外部微信互通文件；`8` 等可携带转发邮件扩展 `f1003` |
| 视频 | `5`, `17`, `22`, `23`, `51`, `103`, `652`, `655` | `23` 为企微内部视频；`103` 为外部微信互通视频 |
| 语音 | `9`, `16` | `16` 为 DER 传输封装语音（`fields[9][0] === 5`） |
| 合并转发 | `4`, `36`, `152` | `4` 为聊天记录合并转发（`chatrecord`）；`673` 可包含嵌套转发；`36`/`152` 待样本核实 |
| 链接 / 卡片 | `13`, `78`, `123`, `151`, `597` | `13` 为分享链接、公众号文章与视频号卡片；`78` 为微信小程序卡片（`weapp`）；`123` 为图文混排（`mixed`）；`597` 为商品小程序卡片（`link`） |
| 红包 / 转账 | `26`, `588`, `589` | `26` 为红包；`588` 待收款转账；`589` 已收款转账（详见 [payments.md](payments.md)） |
| 邮件 / 通知 | `10`, `31`, `111`, `539`, `547`, `573`, `676` | `10` 邮件到达通知；`31`/`676` 官方图文与直播推送（`news`）；`111` 权限配置通知；`539` 收款汇总；`547` 退款通知；`573` 企微应用统计与通知卡片 |

## 已核实的 Protobuf 字段与缓存拉取规则

| `content_type` | `msgtype` | 已核实字段映射 | 本地缓存路径与内部键 |
| --- | --- | --- | --- |
| `0, 2, 6, 1001, 1002, 1003, 1006` | `text` | `f1` 重复分段（`kind=0/3` 文本，`kind=5/10` `@` 提及）；`extra_content` `f1002.f2` 为引用 `client_id` | 无 |
| `14`（DER `fields[9]=1`） | `image` | DER `fields[8]`（16 字节）→ `image.md5sum` | `Caches/Images/<YYYY-MM>/<md5sum>_HD/`；`缓存键 = <YYYY-MM>:<md5sum>` |
| `101` | `image` | `f4` → `image.filesize`；`f10` → `image.md5sum`；`f26` 预览图 URL | 优先 `Caches/Images/<YYYY-MM>/<md5sum>_HD/`，无原图时回退 `Caches/Images/<YYYY-MM>/<md5(f26)>/`；`缓存键 = <YYYY-MM>:<md5sum>:<md5(f26)>` |
| `29` | `emotion` | `f4` → `emotion.imagesize`（可选）；`f6` → `emotion.md5sum`；`f7` → `emotion.width`；`f8` → `emotion.height`；`f1` 表情 URL | 依次查 `Caches/Emotions/<YYYY-MM>/<md5sum>/` 与 `Caches/Emotions/<YYYY-MM>/<md5(f1)>/`，按文件头魔数修正扩展名；`缓存键 = <YYYY-MM>:<md5sum>:<md5(f1)>` |
| `15, 16, 102` | `file` | `f2` → `file.filename` / `fileext`；`f4` → `file.filesize`；`f10` → `file.md5sum` | `Caches/Files/<YYYY-MM>/<md5sum>/<filename>`；`缓存键 = <YYYY-MM>:<md5sum>` |
| `23` | `video` | `f2` 文件 ID；`f3` → `video.filesize`；`f4` → `video.play_length`；`f9` → `video.md5sum` | `Caches/Videos/<YYYY-MM>/<md5(f2)>/`；`缓存键 = <YYYY-MM>:<md5(f2)>` |
| `103` | `video` | `f3` → `video.filesize`；`f4` → `video.play_length`；`f9` → `video.md5sum` | `Caches/Videos/<YYYY-MM>/<md5sum>/`；`缓存键 = <YYYY-MM>:<md5sum>` |
| `13` | `link` / `sphfeed` | `f1` URL、`f2` 封面/图标、`f3` 标题/描述、`f4` 描述/作者、`f7.f1` 封面 | 无本地媒体缓存 |
| `78` | `weapp` | `f107` 小程序卡片：`f1` `username`、`f7`（回退顶层 `f3`）`title`、`f8` `description`、`f10` `displayname` | 无本地媒体缓存 |
| `597` | `link` | `f9` 标题、`f13` 店铺摘要、`f8` 封面、`f50.f2` 跳转链接 | 无本地媒体缓存 |
| `221`（含 `f34.f2`） | `link` | `f34.f2` 微盘分享卡片：`f1` 分享链接、`f2`（回退 `f33`）图标、`f3`（回退 `f2`）文件名、`f4` 大小描述 | 无本地媒体缓存 |
| `123, 673` | `mixed` | `f1` 重复子项，按 `f5` 子类型与唯一载荷字段共用正文解析 | 子消息的 `media_id` 可直接拉取 |
| `4` | `chatrecord` | `f2` 标题、`f1` 重复子消息（`f2` 时间、`f5` 类型、唯一载荷；已核实 `f101` 文本、`f103` 图片、`f105` 链接、`f107` 嵌套记录） | 子消息的 `media_id` 可直接拉取 |
| `31, 676` | `news` | `31` 从重复 `f1`、`676` 从 `f4` 提取 `info.item[]`（`title`/`description`/`url`/`picurl`） | 无本地媒体缓存 |
| `10, 111, 539, 547, 573` | `system` | 结构化写入 `info`：`573` 解析 `f2` JSON、`539` 解析收款汇总、`10` 解析邮件通知、`547` 解析退款通知、`111` 解析权限通知 | 无本地媒体缓存 |
| `8, 15, 20, 49, 102, 221, 651, 654`（含 `f1003`） | `link` | `f1003` 转发邮件扩展：`f1/f10` 标题、`f4/f11` 摘要、`f9` 读信链接 | 无本地媒体缓存 |
| `26, 588, 589` | `redpacket` / `transfer` | 见 [payments.md](payments.md) | 无 |

媒体引用使用 Base64URL 编码的 JSON，包含版本 v、原会话 roomid 和消息 msgid。仅当消息含多个原件时增加 type 和 key。引用只用于定位，可原样转交。插件在当前账号的消息库中按来源会话和消息查询，再从原消息选择附件。知道有效定位字段的调用方也能构造引用。

macOS 视频号卡片在 mixed 内保留 sphfeed 和原链接，有可识别的 export 标识时附上 sphfeed.media_id。按需使用当前账号解析并下载到指定目录。登录失效、没有可用视频或超出 50 MiB 时无法取回原件。

格式对齐与未知内容保留规则见[消息完整性](message-completeness.md)。
