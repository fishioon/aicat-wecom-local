# 企业微信客户端

独立 NPM 渠道 `@aicat/wecom-local`，与企业微信 BOT 分开安装、配置和运行。扩展在本仓库独立打包，不随 aicat 应用提供；运行时使用 aicat 的 Bun 宿主。消息契约见[消息接入规范](https://github.com/fishioon/aicat/blob/main/docs/message-ingress-standard.md)。

## 用户入口

扩展 → 推荐 → 企业微信客户端 → 安装 → 启用。启用时检查实际当前 Profile 与账号；匹配且保存的密钥有效时复用，否则只查询一次 CGI3029。响应校验账号、序号、数据库版本与16字节原始密钥，使用原版 SQLite3 Multiple Ciphers 验证私有加密快照后保存。失败保持停用，无后台自动查询重试。当前自动查询限定 macOS arm64 企业微信5.0.13（95049），检查受支持客户端摘要。

高级设置默认折叠，仅公开 accountId/dataDir 与私有 key；无 Codex、自动处理、model、prompt 或会话规则。公开字段在 extensions.wecom-local.settings，密钥在 credentials/wecom-local.json 的 values（0600），通过 stdin 交包，不写 YAML、Room、日志或参数。真实原生启用的隐私授权与 headless 验证分别验收。

收到新消息后，进入「消息」选择 Room。每个私聊/群聊一个 Room，按账号及数据目录隔离。Room 设置控制自动处理、Room prompt、model、触发条件与客户端唯一会话搜索名。包内不声明 Room 模板，新 Room 使用 aicat 默认值：不自动处理，仅开启 Chat 模式。Agent 固定 Codex app-server，无渠道级选择。

## 读取与恢复

- SQLite3MC 2.7.0 使用未修改的上游锁定源码与摘要构建，Bun 通过应用共享库加载。Base64 解码后的16字节经 PRAGMA hexkey，aes128cbc legacy=0；数据库只读/query_only，WAL 可见性和提交边界由库处理，不生成明文数据库。
- 首次连接从当前最新 message_id 与锚点开始，不导入历史；已有游标增量补读停用期间的新消息。升级的旧游标保留。每批收到 Room fsync 确认后推进；写入失败不确认、不推进。
- state/wecom-local/<账号槽摘要>/ 下保存 cursor、message-format 和 automation 基线；各文件另按账号和目录身份区分。重启核对锚点，ID 倒退、锚点丢失或替换时停止，不自行清除进度。
- local_id/server_id/sequence/发送者为字符串，保留64位精度。原始载荷为 raw_content；新消息解析已识别的文本/提及分段，未知格式保留可见文本与原始数据。媒体仅元数据，不下载正文。
- R:<数字> 为群，包含当前账号的 S:<账号>_<账号> 为私聊，其余 unknown。提及由 protobuf 数值ID确定，0表示所有人；手打名字不构成提及。
- 当前账号发出的消息（发送者等于 accountId）以 `self: true` 提交，作为“自己发送的消息”保存，不标记为历史。历史基线之前的记录、缺发送者及会话本身作为发送者的记录以 `historical: true` 提交，只保存不触发。
- 触发由 Room 的三项独立规则决定，任一命中即触发一次：Chat 模式（别人发来的私聊，或群里真实 @ 当前账号；@所有人不算）、规则匹配（正则只匹配别人发来的消息）、自己发送的消息（正则只匹配 `self: true` 的消息）。媒体、过期/明显未来、空文本不触发。不从历史或重启恢复任务。

## 回复

Agent 通过 aicat HTTP MCP 的 `messages_send({target_room_id, text, reply_to?})` 发送；每次调用只发送一次并返回回执。aicat 用 Room 保存的客户端唯一会话搜索名作为 search_name 交给本包，未配置时脚本不执行，回执不为 sent；宿主不从数字ID猜名称。`reply_to` 只有在目标 Room 的平台消息中存在时才转交，本包当前不使用它。包内 send.applescript 使用搜索、粘贴、回车，需要真实客户端登录、可用桌面与辅助功能权限，会使用窗口和剪贴板。

发送脚本串行，12秒超时。正常结束返回 sent / confirmation=client_script，没有数据库消息ID，不表示平台送达或已读。错误/超时/中断为 unknown，不自动重发。发送本身只记录在运行日志 `home/logs/aicat.log`，不写入 Room 的 `context/messages.log`。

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

客户端读取状态码的中英文恢复提示在 package.json 的 aicat.statusMessages 中声明，由 aicat 通用宿主按界面语言显示；扩展不向主仓库加入平台错误表。UI 场景使用合成数据库触发真实读取错误并验证恢复，在「消息」页 Room 设置中保存搜索名、自己发送规则和 prompt，并通过真实 MCP 与脚本替身验证长文本分段发送。

## 会话展示信息

插件读取本地 `user.db`、`session.db` 与可用的 `user_extend.db`，输出联系人名称/备注、群名/群昵称、头像地址及成员展示信息。通过通用 `api.updateRoom` 同步给 aicat，和消息采集游标分开；改名不重放历史、不触发 Agent、不覆盖 Room 自定义名称。只读取展示所需字段，不输出通讯录里的电话或邮箱。可选资料库缺失或读取失败保留上次结果，消息库仍按原流程读取；缺少头像由宿主使用默认图标。

`python3 e2e/run.py --aicat ../aicat --only wecom-local-agent` 验证加密资料库到 Room、仅展示更新不触发任务，以及消息→Room→Agent→显式 HTTP MCP→发送脚本→数据库回流的完整链路。`--only wecom-local-ui` 额外验证真实包安装、名称与成员信息同步及消息页 Room 列表。平台、头像与 Codex 使用夹具，不代表真实发送或原生桌面验收。
