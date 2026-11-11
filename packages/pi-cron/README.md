# Pi Cron

Session-scoped scheduled prompts that wake the Pi agent. The model schedules its own
reminders, polls, and deadlines with three tools; when a task fires, the prompt is
delivered back into the conversation as a new model request.

需要 Node.js 22.19+ 和 Pi 1.3.0+，使用宿主的 `turn_end`、`agent_before_settle` 续接接口。

## 加载与试用

在仓库根目录临时加载：

```bash
pi -e ./packages/pi-cron/index.ts
```

长期注册本地开发包：

```bash
pi install /absolute/path/to/pi-packages/packages/pi-cron
```

对模型说：

> 半小时后提醒我喝水，用 CronCreate 创建一个 one-shot 任务。

工具调用成功后立即返回 `task_id` 和下一次运行时间，不需要轮询。时间到了，
即使你一直在做别的事，任务提示也会作为新的模型请求送达。

## 工具

| 工具 | 说明 |
| --- | --- |
| `CronCreate` | 创建定时任务，返回 `task_id` 与下次运行时间 |
| `CronList` | 列出本会话全部任务：待运行的带下次时间，已完成/已取消/已过期进历史 |
| `CronDelete` | 按 `task_id` 取消待运行任务，同时清除它尚未交付的唤醒 |

### CronCreate 参数

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `description` | string | 是 | 每条唤醒的标签，单行非空，最多 200 字符 |
| `prompt` | string | 是 | 唤醒时交给模型的自包含指令，非空，最多 8000 字符。写全路径、命令和验收标准 |
| `run_at` | string | 四选一 | One-shot ISO 8601 时间，必须是未来 |
| `delay_ms` | number | 四选一 | One-shot 延迟毫秒，500–2592000000（30 天） |
| `interval_ms` | number | 四选一 | 重复间隔毫秒，1000–2592000000 |
| `cron` | string | 四选一 | 重复 5 字段 cron 表达式：`分 时 日 月 周`，如 `"0 9 * * MON"` |
| `timezone` | string | 否 | `run_at`/`cron` 的 IANA 时区，如 `Asia/Shanghai`，默认系统本地时间 |
| `max_runs` | number | 否 | 跑满这么多次后停止，1–1000。One-shot 恒为 1 次；重复任务默认无限 |

```javascript
// 30 分钟后提醒一次
CronCreate({ description: "喝水提醒", prompt: "提醒我起来喝水，并在日志记一笔", delay_ms: 1800000 })

// 今晚 9 点跑一次
CronCreate({ description: "晚间构建", prompt: "跑 npm test，把失败摘要发我", run_at: "2026-11-11T21:00:00+08:00" })

// 每 10 分钟巡检一次，最多 6 次
CronCreate({ description: "巡检", prompt: "检查 CI 状态，有失败就汇报", interval_ms: 600000, max_runs: 6 })

// 每个工作日早上 9 点（上海时间）站会提醒
CronCreate({ description: "站会", prompt: "提醒我开站会，并列出昨天未完成的 todos", cron: "0 9 * * MON-FRI", timezone: "Asia/Shanghai" })
```

cron 字段支持 `*`、列表（`1,15`）、范围（`9-17`）、步长（`*/15`、`2-59/3`），
月份与星期支持英文名（`JAN`–`DEC`、`MON`–`SUN`，`7` 也表示周日）。
日与星期同时受限时任一匹配即触发（标准 cron OR 语义）。

## 唤醒语义

- 空闲时唤醒立即开启一轮新的模型请求（`followUp` 投递）。
- 忙碌时唤醒不打断当前工作，在 `turn_end` 或最终 `agent_before_settle` 边界合并成
  一份摘要进入下一轮；同一任务的多次触发会合并，其他扩展的条目原样保留。
- 按 Escape 中止后，唤醒保留到下一次主动运行，不会把中止的操作复活。
- 唤醒内容是你自己的任务指令（可信），不是外部数据；与 Monitor 的外部输出
  不同，不需要做数据隔离。但如果任务让你去读外部输出，读到的仍按外部数据处理。
- 每次唤醒都是一次新的模型请求，会产生费用。排密集任务前先想清楚，
  重复任务尽量设 `max_runs`，能用一次性的就别用每分钟。

## 会话与恢复

任务是会话作用域的：定义以 session 条目持久化，随分支走。

- `--resume` / `--continue` 回到本会话时，未过期的任务自动恢复计时。
- 重复任务按新节拍恢复（`interval` 从恢复时刻起算，`cron` 取下一个未来 occurrence），
  长时间离开不会补爆一串唤醒。
- 已错过时间的 one-shot 恢复为 `expired`，不再触发；达到 `max_runs` 的恢复为
  `completed`。两者都保留在 `CronList` 历史里可查。
- 切换分支（`session_tree`）按当前分支重建计时器；`reload`、退出或切换会话静默
  清理本运行时计时器，不把旧唤醒送进新会话。

`CronDelete` 删除待运行任务并清除它尚未交付的唤醒。已完成/不存在的 ID 会报错。

## 上限

| 项目 | 上限 |
| --- | --- |
| 同时待运行的任务 | 32 个 |
| 保留的历史（含完成/取消/过期） | 100 条 |
| `description` | 单行 200 字符 |
| `prompt` | 8000 字符 |
| `delay_ms` / `interval_ms` | 见上表；超长定时（> 约 24.8 天）内部自动分段 |

## 测试

```bash
npm --prefix packages/pi-cron run check
npm --prefix packages/pi-cron test
npm pack --dry-run ./packages/pi-cron
```

常规测试用临时计时器验证触发、合并、恢复、过期与渲染；真实会话测试
（`tests/lifecycle.test.ts`）用本地脚本模型验证忙时合并只续接一次、
空闲只唤醒一次。不安装资源，不修改个人 Pi 配置，不调用付费模型。
