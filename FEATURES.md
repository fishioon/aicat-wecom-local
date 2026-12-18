# 企业微信客户端

独立 NPM 渠道 `@aicat/wecom-local`，与企业微信 BOT 分开安装、配置和运行。扩展在本仓库独立打包，不随 aicat 应用提供；运行时使用 aicat 的 Bun 宿主。消息契约见[消息接入规范](https://github.com/fishioon/aicat/blob/main/docs/message-ingress-standard.md)。

## 用户入口

扩展 → 推荐 → 企业微信客户端 → 安装 → 启用。启用时检查实际当前 Profile 与账号；匹配且保存的密钥有效时复用，否则只查询一次 CGI3029。响应校验账号、序号、数据库版本与16字节原始密钥，使用原版 SQLite3 Multiple Ciphers 验证私有加密快照后保存。首次 open 失败保持停用。后台恢复或重连只复用已绑定账号的数据；登录账号改变需手动重新启用。当前自动查询限定 macOS arm64 企业微信5.0.13（95049），检查受支持客户端摘要。

扩展页提供启用开关、连接状态和「打开消息」入口。账号、目录和凭据由扩展管理，不显示手动输入表单。公开字段在 extensions.wecom-local.settings，密钥在 credentials/wecom-local.json 的 values（0600），通过 stdin 交包，不写 YAML、Room、日志或参数。真实原生启用的隐私授权与 headless 验证分别验收。

收到新消息后，进入「消息」选择 Room。群聊只接入当前账号的群备注以 `ai.` 开头且后缀含非空白字符的群。企业邮箱和企微应用通知全部接入，其中 `MAIL` 与 `Y:<数字>` 为只读系统会话（`room_type: "system"`，仅存档不自动回复，且外发接口直接拒绝而不执行发送脚本）。私聊取对方的企微本地身份。同企业员工使用原生 `userid`，外部联系人使用原始备注 `ai.<非空 ID>`，前缀区分大小写。每个已接入会话对应一个 Room，按账号及数据目录隔离。Room 设置控制自动处理、Room prompt、model 与触发条件；发送寻址由插件自行完成。包内不声明 Room 模板，新 Room 使用 aicat 默认值：自动处理关闭，Chat 模式开启。Agent 固定 Codex app-server。

## 读取与恢复

企业微信分享的链接卡片（消息类型 13，含公众号文章、外部网页与企微文档卡片）、商品小程序卡片（597）、微盘分享卡片（221）与 XML 分享链接以 `msgtype: "link"` 进入 Room，其中 13 从 protobuf 字段 `1` 读取原文链接、`3` 读取标题、`4` 读取摘要、`7.1` 或 `2` 读取封面。微信小程序卡片（78）以 `msgtype: "weapp"`、图文混排（123）以 `msgtype: "mixed"`、合并转发聊天记录（4）以 `msgtype: "chatrecord"`、官方图文与直播推送（31/676）以 `msgtype: "news"`（`info.item`）、应用通知/收款汇总/新邮件到达/退款/权限配置（573/539/10/547/111）以 `msgtype: "system"`（`info`）进入 Room，均省略 `text` 与 `media_status`。只有图片或封面时，虾虾收到含糊的收藏要求会先询问用户要保存图片还是补充原文。

企微文本引用从 `extra_content` 的 protobuf 字段 `1002.2` 读取直接父消息的 `client_id`。同会话中只有一条更早的匹配消息时，扩展输出 `reply_to: "wecom-local:<message_id>"`。当前正文和真实 @ 保持原样；历史中查不到、匹配有歧义或元数据损坏时，按普通文本接入。

已进入企微图片缓存的 GIF 按原字节交给 aicat，缓存文件缺少 GIF 扩展名时补充 `.gif` 文件名。Agent 可以按需读取原图。

- 从企微邮箱转发到聊天的邮件以 `msgtype: "link"` 进入 Room。原生文件消息从 `MailCardExtension` 读取主题、摘要和转发地址，网页版邮件卡片保留原始读信链接或跳转链接。插件通过 `link.title`、`link.description`、`link.link_url`、`link.image_url` 提交这些字段，并省略 `text` 与 `media_status`。原生卡片缺少转发地址时，`link_url` 字段留空。

- SQLite3MC 2.7.1 使用固定版本和摘要的上游源码构建。Bun 从插件包内加载 macOS 通用动态库，并在真实用户目录下检查客户端数据。Base64 解码后的16字节经 PRAGMA hexkey，aes128cbc legacy=0；数据库只读/query_only，WAL 可见性和提交边界由库处理，不生成明文数据库。
- 首次连接从当前最新 message_id 开始，不导入历史；已有游标按上次保存的 message_id 持续增量补读新消息。每轮按序读取最多 500 行，筛选后一次调用 API 3 的 `publish(messages)`。调用正常返回后保存本轮末行游标，全部被筛掉时直接保存。调用报错时游标保持原位，下轮重读。读取状态只在状态或错误详情变化时上报，恢复正常须等本轮读取及提交完成。
- 群备注读取当前账号 Profile 的 `conv_snapshot`，先核对长度和 MD5，再读取会话列表字段 1。群类型为字段 12 等于 1，字段 2 对应 `R:<群 ID>`，字段 15 中的 104 为群备注。只认小写 `ai.` 前缀，公开群名、成员昵称、群成员拼接的标题均不授予接入。快照缺失、不可用或群记录不唯一时不放行相应群。备注变更以客户端写入快照为准。
- 筛选按 Room ID 找到私聊对方。外部联系人以 `external_user_relation_v3` 中的关系记录为准，优先使用 `real_remarks`，否则使用 `remarks`。员工的 `user_table.corp_id` 必须与当前账号的有效企业 ID 一致，且 `pb_content` 包含非空原生 `userid`。未匹配的会话推进游标而跳过提交。身份或备注修改只影响之后读取的记录，已跳过的消息不会回补。读取身份资料失败时保留游标，等资料可读后继续。
- state/wecom-local/<账号槽摘要>/ 下保存 v2 cursor 和 automation 基线，仅接受当前状态格式；各文件另按账号和目录身份区分。
- local_id/server_id/sequence/发送者为字符串，保留64位精度。消息解析已识别的文本、内置表情与提及分段（含企微内部提及与外部群微信侧提及），未知格式不猜测正文。图片和语音可结合 `content_type` 与媒体封装识别类型，提取可用的 MD5；外部微信图片（`content_type: 101`）从 protobuf 字段 `4/10/26` 解析 `filesize`、`md5sum` 与预览图 URL 的 MD5，优先查 `Caches/Images/<月份>/<md5sum>_HD` 并在缺失时回退 `Caches/Images/<月份>/<urlMD5>`；自定义与外部表情消息（`content_type: 29`）以 `msgtype: "emotion"` 入站，从 protobuf 字段 `4/6/7/8` 解析 `imagesize`、`md5sum`、`width`、`height`，按 `md5sum` 与字段 `1` URL 的 MD5 生成 `emotion.media_id`；原生文件与外部微信文件消息（`content_type: 15/16/102`）从 protobuf 字段 `2/4/10` 解析 `filename`、`fileext`、`filesize`、`md5sum` 并生成 `file.media_id`；聊天视频消息（`content_type: 23/103`）从 protobuf 字段 `3/4/9` 解析 `filesize`、`play_length`、`md5sum`，原生视频（`23`）按字段 `2` 的 MD5、外部视频（`103`）按字段 `9` 生成 `video.media_id`。图片、表情、文件与视频入站均提交元数据，`media_id` 使用消息月份和缓存目录键。插件声明取图、取表情、取文件与取视频均需要渠道会话 ID，调用上限为 20 秒。按需拉取先查当前企微账号对应月份的 `Caches/Images`、`Caches/Emotions`、`Caches/Files` 或 `Caches/Videos` 缓存，未命中时尝试打开对应会话一次，再每隔 500 毫秒查缓存，最多等待 12 秒。会话忙或打开失败时也继续等缓存。同一会话中同一资源的并发请求共用一次打开和等待，结束后清除内存记录。后续主动查询可以重新尝试。表情文件按实际文件头修正图片扩展名；已下载完成的文件与视频保留缓存中的完整文件名。
- 有联系人备注的入站消息通过 `sender_remark` 提交实际发送者的原始备注。外部联系人优先取 `real_remarks`，其次取 `remarks`；同事取 `remark_name`。字段随消息一起进入 Room 和 Agent 输入。
- R:<数字> 为群，包含当前账号的 S:<账号>_<账号> 为私聊，其余 unknown。个人提及由 protobuf 中的正数账号 ID 确定；手打名字不构成提及。
- 当前账号发出的消息（发送者等于 accountId）以 `self: true` 提交，作为“自己发送的消息”保存，不标记为历史。历史基线之前的记录、缺发送者及会话本身作为发送者的记录以 `historical: true` 提交，只保存不触发。
- 触发由 Room 的三项独立规则决定，任一命中即触发一次：Chat 模式（别人发来的私聊、群里真实 @ 当前账号）、规则匹配（正则只匹配别人发来的消息）、自己发送的消息（正则只匹配 `self: true` 的消息）。过期/明显未来、空文本不触发。不从历史或重启恢复任务。

## 回复

Agent 通过 aicat HTTP MCP 的 `messages_send({target_room_id, text})` 发送；每次调用只发送一次并返回回执。aicat 只把会话 ID（roomid）和正文交给本包；本包按会话类型确定客户端的搜索词。

- 私聊按会话 ID 找到对方的用户 ID。内部员工直接使用同企业 `user_table.pb_content` 顶层字段 84 的第一个非空值，不校验邮箱格式或查重。外部联系人使用当前 `ai.` 备注。没有邮箱时记录 `LOCAL_SEND_EMAIL_MISSING`，没有外部联系人备注时记录 `LOCAL_SEND_REMARK_MISSING`。两种情况均不使用姓名或执行脚本。
- 群聊使用完整的私有群备注搜索。每次发送、打开会话和获取媒体前重新检查。其他群的同名备注或公开群名会阻止发送。移除备注或修改前缀后，保留原 Room 历史并停止群收发。
- 群聊搜索词与其他会话重名时记录 `LOCAL_SEND_TARGET_AMBIGUOUS`。缺少搜索词时记录 `LOCAL_SEND_TARGET_UNKNOWN`。两种情况均不执行脚本。
- 邮箱仅在本地打开会话时读取，不加入 Room 资料、消息记录、Agent 输入或发送回执。发送时使用系统剪贴板。

正文由本包按 4000 字节在字符边界拆分，逐段执行发送脚本，任一段失败即停止并让整次回执不为 sent。包内 `send.applescript` 按 bundle id `com.tencent.WeWorkMac` 激活企业微信（不使用 `⌘⇧W` 等全局快捷键，它可能被其他 App 占用），最多等待 3 秒确认企微成为最前面的 App；企微未运行记录 `LOCAL_SEND_WECOM_NOT_RUNNING`。此后每一组按键前都重新确认企微仍在最前面，否则立即以 `LOCAL_SEND_WECOM_NOT_FRONTMOST` 中止，不向其他 App 发送任何按键。随后按 `⌘F` 搜索该会话，回车打开企微选中的结果。未传正文或正文为空且无图片时只打开会话。有正文或图片时，脚本粘贴内容并回车发送。脚本需要真实客户端登录、可用桌面与辅助功能权限，会使用窗口和剪贴板。

发送脚本串行，12秒超时。正常结束返回 sent / confirmation=client_script，没有数据库消息ID，不表示平台送达或已读。错误/超时/中断（含会话名称解析失败）为 unknown，不自动重发；具体错误码记录在宿主运行日志中，不作为渠道读取状态。发送本身只记录在运行日志 `home/logs/aicat.log`，不写入 Room 的 `context/messages.log`。

Agent 可通过 `messages_send({target_room_id, file: {path}})` 发送一个原文件，`path` 相对于目标 Room。宿主校验文件后，插件将原文件 URL 放入剪贴板并粘贴发送，不解码、不转码、不按格式分支。PNG、JPEG、WebP 由企微作为图片发送，GIF 作为表情发送并保留动画。文件与文本一样，在发送脚本正常结束后返回执行结果，不等待数据库回流。

Agent 回复随后从数据库回流，与人工在客户端发送的消息一样是 `self: true`（自己发送的消息），本包和 aicat 都不区分两者。因此回流只会经“自己发送的消息”规则触发；开启该规则时，正则不能匹配 Agent 的回复，否则回复会再次触发 Agent。

## 验证

在本仓库执行完整后台验收或单个场景：

```sh
npm run e2e -- --aicat ../aicat
npm run e2e -- --aicat ../aicat --only wecom-local-agent
npm run e2e -- --aicat ../aicat --only wecom-local-send
npm run e2e -- --aicat ../aicat --only wecom-local-ui
```

使用独立 Python/OpenSSL 合成加密 DB/WAL、实际NPM包与Bun、Room、调度、HTTP MCP；模型与发送脚本为协议边界替身，不访问真实账号、不显示原生窗口。检查首次跳历史/后续续读、64位ID、WAL、损坏/锚点/错误密钥、确认失败、重推、Chat/正则/自己发送三类触发（含 Agent 回复回流不自触发）、MCP 认证和发送回执；保存报告、日志及截图。

需要用户明确指定账号、会话并授权后才使用 *-live 入口：wecom-local-live.py 验证真实只读库；wecom-local-initialize-live.cjs 验证真实Profile与一次查询；wecom-local-send-live.py 会真实发送；wecom-local-agent-live.py 仅观察任务及回流。真实窗口与真实送达不能由后台替身结果代替。

客户端读取状态码的中英文恢复提示在 package.json 的 aicat.statusMessages 中声明，由 aicat 通用宿主按界面语言显示；扩展不向主仓库加入平台错误表。UI 场景使用合成数据库触发真实读取错误并验证恢复，在「消息」页 Room 设置中保存自己发送规则和 prompt，并通过真实 MCP 与脚本替身验证长文本分段发送及插件解析出的会话名称。send 场景覆盖名称解析不到时不执行脚本。全局快捷键和实际收件会话由授权的 live 发送验证。

## 会话展示信息

插件读取本地 `user.db`、`session.db` 与可用的 `user_extend.db`，输出联系人名称/备注、群备注/群昵称、头像地址及成员展示信息。企微应用通知优先使用 `session.db` 的会话名称，缺失时显示 `应用通知 · <编号>`。展示信息通过通用 `api.updateRoom` 同步给 aicat，和消息采集游标分开。改名不重放历史或触发 Agent。只读取展示所需字段，不输出通讯录里的电话或邮箱。可选资料库缺失或读取失败保留上次结果，消息库仍按原流程读取；缺少头像由宿主使用默认图标。

`python3 e2e/run.py --aicat ../aicat --only wecom-local-agent` 验证加密资料库到 Room、仅展示更新不触发任务，以及消息→Room→Agent→显式 HTTP MCP→发送脚本→数据库回流的完整链路。`--only wecom-local-ui` 额外验证真实包安装、名称与成员信息同步及消息页 Room 列表。平台、头像与 Codex 使用夹具，不代表真实发送或原生桌面验收。
