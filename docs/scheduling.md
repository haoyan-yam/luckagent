# 定时任务

> 想给飞书群配**每日总结**？管理台有专门的[「群日报」页](admin-console.md#群日报)——按群名勾选即可，底层就是本文的周期任务（label `group-summary:<chatId>`）。

桥接进程内置任务调度器（TaskScheduler）：到点把一段提示词投喂给指定 bot 的指定会话，效果等同你在那个群里 @机器人说了这句话。支持一次性延迟任务与 cron 周期任务。

## 三种入口

同一套调度器，三个入口任选：

### 1. CLI

```bash
luckagent schedule list                                      # 列出全部任务
luckagent schedule add  <bot> <chatId> <延迟秒数> <提示词>     # 一次性任务
luckagent schedule cron <bot> <chatId> '<cron表达式>' <提示词> # 周期任务
luckagent schedule pause  <id>                               # 暂停周期任务
luckagent schedule resume <id>                               # 恢复周期任务
luckagent schedule cancel <id>                               # 取消任务（两种类型都可）
```

### 2. 管理台

「定时任务」页（`http://localhost:9100/admin`）：新建（周期 cron / 一次性延迟二选一）、暂停、恢复、取消，表格里直接看 cron 表达式、下次触发时间与状态。见[管理台使用手册](admin-console.md#定时任务)。

### 3. HTTP API

`:9100`，Bearer 鉴权（`API_SECRET`）：

```bash
# 创建周期任务
curl -s -X POST http://localhost:9100/api/schedule \
  -H "Authorization: Bearer $API_SECRET" -H "Content-Type: application/json" \
  -d '{"botName":"mybot","chatId":"oc_xxx","cronExpr":"0 9 * * 1-5","prompt":"汇总收件箱","label":"晨报","timezone":"Asia/Shanghai"}'

# 创建一次性任务（delaySeconds 二选一，与 cronExpr 互斥）
curl -s -X POST http://localhost:9100/api/schedule \
  -H "Authorization: Bearer $API_SECRET" -H "Content-Type: application/json" \
  -d '{"botName":"mybot","chatId":"oc_xxx","delaySeconds":3600,"prompt":"检查部署状态"}'

GET    /api/schedule              # 列表（tasks + recurringTasks）
PATCH  /api/schedule/:id          # 改 prompt / cronExpr / timezone / label / sendCards / delaySeconds
POST   /api/schedule/:id/pause    # 暂停（仅周期任务）
POST   /api/schedule/:id/resume   # 恢复（仅周期任务）
DELETE /api/schedule/:id          # 取消
```

可选字段：`label`（人类可读名字，列表里好认）、`sendCards`（是否把执行过程以卡片发到群里，默认发）。

## cron 表达式与时区

标准五段 cron：`分 时 日 月 周`。

| 表达式 | 含义 |
| --- | --- |
| `0 9 * * 1-5` | 每个工作日 9:00 |
| `*/30 * * * *` | 每 30 分钟 |
| `0 18 * * 5` | 每周五 18:00 |
| `0 0 1 * *` | 每月 1 号 0:00 |

时区解析顺序：任务自带的 `timezone` 字段 → 全局时区 `LUCKAGENT_TIMEZONE`（`.env` 里配，IANA 格式；旧变量 `SCHEDULE_TIMEZONE` 仍兼容）→ 默认 `Asia/Shanghai`。

全局时区与本机系统时区无关（v0.7.34 起）：服务器放在美国等其他时区时，定时任务、按天统计、bot 子进程里的「今天」、日志和管理台显示都按它计算，不需要改系统时区。写 IANA 名称（如 `Asia/Shanghai`），不要写 `GMT+8`。改完执行 `luckagent restart --all`，`luckagent doctor` 的 `app_timezone` 一项会显示当前生效的时区和本机时区。设计取舍见[设计笔记 V](design-notes.md#v-为什么进程级钉-tz)。

## 一次性 vs 周期

| | 一次性 | 周期 |
| --- | --- | --- |
| 创建方式 | `delaySeconds`（正整数秒；超过 24.8 天也能按时触发，内部分段计时） | `cronExpr` |
| 触发后 | 执行一次即完成 | 按 cron 计算下次触发，无限循环 |
| 可暂停/恢复 | 否（只能取消） | 是 |
| 典型用途 | 「一小时后提醒我」「明早跑一次」 | 晨报、巡检、周报 |

## 到点时 bot 正忙：排队等空闲

到点时如果这个群里 bot 正在跑别的任务（群消息、另一个定时任务），定时任务**进入这个群的排队队列**，状态显示为「排队中」（`waiting`），等前一个任务一结束就立即接着执行，不再轮询。

- **先到先跑**：定时任务和排队的群消息共用一条队列，按到达先后执行，谁都不会被插队饿死
- **等待上限**：默认 30 分钟，`.env` 里 `LUCKAGENT_SCHEDULE_MAX_WAIT_MS`（毫秒）可调。超时才判失败，群里收到一条中文通知「⏰ 定时任务没能执行」，写明任务名、原定时间、等了多久、前面还有几个任务；通知里不含 open_id
- **`/stop`、`/reset` 不清定时任务**：只丢掉排队的群消息，排队中的定时任务保留，当前任务停下后接着执行（提示里会注明保留了几个）
- **周期任务不堆积**：上一次还在排队、下一次又到点了，旧的作废，只跑最新一次；上一次已经在执行的不受影响，新的排在它后面。下一次的触发时间在入队时就排好，长时间排队不会把周期往后推
- **取消**：排队中的任务可以取消（CLI `schedule cancel`、管理台删除），会从队列里撤下；已经开始执行的不能取消
- **其他入口不排队**：`luckagent talk`、HTTP API 投的任务遇忙仍然直接返回「忙」，由调用方决定怎么处理

副作用：撞车时定时任务会晚几分钟发出。对时间极敏感的任务，建议排期时避开同群已有任务的整点。

## 持久化与恢复

任务持久化在 `~/.luckagent/scheduled-tasks.json`（`SESSION_STORE_DIR` 可改路径）。桥接重启后自动恢复：周期任务重新按 cron 排期（不补跑错过的时间点）；一次性任务若错过了触发时间（24 小时内），重启后补跑。`luckagent restart` / 管理台重启不会丢任务。

- **排队中的任务**重启后按原先后顺序重新入队，等待时间从第一次入队算起、跨重启连续计算；重启期间已经超过上限的判失败并通知
- **周期任务已经到点、还在排队没开始的那一次**（比如撞车排队中的日报），重启后同样续上，不会丢到下个周期；每个周期任务只续最新一次，已暂停的周期任务不续
- **执行到一半被重启打断的任务不自动重跑**（可能已经发过消息，重跑会重复），群里收到一条「任务被中断」的通知，需要的话手动补跑
- 管理台重启时的「有任务在跑」保护只看正在执行的任务和排队的群消息，排队中的定时任务不挡重启（重启后会续上）

## 示例：每个工作日 9 点让 bot 汇总收件箱

```bash
# 1. 拿到目标群的 chatId（群里发条消息看卡片、或从飞书开放平台/日志里取，形如 oc_xxx）
# 2. 建任务
luckagent schedule cron mybot oc_xxx '0 9 * * 1-5' \
  '汇总我收件箱里昨天以来的未读邮件，按重要性排序，给出需要今天回复的清单'

# 3. 确认
luckagent schedule list
# → 能看到 nextExecuteAt 是下一个工作日的 09:00（按配置的时区）
```

到点后，bot 会在 `oc_xxx` 这个群里像收到用户消息一样开始干活并回贴卡片。

> 想让 bot 在**执行任务的过程中**自己给自己排任务（例如「跑完这批后 2 小时再检查一次」），agent 可以直接调 `luckagent schedule add ...`——CLI 在每个工作区都可用。

## 相关文档

- [CLI 参考](cli-reference.md) —— schedule 子命令完整参数
- [管理台使用手册](admin-console.md#定时任务) —— 页面操作
