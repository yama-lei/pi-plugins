# Pi Cron

Claude Code 式的会话级定时任务：三个工具在当前会话里按 cron 调度重复提示词或一次性提醒，
到点把 prompt 以消息形式 append 进会话，唤醒 Agent。需要 Node.js 22.19+ 和 Pi 1.3.0+。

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

> 每 5 分钟检查一次部署状态，有失败就汇报我

## 工具

| 工具 | 说明 |
| --- | --- |
| `CronCreate` | 创建定时任务，返回 8 字符 `task_id` 与下次运行时间 |
| `CronList` | 列出本会话全部任务：待运行的带下次时间，已完成/已取消/已过期进历史 |
| `CronDelete` | 按 `task_id` 取消待运行任务，同时清除它尚未交付的唤醒 |

### CronCreate 参数

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `cron` | string | 是 | 标准 5 字段 cron 表达式（本地时间）：`分 时 日 月 周`，如 `"*/5 * * * *"`、`"0 9 * * 1-5"`。支持通配符、列表、范围、步长；不支持名字（`MON`/`JAN`）和 `L`、`W`、`?` |
| `prompt` | string | 是 | 唤醒时执行的自包含指令，非空，最多 8000 字符。写全路径、命令和验收标准 |
| `recurring` | boolean | 否 | 默认 true（重复任务）。false 为一次性提醒：用具体时间的 cron（如 `"30 14 15 4 *"`），跑完自删 |
| `description` | string | 否 | 每条唤醒的标签，单行非空，最多 200 字符。默认取 prompt 首行 |

把自然语言时间换算成 cron 表达式是模型的工作，例如：

```javascript
// 每 5 分钟巡检一次
CronCreate({ description: "巡检", prompt: "检查 CI 状态，有失败就汇报", cron: "*/5 * * * *" })

// 45 分钟后提醒一次
CronCreate({ description: "提醒", prompt: "检查集成测试是否通过", cron: "30 14 15 4 *", recurring: false })

// 每个工作日早上 9 点站会提醒
CronCreate({ description: "站会", prompt: "提醒我开站会，并列出昨天未完成的 todos", cron: "0 9 * * 1-5" })
```

日与星期同时受限时任一匹配即触发（标准 vixie-cron OR 语义）。周日用 `0` 或 `7`。

## 执行语义（对标 Claude Code）

- **只在会话运行时触发**：调度器每秒检查一次，到点的任务以低优先级入队。
  空闲时唤醒立即开新一轮模型请求；忙碌时等当前轮次结束再续一轮，不打断工作。
- **不补跑**：任务时间在忙碌中错过，只在空闲时触发一次，不按错过的次数补。
- **一次性任务跑完自删**；重复任务**创建 7 天后过期**，到期前最后跑一次然后删除。
  `--resume` / `--continue` 回到本会话时恢复未过期的任务（7 天内的重复任务、
  未到时间的一次性任务），过期的进历史不再触发。
- 任务是会话作用域的：关闭会话即停止，不跨新会话；切换分支按当前分支重建计时器。
- 最多 50 个待运行任务。每次唤醒都是一次新的模型请求，会产生费用，排密集任务前先想清楚。

与 Claude Code 的刻意差异：无触发抖动（单机本地运行不需要负载分散，精确到分钟触发）；
Escape 中止后保留已触发未交付的唤醒（与本仓库 Monitor 一致），而不是丢弃。

## 测试

```bash
npm --prefix packages/pi-cron run check
npm --prefix packages/pi-cron test
npm pack --dry-run ./packages/pi-cron
```

单元测试用假时钟零等待覆盖校验、调度、过期、恢复；
扩展与真实会话测试（本地脚本模型，零费用）等待真实分钟边界验证唤醒、
合并与续接，耗时几分钟。不安装资源，不修改个人 Pi 配置，不调用付费模型。
