# 当前登录账号资料

`SelfProfileReader` 只读取配置绑定账号在 `user.db/user_table` 中的一行，不使用会话昵称、联系人备注或消息发送者资料作为自身身份。姓名来自 `name/english_name`，头像来自客户端原始字段 `avator_url`。

个人简介从该行 `pb_content` 的用户自定义属性中按精确名称「个人简介」读取。两个属性集合出现不同值时报告冲突并保留上次成功默认配置，不自行选择其中之一。空值或该命名属性被移除时，后续快照不再包含旧简介。

解析使用的 protobuf 结构：

| 层级 | 字段 |
| --- | --- |
| `CRTX_WWK.UserInfo` | 53、90：`SelfAttrInfo` |
| `SelfAttrInfo` | 1：重复的 `AttrInfo` |
| `AttrInfo` | 1：名称，2：值，3：字段 ID，4：字段类型 |

以上消息结构依据已安装企微 5.0.13（build 95049）静态解析器、虚表类型名及 Objective-C 包装属性映射核对。目标二进制 SHA-256 为 `079eabdc95281c62b4daf7f431124dff53caf5d11ccbe1f8715b2b2f56a4daf2`。字段类型枚举不作额外解释，只读取命名属性的 UTF-8 值；53、90 的内外部分类不作假定。`pb_content` 的用户资料使用延续现有员工 ID 读取约定；静态结构验证与真实账号端到端验收是不同证据。

轮询先检查 `user.db` 和 WAL 的文件签名，变化时重新读取；内容变化后调用宿主的 `updateDefaults`，成功确认才记录已同步版本。读取失败不覆盖上次成功快照，连接状态附带资料错误；消息接入与 Agent 调度继续使用上次成功配置。资料同步先于同批消息提交，不产生聊天记录或触发 Agent。

默认配置使用现有字段：prompt 包含账号姓名和本人填写的个人简介，context 提供 `self_name` 与 `self_avatar`。aicat 负责全局默认、渠道默认及 Room 覆盖项的合并，下一轮独立任务更新已有 thread。简介中的链接作为文本保留，不自动抓取。

## 验证

```sh
npm run check
python3 e2e/run.py --aicat ../aicat --only wecom-local-agent
```

定向 E2E 使用实际 NPM 包、加密 SQLite/WAL、aicat Room、Codex 协议夹具、真实 HTTP MCP 与发送脚本边界夹具，覆盖本人资料初次注入、两个属性集合、资料变更、简介清空、同名简介冲突、Room 覆盖及原 thread 继续执行。不会读取真实账号资料、发送真实消息或打开原生窗口。
