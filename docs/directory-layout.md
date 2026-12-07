# 目录结构

Luckagent 涉及四类目录：安装目录、每个 bot 的工作目录、两个隐藏状态目录（`~/.luckagent`、`~/.luckagent-core`），外加一个容易被搞混的**发送暂存目录**。本文把它们一次说清——尤其是 ⚠️ 一节，历史上真实出过事故。

## 安装目录（`~/luckagent`）

默认装在 `~/luckagent`，可用 `LUCKAGENT_HOME` 环境变量或 `install.sh --dir` 改。

```
~/luckagent/
├── .env                  # 环境配置（密钥所在，权限 600，不入库）
├── bots.json             # 机器人列表（密钥所在，权限 600，不入库）
├── ecosystem.config.cjs  # PM2 双进程定义（luckagent-bridge / luckagent-core）
├── install.sh            # 安装脚本
├── bin/luckagent         # CLI（安装时复制到 ~/.local/bin/luckagent）
├── src/                  # bridge 源码（含 src/workspace/ 两个工作区模板）
├── packages/             # core 服务、CLI、管理台前端、内置技能源
├── dist/                 # 构建产物
└── logs/                 # 双进程日志（见下）
```

### 日志位置

| 文件 | 内容 |
| --- | --- |
| `<安装目录>/logs/out.log` | luckagent-bridge 标准输出 |
| `<安装目录>/logs/error.log` | luckagent-bridge 错误输出 |
| `<安装目录>/logs/core-out.log` | luckagent-core 标准输出 |
| `<安装目录>/logs/core-error.log` | luckagent-core 错误输出 |

看实时日志用 `luckagent logs`（core 加 `--core`）；管理台「运行日志」页可在浏览器里 tail bridge 的 out/error。

## 每个 bot 的工作目录

每个 bot 在 `bots.json` 里配 `defaultWorkingDirectory`（如 `~/projects/<bot名>`），agent 的所有文件操作都发生在这里。管理台新建 bot 时默认建在 **bot 工作区根目录**下：`.env` 的 `LUCKAGENT_PROJECTS_DIR`（安装时询问，默认 `~/projects`）。改这个值只影响之后新建的 bot——已有 bot 的工作目录记在 `bots.json` 里，不会移动。约定的子目录：

```
~/projects/<bot名>/
├── inputs/           # 聊天里收到的文件落地处（任务结束不清理；开启「清理归档」后，旧大文件会归档到 NAS）
├── work/             # 过程文件、草稿、中间产物
├── outputs/          # 归档目录：定稿产物的留存副本（⚠️ 放这里不会自动发群；旧大文件同样会被「清理归档」移到 NAS）
├── CLAUDE.md         # 本 bot 专属指令（模板 src/workspace/CLAUDE.md，已存在则不覆盖）
├── AGENTS.md         # CLAUDE.md 的符号链接（兼容读 AGENTS.md 的工具）
└── .claude/skills/   # 引擎发现的技能
```

另外，工作目录的**父目录**（即工作区根目录，如 `~/projects/`）会部署一份共用规范 `CLAUDE.md`（模板 `src/workspace/PROJECTS-CLAUDE.md`），对该目录下所有 bot 工作区生效。两级模板的分工见[技能体系](claude-code-skills.md#工作区指令文件两级模板)。

> 聊天附件的实际下载位置由 bot 的 `downloadsDir` 决定，**默认就是 `<工作目录>/inputs`**（管理台创建 bot 时会显式写入 bots.json；手写配置省略该字段时也回退到同一位置），文件持久保留、任务结束不清理。设置 `DOWNLOADS_DIR` 环境变量或该 bot 的 `downloadsDir` 可整体/单独改位置。

## ⚠️ outputs 归档目录 ≠ 发送暂存目录

这是整个目录体系里**最重要的一条区分**，两个目录名字相近、语义相反：

| | 归档目录 | 发送暂存目录 |
| --- | --- | --- |
| 路径 | `<工作目录>/outputs/` | `<系统tmp>/luckagent-outputs-<用户名>/<chatId>/` |
| 放进去会发到聊天吗 | **不会** | **会**——桥接自动扫描并发送 |
| 发送后文件还在吗 | 一直在（留档；开启「清理归档」后，超过 30 天的大文件会移到 NAS） | **发过即删** |
| 路径怎么改 | 工作区约定，自便 | 环境变量 `OUTPUTS_BASE_DIR`（或 bot 级 `outputsBaseDir`） |

**要把文件发到聊天**：复制到发送暂存目录对应 chatId 的子目录（桥接会在系统提示里把确切路径告诉 agent）。**要留档**：放 `outputs/`。正确顺序是**先在 `outputs/` 留档，再复制一份过去发送**——因为发送暂存目录里的文件发出后就没了。

### 「发过即删 + 漏发补扫」语义

发送暂存目录的生命周期（[设计笔记 E/Q](design-notes.md)）：

1. **发过即删**：每个文件发送成功后立即删除。于是「目录里还有文件 = 一定没发过」，任何入口都天然不会重复发送。
2. **开轮清空**：每回合开始时清空该 chat 的发送目录——里面若还有文件，只可能是上一轮已投递的残留。
3. **漏发补扫**：清空前、延迟清理（5 分钟保留期）前、以及自发卡片发出后，都会先补扫一遍目录把残留**发出去再删**。这样跨回合的后台任务（比如慢速生图在回合结束后才落盘）的迟到产物不会被静默销毁，而是落盘即发。
4. **per-chat 发送互斥**：同一 chat 的发送串行化，防并发双发。

一句话记忆：**`outputs/` 是仓库，发送暂存目录是传送带**。别把仓库当传送带（文件永远发不出去），更别把传送带当仓库（文件发完就没了）。

## `~/.luckagent`（bridge 状态目录）

路径可用 `SESSION_STORE_DIR` 覆盖。内容物：

| 文件 | 内容 |
| --- | --- |
| `scheduled-tasks.json` | 定时任务持久化（一次性 + 周期），重启自动恢复 |
| `sessions-<bot名>.json` | 每 bot 的会话映射（chatId → agent 会话），供连续对话续接 |
| `activity.db` | 活动事件库（任务开始/完成/失败、发起人、摘要、耗时、API 等价费用），保留 7 天；管理台总览的今日任务、实时动态、今日失败都读它 |
| `outbound-ledger.db` | 出站台账：bot 发出的卡片终版文本与媒资 key，供「引用回复」上下文回捞 |
| `agent-teams.db` | Agent Teams（团队/任务/消息/运行）状态 |
| `budgets.json` | 每 bot 当天用量（`day` 字段标明是哪个本地日期，过了零点滚进 `history`，保留 90 天）与每日上限 `dailyLimitUsd`；每个完成或失败的任务都记一笔。兼容旧格式：缺 `day` 的条目按文件修改日期归档 |
| `skill-usage-cache.json` | 管理台技能使用统计的缓存：扫描 `~/.claude/projects/**/*.jsonl` 的增量位置与每轮对话的技能使用记录。Claude Code 定期清理旧会话记录后，已统计的历史仍保留；删掉它只会触发一次重新全量扫描 |
| `group-summary.json` | 群日报页的「已忽略」群列表（明确不总结的群，不再被「未配置」提示打扰） |
| `last-restart.json` | 重启面包屑：重启后注入一次性提醒，防 agent 从历史会话里看到「请重启」又循环重启 |
| `default.env` | 可选的内部默认环境变量（优先级低于真实环境变量与项目 `.env`） |
| `venv/` | install.sh 用 brew python@3.13 建的 Python 虚拟环境，装有 `requirements.txt` 的基础包（python-pptx / openpyxl / Pillow / pandas / PyMuPDF …）。`ecosystem.config.cjs` 与 `~/.zprofile` 都把 `venv/bin` 前置到 PATH，bot 会话与终端里的 `python3` 均指向它；bot 临时 `pip install` 的包也落在这里，不污染系统 Python |

## `~/.luckagent-core`（core 状态目录）

| 文件 | 内容 |
| --- | --- |
| `token` | 本机 CLI 使用的 Bearer token（首行），`luckagent memory/skills/agents/inbox` 自动读取 |
| `data/central.db` | 中央 SQLite：共享记忆、技能、agent 注册表、收件箱全在这一个库里 |
| `data/admin-bootstrap-token.txt` | 首次启动自动签发的 admin token（**只显示这一次**，权限 600，妥善保存；后续用 `bin/central-admin` 签发/吊销成员 token） |
| `data/audit/` | core 的审计日志（按天分文件） |

## 相关文档

- [设计笔记](design-notes.md) —— 发送目录生命周期等行为的来龙去脉
- [技能体系](claude-code-skills.md) —— 技能目录与两级指令模板
- [常见问题排查](troubleshooting.md) —— 目录相关的常见坑

## 清理归档（磁盘维护）

管理台「清理归档」按规则把长期没动的大文件移出本机（归档规则默认磁盘用量超过 70% 才执行，从最旧的开始，降到 60% 停，可在管理台调整）：归档类规则先复制到 NAS 硬盘、校验 SHA-1 一致后才删本机副本；「已解压的 zip」移到回收站，7 天后彻底删除。默认规则、保护范围（记忆 / CLAUDE.md / 项目技能 / 活跃脚本引用的文件、系列最新一版）和找回方式见 bot 共用规范 `src/workspace/PROJECTS-CLAUDE.md` 的「旧文件会被自动归档」一节。相关文件：

| 文件 | 内容 |
| --- | --- |
| `~/.luckagent/housekeeping/config.json` | 规则、定时、归档目录、异常提醒（管理台保存） |
| `~/.luckagent/housekeeping/runs/` | 执行记录（正式执行留最近 200 次，预览留 30 次） |
| `~/.luckagent/housekeeping/归档总清单.tsv` | 本机累计归档清单：原路径 → 硬盘位置 + SHA-1 |
| `~/.luckagent/housekeeping/回收站/` | 「移到回收站」的文件，每次运行一个 `<日期>-<时间>` 文件夹，文件名是原路径（`/` 换成 `__`）；保留期满（默认 7 天）自动彻底删除 |
| `~/.luckagent/housekeeping/first-seen.json` | 每个文件第一次出现在本机的时间（算「多久没动」用；迁移时随 `~/.luckagent` 一起带走） |
| `<归档目录>/归档清单.tsv` | 硬盘上的同一份清单（不开本机也能查） |
| `<工作目录>/inputs/.feishu-index.tsv` | 下载附件时记录的 message_id / file_key，可直接从飞书重新下载 |
| `<工作目录>/outputs/.feishu-index.tsv` | 发群时记录、且 outputs 里有同名同大小留档的文件 |
