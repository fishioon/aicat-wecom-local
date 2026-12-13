# 红包与转账

消息类型在渠道解析，宿主将消息体原样写入 Room 并交给 Agent。非文本支付消息不生成 `text`。

| 客户端类型 | 消息类型 | 已核实字段 |
| --- | --- | --- |
| 26 | `redpacket` | `redpacket.wish`：祝福语 |
| 588 | `transfer` | `transfer.amount_fen`：金额，单位分；`status: "pending"`：待收款 |
| 589 | `transfer` | `transfer.amount_fen`：金额，单位分；`status: "received"`：平台显示已收款 |

官方[获取会话内容](https://developer.work.weixin.qq.com/document/path/91774)中的红包消息体为 `redpacket`，包含 `type`、`wish`、`totalcnt`、`totalamount`，金额单位分；互通红包 `external_redpacket` 同样使用 `redpacket` 消息体。官方文档没有转账消息结构，`transfer` 是本地扩展字段。

映射依据为 2026-12-01 只读核对的企微客户端数据库消息：类型 26 的 protobuf 字段 2 为祝福语、字段 11 为手机版领取提示；588/589 的字段 3 分别为状态 1/2，字段 11 为金额，字段 100/101 提供“请收款”/“已收款”标签。金额与实际聊天中的 100 元转账对应 10000 分。类型、状态和金额字段有效时输出转账，不再依赖中文展示标签；未知状态、重复关键字段或损坏内容沿用 `unknown`，原始载荷保留在 `info.raw_content`（Base64）。

红包当前样本不足以核实金额、个数、种类及领取状态的本地字段，因而省略这些字段。领取提示中的人名不映射为身份。已识别的支付消息不输出交易链接、票据和未经核实的字段。`self` 仍由原始发送账号判断，自己发出的收款状态只进入历史，默认不触发回复。

`e2e/payment_fixture.py` 保留原始 protobuf 字段编号、wire type 和层级，账号、交易标识、链接及展示名称均已替换。可重复验收：

```sh
python3 e2e/run.py --aicat ../aicat --only wecom-local-payments
```

验收使用真实加密数据库与插件、Room、MCP，Codex 和客户端发送边界使用协议替身；不执行真实收款，也不证明真实模型回复措辞。
