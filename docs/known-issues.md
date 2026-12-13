# 待处理问题

## Room 写盘失败后仍确认批次

状态：按用户 2026-12-09 的决定，本轮不改接收语义，后续单独修复。

宿主 `internal/messages/ingress.go` 在批次中某个 Room 写入失败时记录日志并继续；`internal/messages/channel.go` 随后仍返回 `accepted`。企微插件收到确认后推进游标，失败的消息不会自动重试。批次重放当前也不去重；这是同一接收语义问题，未在本轮修改。

复现：在隔离 Home 中把目标 `rooms/<id>/context/messages.log` 建成目录，再向该会话输入一条消息。日志出现 `room message write failed`，但插件游标仍越过该消息。

本轮移除了扩展 `e2e/wecom-local.py` 和 `e2e/wecom-local-new-messages.py` 中要求写盘失败后保留游标并重试、以及强制回退游标后去重的检查；旧 `unconfirmed.json` 待确认事件迁移检查也从本轮移除；当前宿主已无该读取路径，不在消息格式修复中补回。保留正常收取、停用期间消息、重启与其他 E2E。移除不代表问题已修复。宿主完整后台 E2E 仍覆盖当前的失败日志行为。

后续若改为落盘成功才确认，需同时覆盖批次部分成功后的重试去重，避免重复记录与重复回复。
