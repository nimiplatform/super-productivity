# Super Productivity 超级效率

Super Productivity 是一款本地优先的 GTD 任务管理、时间盒规划、番茄专注计时与工时追踪工具，已完整适配 Nimi 平台。

## 立即开始使用

支持 **访客预览（Guest Preview）**，无需登录即可直接进入工作区。点击顶部 **+** 按钮（或按 `Shift+A`）创建任务，设置预估耗时、项目与标签，开启计时器或番茄专注模式，并在 Today、Planner、Schedule 与 Boards 视图中安排日程。

## Nimi AI 效率教练（`coach` 槽位）

点击顶部栏的 **AI Coach** 按钮即可打开由 Nimi `coach` 文本模型驱动的三大核心工作流：

- **GTD 任务拆解**：选择任意任务（或输入复杂目标），自动拆解为可执行子任务及合理耗时估算，并一键直接写入 Super Productivity 任务库。
- **每日时间盒规划**：基于当前 Today 列表与待办积压，结合可用时段生成聚焦的 Top-3 核心优先级与时间盒日程建议，并可一键将推荐任务加入今日计划。
- **晚间效率复盘**：基于今日真实追踪工时、已完成任务与未完成项生成务实的每日复盘总结，支持一键复制保存。

AI 仅在您主动触发时调用；若未连接 Nimi 或未配置 `coach` 模型，会自动弹出 Nimi Center 引导配置。

## 数据存储与 Nimi PC 同步

- **访客模式**：任务、项目、工时记录和设置全部保存在当前设备的本地 IndexedDB 中。
- **Nimi PC 同步**：点击顶部栏的 **Nimi PC Sync** 按钮，可显式将完整的 Super Productivity 备份保存至您的 Nimi PC（存储路径 `super-productivity/v1/backup.json`，超过 200 KiB 自动转存至 Nimi 托管资产），或从 Nimi PC 恢复完整备份。
- **账号隔离**：本地 IndexedDB 数据与 Nimi PC 备份始终保持隔离，仅在您于 Nimi PC Sync 中主动选择保存或恢复时同步。临时断连只会中止进行中的 AI 流，绝不清空本地任务与项目；显式退出登录或撤销授权时会清理已缓存的远程备份元数据。
- **标准备份兼容**：完整保留上游设置中的 JSON 备份导出与导入格式。

## 使用说明与限制

- 本应用以纯前端 `managed-web` 与 Hosted Web 模式运行，不包含原生桌面系统级全局快捷键或本地文件系统自动备份路径。
- 第三方 Issue 集成与外部同步服务仍为可选项，按需自行配置。

## 帮助与源码

- 上游项目地址：https://github.com/super-productivity/super-productivity
- 问题反馈与支持：[Nimi Issues](https://github.com/nimiplatform/nimi/issues)
