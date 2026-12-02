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
| 合并转发 | `4`, `36`, `152` | `wwk_richmessage::ForwardMessages`（聊天记录合并转发，待补全嵌套解析） |
| 链接 / 卡片 | `13`, `78`, `123`, `151` | `13` 为分享链接、公众号文章与视频号卡片；`78` 为微信小程序卡片（待补全 `weapp` 解析） |
| 红包 / 转账 | `26`, `588`, `589` | `26` 为红包；`588` 待收款转账；`589` 已收款转账（详见 [payments.md](payments.md)） |
| 邮件 / 通知 | `10`, `539`, `573` | `10` 邮件到达通知；`539` 收款汇总；`573` 企微应用统计卡片 |

## 已核实的 Protobuf 字段与缓存拉取规则

| `content_type` | `msgtype` | 已核实字段映射 | 本地缓存路径与 `media_id` 键 |
| --- | --- | --- | --- |
| `0, 2, 6, 1001, 1002, 1003, 1006` | `text` | `f1` 重复分段（`kind=0/3` 文本，`kind=5/10` `@` 提及）；`extra_content` `f1002.f2` 为引用 `client_id` | 无 |
| `14`（DER `fields[9]=1`） | `image` | DER `fields[8]`（16 字节）→ `image.md5sum` | `Caches/Images/<YYYY-MM>/<md5sum>_HD/`；`media_id = <YYYY-MM>:<md5sum>` |
| `101` | `image` | `f4` → `image.filesize`；`f10` → `image.md5sum`；`f26` 预览图 URL | 优先 `Caches/Images/<YYYY-MM>/<md5sum>_HD/`，无原图时回退 `Caches/Images/<YYYY-MM>/<md5(f26)>/`；`media_id = <YYYY-MM>:<md5sum>:<md5(f26)>` |
| `29` | `emotion` | `f4` → `emotion.imagesize`（可选）；`f6` → `emotion.md5sum`；`f7` → `emotion.width`；`f8` → `emotion.height`；`f1` 表情 URL | 依次查 `Caches/Emotions/<YYYY-MM>/<md5sum>/` 与 `Caches/Emotions/<YYYY-MM>/<md5(f1)>/`，按文件头魔数修正扩展名；`media_id = <YYYY-MM>:<md5sum>:<md5(f1)>` |
| `15, 16, 102` | `file` | `f2` → `file.filename` / `fileext`；`f4` → `file.filesize`；`f10` → `file.md5sum` | `Caches/Files/<YYYY-MM>/<md5sum>/<filename>`；`media_id = <YYYY-MM>:<md5sum>` |
| `23` | `video` | `f2` 文件 ID；`f3` → `video.filesize`；`f4` → `video.play_length`；`f9` → `video.md5sum` | `Caches/Videos/<YYYY-MM>/<md5(f2)>/`；`media_id = <YYYY-MM>:<md5(f2)>` |
| `103` | `video` | `f3` → `video.filesize`；`f4` → `video.play_length`；`f9` → `video.md5sum` | `Caches/Videos/<YYYY-MM>/<md5sum>/`；`media_id = <YYYY-MM>:<md5sum>` |
| `13` | `link` / `sphfeed` | `f1` URL、`f2` 视频号封面、`f3` 标题/描述、`f4` 描述/作者、`f7.f1` 封面 | 无本地媒体缓存 |
| `8, 15, 20, 49, 102, 221, 651, 654`（含 `f1003`） | `link` | `f1003` 转发邮件扩展：`f1/f10` 标题、`f4/f11` 摘要、`f9` 读信链接 | 无本地媒体缓存 |
| `26, 588, 589` | `redpacket` / `transfer` | 见 [payments.md](payments.md) | 无 |
