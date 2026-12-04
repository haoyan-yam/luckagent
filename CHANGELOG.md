# 更新日志

版本号 = 根 `package.json`（管理台总览页显示的就是它）。升级：`luckagent update`（git 安装）或重跑一行安装命令（tarball 安装）。git tag 与本文件同步打点。

## v0.7.39 — 2026-12-04

指挥模式在 LuckBot 上实际试跑后的一轮改进：管理台可以直接开关，等待时能看到成员进度，同时修掉了 pty 后端回复为空的问题。

- **管理台开关指挥模式**：机器人新建 / 编辑表单新增「指挥模式（可选）」区块，可以设置开关、团队和换会话阈值。团队名留空时按约定取 `<bot名小写>-team`；团队不存在时，保存即自动创建，并带上 worker、checker 两个 DeepSeek 成员。关闭开关只删除 `leadTeam`，团队保留。模型连接选的是 DeepSeek 时会提醒：指挥模式的设计是 Claude 指挥。保存后重启生效
- **等待期间能看到进度**：指挥等成员时，卡片每 8 秒用团队状态刷新一次，显示成员是否在工作、未完成的任务，以及每个成员的最近一步（「第 N 步 · 工具 摘要」）。指挥 bot 的群不需要 `teams bind --display`，有活在跑时自动显示自己的团队。成员活动卡片改由指挥 bot 发出，不再由执行宿主发出
- **成员会话按大小换新**：成员会话（`team:*`）的上一轮上下文达到 60k 后开新会话，不带交接摘要（派单本身是自包含的）。试点里 worker 连做 4 单，上下文就涨到了 54k
- **指挥规则调整**：`teams wait` 必须在前台执行，不得放到后台或先回一句「正在等」（后台补出的结论不会发到群里）；派给 checker 的单要写明背靠背，不看 worker 的结果；用 bot 身份开文档权限时不带 `--need-notification`
- **修复 pty 后端回复为空**：pm2 如果是在某个 Claude Code 会话里启动的，bridge 环境会一直带着那个会话的 `CLAUDE_CODE_SESSION_ID`、`CLAUDE_CODE_CHILD_*` 等变量，pty 起的 claude 会变成那个已结束会话的子会话，不写 transcript，每轮都发空卡片。现在起 claude 前会清掉这些变量。走 sdk 后端的 bot（DeepSeek）不受影响
- **管理台保存**：`leadTeam` 改为整块替换，把阈值清空回到默认值时，旧值不会残留
- **实测**（LuckBot 用本机 Claude 订阅当指挥，DeepSeek 当成员）：行数统计加对账，指挥只调用 1 次工具，用时 29 秒，worker 和 checker 的结果一致；流程图文档类任务，修改后指挥调用从 5 次降到 3 次，读取的上下文从 308k 降到 195k，用时从 92 秒降到 56 秒，worker 调用从 18 次降到 9 次
- **验证**：根目录全部 1247 项测试和 workspace 包 285 项测试通过。新增和改写的测试覆盖：卡片在阻塞期间刷新、成员最近一步、活动卡片由指挥 bot 发出、成员换会话、管理台 PUT/POST 全流程、pty 子进程环境变量；其中三处做了反向验证。设计笔记 X 同步更新
- **升级注意**：执行 `luckagent update` 后生效（同时会更新本机的 `luckagent` CLI，指挥模式依赖 v0.7.38 起才有的 `teams wait`）。新增可选环境变量：`LUCKAGENT_LEAD_PROGRESS_REFRESH_MS`（卡片刷新间隔，默认 8000）、`LUCKAGENT_TEAM_MEMBER_ROLLOVER_TOKENS`（成员换会话阈值，默认 60000，设为 0 关闭）。成员换会话对所有团队生效

## v0.7.38 — 2026-12-03

新增「指挥模式」：Claude 当团队指挥，具体工作派给 DeepSeek 成员，指挥方的消耗大幅下降。

- **配置**：在 `bots.json` 里给 bot 加 `"leadTeam": "<团队名>"`，或者写成 `{"team": "<团队名>", "rolloverAtTokens": 80000}`。不配置的 bot 行为不变
- **指挥规则**：系统提示自动带上成员名单和派单写法。派单、等待、取报告合成一条命令，每个任务的工具调用预算是 5 次。检索、盘点类任务必须派 checker 独立对账。不再需要加载 skill 或先查团队状态
- **按上下文大小换会话**：指挥 bot 在用户群里的上下文达到阈值（默认 80k token，设为 0 可关闭）后，自动带交接摘要切到新会话。原来「闲置且已压缩」的换会话规则保留
- **成员证据规则（对所有团队生效）**：成员回报时要附上命令和退出码、`git diff --stat`、每条验收标准的 ✅/❌；写测试的任务还要附反向验证的输出
- **CLI**：新增 `luckagent teams wait <team> <id...>`（退出码 0 表示完成，1 表示阻塞，2 表示超时）。`dispatch` 新增 `--id`（只输出任务号）。`--description -` 从标准输入读取。bash 版和 TS 版 CLI 都已支持
- **实测**：三个任务（机械修改、写测试、盘点）放在同一个会话里跑，和基线对比：指挥方工具调用从 31 次降到 11 次，读取的上下文从 2.62M 降到 0.59M，输出从 24.6k 降到 8.1k，按价格加权约少 68%，三项任务的质量都和基线一致。另外把阈值调到 60k 实跑，确认换会话和交接摘要都正确
- **验证**：全部 1230 项根目录测试和 workspace 包 285 项测试通过，设计笔记新增 X
- **升级注意**：执行 `luckagent update` 后生效。成员的提示变长了一段（证据规则），已有团队的成员回报格式会随之变化

## v0.7.37 — 2026-12-03

定时任务到点时如果 bot 正忙，改为排队、等空闲立即执行，不再「重试 5 次就放弃」。

- **起因**：11/25 11:00 山姆群的报价提醒撞上同一分钟的舆情日报（跑了 334 秒）。旧逻辑每 30 秒问一次、最多等 2.5 分钟，提醒在 bot 空闲前 3 分钟被放弃，群里只收到一条英文的「Scheduled Task Failed」
- **排队**：定时任务和群消息共用一条队列，按到达先后执行，前一个任务一结束立刻接上，谁都不会被插队饿死。到点时群里正忙，任务显示「排队中」，管理台的定时任务页可以看到
- **等待上限**：默认 30 分钟，超时才判失败；可用 `.env` 的 `LUCKAGENT_SCHEDULE_MAX_WAIT_MS`（毫秒）调整。失败通知改成中文，写明任务名、原定时间、等了多久、前面还有几个任务，并去掉 open_id
- **`/stop`、`/reset` 保留定时任务**：只丢掉排队的群消息，排队中的定时任务保留，当前任务停下后接着执行，提示里注明保留了几个
- **周期任务**：上一次还在排队、下一次又到点时，只跑最新一次；下一次的触发时间在入队时就排好，长时间排队不会把周期往后推
- **重启**：排队中的任务重启后按原顺序续上，等待时间跨重启连续计算；执行到一半被打断的任务不自动重跑（避免重复发消息），改为在群里通知
- **顺带修复**：`/stop` 之后进来的消息会卡在队列里，要等下一条消息进来才执行，而且会被插队；不发卡片的定时任务执行失败时群里没有任何提示；周期任务的子任务在重启时被处理两次；被跳过的周期子任务原本会一直堆在任务文件里，现在保留 7 天后清理；周期任务测试原本会读写线上的任务文件，改为使用临时目录
- **验证**：新增 57 项测试（bridge 队列 23 项、调度器 31 项、真实 bridge 加调度器重放这次事故的端到端测试 3 项），另对 14 处关键逻辑做反向验证，每处改坏都会被测试抓到；全部 1119 项测试与 workspace 包 208 项测试通过。设计笔记新增 W，定时任务和管理台文档同步更新
- **升级注意**：执行 `luckagent update` 后生效，旧的任务文件不需要迁移。行为变化：`/stop`、`/reset` 不再清掉排队中的定时任务；定时任务撞车时会晚几分钟发出，不再失败。`luckagent talk` 和 HTTP API 投的任务遇忙仍然直接返回「忙」，没有改。管理台重启的任务保护不统计排队中的定时任务（它们重启后会续上）

## v0.7.36 — 2026-12-02

全局时区补漏：堵住两种会让时间与「今天」算错、或回落到本机时区的情况。

- **偏移写法被拒绝**：`LUCKAGENT_TIMEZONE=+08:00` 原先能通过校验，定时任务按 UTC+8 准时触发，但进程本地时间、「今天」的边界和 bot 子进程里的 `date` 都按 UTC-8 走（POSIX 规则反号），而且没有任何告警。现在只接受 IANA 名称（如 `Asia/Shanghai`），`+08:00`、`GMT+8`、`UTC+8` 等写法一律告警并回退到 `Asia/Shanghai`；大小写会自动规范（`asia/shanghai` → `Asia/Shanghai`）
- **各入口同一规则**：bridge、core、`ecosystem.config.cjs`（pm2）、`luckagent` CLI 在导出 `TZ` 前都做同样校验，不再把错误的值传给子进程
- **定时任务时区校验**：通过 API 新建或修改周期任务时，时区不合法会返回 400（修改接口以前会返回 500），并给出改写提示；传空字符串表示不修改。已有任务不受影响
- **pm2 日志时间戳**：日志行开头的时间由 pm2 守护进程生成，开机自启或在终端里直接敲 `pm2 ls` 拉起的守护进程会落在本机时区。现在 `luckagent start` / `restart --all` / `update` 会检测，不一致时自动重启守护进程（先 `save` 再 `resurrect`，其他 pm2 应用一并恢复），并把 `TZ` 写进 pm2 的 launchd 开机配置；单独 `restart` 只提示。安装脚本改为通过 `luckagent start` 启动
- **诊断**：`luckagent doctor` 新增 `pm2_daemon_timezone` 检查
- **验证与文档**：新增时区规范化、子进程端到端（本地时间与子进程 `date` 均为 +0800）、pm2 配置与 CLI 实跑、调度器校验、pm2 守护进程检测与重启共 64 项测试，并在独立 PM2_HOME 下用真实 pm2 验证日志时间戳由本机时间切回北京时间；全部 1115 项根目录测试与各子包测试通过。排障文档、设计笔记 V 同步更新
- **升级注意**：执行 `luckagent update` 后生效。如果 pm2 守护进程当前不在应用时区，这次 update 会顺带重启一次守护进程，正在运行的 bot 会话会中断，请择机升级。`.env` 里时区写成偏移格式的，升级后会回退到 `Asia/Shanghai`，请改成 IANA 名称

## v0.7.35 — 2026-11-25

记忆库出站闸门（工具层）改为按数据流向判定，消除大量误拦；真正的外发照拦，还补上了两个旧规则的漏洞。

- **误拦清零**：旧规则只要同一条命令里出现记忆路径加 `>`、lark-cli、cp/mv 就整条拒绝，11/13–11/25 全机 293 次拦截无一是真实外发。现在往自己的记忆里写（`cat >> <记忆>/x.md`、`cd <记忆> && echo … >> MEMORY.md`、cp 新索引进记忆）、同一条命令另一段读记忆再调飞书或往发送目录交付文件、heredoc / awk 正文里的 `>=`、`>/dev/null`、unzip 解开用户发来的 xlsx/docx 都放行
- **照拦**：记忆或会话记录作为源被拷贝 / 移动到记忆目录外、打包压缩、重定向或 tee 到别处、出现在 lark-cli / curl 的参数、命令替换或管道上游、写进共享记忆库；`bash -c`、`eval`、`find -exec`、`xargs`、变量展开（`M=<记忆>; cp $M/a.md …`）、`cd` 进记忆后用相对路径等绕行写法也拦；命令看不懂时回退旧规则
- **补漏**：旧规则没识别 `r=$(lark-cli … --file x.zip)` 和 `--file "./$Z"` 这类 lark-cli 直传压缩包，现在能拦
- **可观测性**：每次拦截带命中规则名；完整命令（不再截断到 300 字）写进 `logs/memory-guard-denials.jsonl`，含 bot、chatId、工作目录；拒绝原因按规则区分，模糊情况会提示「写回记忆目录或改用 Write / Edit、把读写拆成两条命令」
- **验证**：重放 11/13 以来全部 20161 条 Bash 历史调用，拦截从 335 降到 9，且这 9 条都应拦截；闸门测试从 60 项扩充到 118 项，全部 1064 项测试通过。工作区共用规范里维护记忆的说明同步放宽；排障文档新增「bot 说记忆库不可外发」一节，说明拦截明细日志与各规则含义
- **升级注意**：执行 `luckagent update` 后生效；桥接层的出站文件检查没有改动

## v0.7.34 — 2026-11-22

新增全局时区：所有时间统一按 `LUCKAGENT_TIMEZONE`（默认 `Asia/Shanghai`）计算和显示，与本机系统时区无关，服务器放在美国等其他时区也不会算错「今天」。

- **后端统一**：bridge 和 core 启动时把时区设为配置值，bot 子进程（`date`、Python、Claude 判断的当天日期）随之继承；预算按天统计、仪表盘 7 天图表、「今天失败任务」、清理记录和备份文件名都按北京时间 0 点切换日期，也不再受本机夏令时影响
- **配置**：`.env` 新增 `LUCKAGENT_TIMEZONE`（IANA 名称，不要写 `GMT+8`），没配置时沿用旧的 `SCHEDULE_TIMEZONE`，再回退到 `Asia/Shanghai`；写错时报警并回退默认值。定时任务的默认时区读同一个配置，已有任务自带的时区不变
- **管理台**：所有时间按服务器时区显示，不再跟随浏览器所在时区，页头注明「时间均按 … 显示」；系统配置页显示系统时区和本机时区
- **诊断**：`luckagent doctor` 新增 `app_timezone` 检查，显示生效的时区、来源和本机时区
- **验证与文档**：新增时区测试（配置优先级、夏令时偏移、北京时间 0 点日期切换、前端统一格式化的守卫），全部 1006 项测试与三端类型检查通过；更新定时任务、管理台、排障文档，设计笔记新增 V
- **升级注意**：执行 `luckagent update` 后生效。日志行开头的时间由 pm2 守护进程生成，需要空闲时执行一次 `pm2 kill && luckagent start` 才会切换（会中断正在运行的 bot 会话）。升级当天预算「今天」的边界会移动一次，当天计数可能拆分或合并。已打开的管理台页面需刷新

## v0.7.33 — 2026-11-16

统一管理模型接入，整理系统配置页面，并为顶部重启入口增加任务保护。

- **模型连接**：灵眸、DeepSeek、MiniMax、Anthropic API 与自定义兼容接口统一维护地址、Key、默认模型和「禁用非必要流量」开关；每个 bot 可独立选择或继承全局默认。默认连接需明确保存并确认影响范围
- **旧配置兼容**：保留原有引擎、环境凭证与 bot 配置；旧 DeepSeek / MiniMax 配置可复制为独立连接，复制不更改全局默认或 bot 绑定
- **认证与使用情况**：本机 Claude 登录以 CLI 查询结果为准，显示订阅类型及实际使用的 bot；连接表分别展示已保存绑定、当前运行使用和本次调用测试结果
- **系统配置**：按模型接入、生图与视频、其他服务凭证和折叠的高级信息分区；旧模型默认值仅供排查，Codex 认证改用 CLI 查询，凭证已配置与调用已验证分别说明
- **统一重启**：所有页面仅保留顶部入口，显示持久的待生效提示；重启前及退出前检查运行、准备中和排队任务，普通重启遇到新任务会取消，恢复以新进程实例标识确认
- **验证与文档**：82 项相关回归测试、前后端构建和类型检查通过；更新模型接入指南、管理台手册与 README。升级不会自动迁移现有 bot 配置；已打开的管理台标签页需刷新以加载新界面

## v0.7.32 — 2026-11-13

DeepSeek 默认模型改为官方新 ID `deepseek-flash`（当前即 DeepSeek-V4.1-Flash-1017，原生看图）。

- **新默认**：管理台机器人表单、系统配置「默认设置」下拉、`/model list`、`bots.example.json`、`.env.example` 统一换成 `deepseek-flash` / `deepseek-v4-pro`，与官方 `/models` 返回一致
- **兼容旧配置**：旧 ID `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp` 官方已下线但仍被接受（自动转到当前 Flash、按 Flash 计价），全局默认校验继续放行，已有 bots.json / `.env` 无需改动
- 已实测：Anthropic 兼容端点下 `deepseek-flash` 与旧名 `deepseek-v4-flash` 均正常回复，工具调用（thinking + tool_use）正常

## v0.7.31 — 2026-11-12

管理台新增「清理归档」板块：按规则把长期没动的大文件归档到 NAS 硬盘或移到废纸篓，防止本机磁盘被写满；bot 记忆、技能、在用脚本引用的文件不会被动。

- **规则与执行**：预置 inputs/outputs 30 天、work 图片 / 文档 / 音视频 60 天（≥1MB）、work 里 pkl/npy 7 天归档到 NAS；已解压的 zip、Codex 生图会话移到废纸篓。规则可在后台增删改；定时执行默认关闭，可「预览」只扫描不动文件
- **归档安全**：先复制到 NAS 并重读核对 SHA-1，确认源文件扫描后没被改过才删本机副本；硬盘没接上时归档规则整条跳过。本机 `~/.luckagent/housekeeping/归档总清单.tsv` 和硬盘上的 `归档清单.tsv` 都记原路径 → 硬盘位置
- **不会误伤**：文件「天数」按最后修改和到本机时间中较晚的算（刚解压 / 拷来的素材不算旧）；各 bot 记忆、`CLAUDE.md`、项目技能引用的文件（spec / ref / sop / deliverable 类连目录）、近 60 天改过的脚本按路径用到的文件都受保护；pkl 每个版本序列保留最新一版，给每周接着跑的任务当底稿；读不到 bots.json 时不处理任何文件
- **执行记录**：每个文件的去向、受保护原因可查，可按规则 / 状态筛选；归档或移到废纸篓的文件可单个或整批「恢复」（从硬盘恢复会校验 SHA-1，不覆盖已有文件）。正式执行留 200 次、预览另留 30 次
- **异常提醒**（默认关）：执行失败、归档因硬盘没接上被跳过、出错较多、没有废纸篓权限、本机可用空间低于提醒线（默认 15G）或 NAS 剩余不到 50G 时，由指定机器人私聊个人或发到群（可多选）
- **飞书索引**：bridge 下载附件时在 `inputs/.feishu-index.tsv`、发文件到群时在 `outputs/.feishu-index.tsv` 记 message_id 与 file_key，文件被归档后也能直接从飞书重新下载
- 共用规范模板 `PROJECTS-CLAUDE.md` 新增「旧文件会被自动归档」一节（找不到文件时先查总清单、再按飞书索引下载）；已部署的 `~/projects/CLAUDE.md` 不会被覆盖，需要的话手动合并
- 上线后到管理台「清理归档」：填归档目录 → 设置异常提醒并「发送测试」→「预览全部」→ 再打开定时执行

## v0.7.30 — 2026-11-04

image-gen 走 Codex 生图时不再写会话记录，修复 `~/.codex` 越用越大、最终把磁盘写满的问题。

- **原因**：`codex exec` 默认把每次会话落盘到 `~/.codex/sessions`，并同步进 `~/.codex/thread_history_1.sqlite`；生图会话里带着 base64 编码的参考图和成图，单次约 8MB。脚本出图后从 `generated_images` 拷走，从不 resume，这些记录毫无用处，实测一个月累积 30G 以上
- **修复**：`codex_image.py` 调用 `codex exec` 时加 `--ephemeral`，出图、拷图、透明校验、额度 / 登录兜底都不受影响（已实测）
- **清理旧记录**：升级不会删除已有记录。`originator` 为 `codex_exec` 的会话都是生图留下的，可以删；`codex-tui` 是手动开的 Codex 会话，按需保留。删 `thread_history_1.sqlite` 前先 `codex app-server daemon stop`，删完再 `start`

## v0.7.29 — 2026-10-21

`luckagent update` 升级 opencli 后自动收尾，不用再手动重启 daemon、自己查扩展版本。

- **自动重启 daemon**：opencli 版本有变化时执行 `opencli daemon restart`，避免新 CLI 连着旧版 daemon；版本没变不重启，不打断 bot 正在跑的浏览器任务。重启失败给 warn 和手动命令
- **检查 Chrome 扩展**：升级后跑 `opencli doctor`，扩展过旧时 warn 并给出下载地址（jackwener/OpenCLI releases，ZIP 在 `chrome://extensions` 里加载）；Chrome 未打开、扩展未连接时只提示稍后自行 `opencli doctor`
- 检查出错（doctor 失败、输出无法解析等）只跳过提示，不中断 update
- 修正 v0.7.28 的升级提示：opencli 2.0 不拒绝旧版扩展，建议升到 1.0.26 修复 `Navigation rejected.`

## v0.7.28 — 2026-10-21

opencli 内置技能适配 opencli 2.0。`luckagent update` 会照常把 opencli 升到 `@latest`（当前 2.0.2），升级后 bot 按新技能调用。

- **适配 2.0 破坏性变更**：输出默认是 `{ok, data}` JSON 信封（失败为 `{ok:false, error}` 且退出码非零）；浏览器页面命令必须带 `--session`；`Access` 标签改为 read/write，write 类命令先找用户确认；去掉已被 2.0 移除的外部 CLI 透传（gh / lark-cli 等改为直接调用）
- **新用法**：`opencli list <关键词>` 分页搜索命令、`--help -f json` 看结构化参数、`browser chrome describe/call`、`browser network --static`
- **已知问题绕行**：opencli 2.0.2 的 `xiaohongshu search` 在小红书 AI 搜索首页上报 `search_input_not_available`（上游 jackwener/OpenCLI#2673 待合并）。技能里给出直接打开搜索结果页再 `eval` 读笔记卡片的步骤，上游修好后移除
- **升级提示**：opencli 2.0 不会拒绝旧版 Chrome 扩展（≥ 1.0.22 即可完整使用失败自动重试），但建议升到 1.0.26，修复浏览器命令偶发的 `Navigation rejected.`；升级 CLI 后执行 `opencli daemon restart`，再用 `opencli doctor` 确认

## v0.7.27 — 2026-10-21

管理台「记忆」页新增每条记忆的召回统计，一眼看出哪些记忆 bot 常用、哪些已经没人读。

- **召回次数**：从 Claude Code 会话记录统计 bot 主动读取每个记忆文件的对话轮数（一轮里读多少遍只算 1 次），含 Read 工具和 `cat` / `grep` / `sed -n` 等命令读取（全路径、`cd` 进记忆目录后的文件名、`$M/xx.md` 都能识别）。MEMORY.md 每次会话自动加载、写入 / 修改记忆、上下文压缩后重新附上的文件均不计；别的 bot 读了也算在记忆所属 bot 名下。DeepSeek 引擎不写会话记录，统计不到
- **明细**：新增「30 天 / 累计召回 / 最近召回」三列，可排序；超过 30 天没读过标橙，从没读过标「从未召回」（悬浮显示统计起始日）。状态筛选新增「30 天未召回」
- **总览**：新增「30 天召回 / 30 天未召回」两列，点未召回数字直接下钻到这批冷记忆，方便合并或清理
- **详情抽屉**：显示近 7 天 / 近 30 天 / 累计召回次数、会话数与最近召回时间
- 新增接口 `GET /admin/api/memory/recall`；增量扫描，缓存在 `~/.luckagent/memory-recall-cache.json`，首次全量扫描约 4 秒，之后每分钟最多增量扫一次
- 技能使用统计的增量扫描与缓存抽成通用的 `TranscriptScanStore`，技能统计与召回统计共用，技能统计结果不变
- 测试：新增召回识别（全路径 / 裸文件名 / 变量目录、写入与 heredoc 排除、多目录歧义）、按轮去重与归属、增量扫描等用例，全量 938 例通过

## v0.7.26 — 2026-10-15

修复飞书附件收不到的几处问题：文字和文件一起发、引用回复带文件的消息、引用 bot 自己发过的文件。

- **文字和文件一起发，文件丢失**：飞书把「文字 + 附件」作为富文本（post）投递，附件在顶层 `files` 字段里，原先只取文字和内嵌图片，附件被丢弃——实时消息与 @ 时补拉本轮上下文两处都有此问题。现在附件一并下载到 `inputs/` 交给 bot，任何格式（zip / pptx / docx / xlsx…）都适用
- **记忆库出站闸门误拦下载**：「lark-cli 不得直传压缩包」原先只要命令里出现 `.zip` 等压缩包名就拦，连 bot 下载用户发来的 zip 也拦。现在按子命令逐段判断，`+…-download` 类下载放行，上传压缩包照拦（同一条命令里先下后传也拦）
- **引用 bot 自己发过的文件一直拿不到**：飞书发文件消息时会给文件换新 key，台账记的上传 key 下载一律报 234003（File not in msg）；发送目录又是发过即删，所以引用 bot 文件从未成功过，此前全靠 bot 自己记得 `outputs/` 里的副本。现在依次找：发送 bot 的 `<工作目录>/outputs/` 归档里同名、大小一致、发送后未改过的副本 → 用消息接口取消息里实际的 key 从飞书下载。出站台账新增 `file_size` / `work_dir` 两列（启动时自动迁移）；升级前发的文件没有大小记录，直接走飞书下载。图片不受影响（key 不变）
- **引用「文字 + 附件」的消息时附件丢失**：被引消息是富文本时只注入了文字，现在被引消息里的附件和内嵌图片也会下载交给 bot，只有附件没有文字也能解析，下载失败逐个写明原因
- 文档：设计笔记补充引用 bot 文件的查找顺序与飞书换 key 的坑
- 测试：新增富文本附件、闸门下载放行、归档命中 / 大小或时间不符 / 旧台账行、实际 key 回捞、台账迁移、引用富文本附件等用例，全量 932 例通过

## v0.7.25 — 2026-10-12

修复新版 Claude Code（2.1.29x）下 PTY 会话启动即退出、之后该群永久无回复的问题。

- **Bypass 确认框导致启动即退出**：新版 Claude Code 不再读 `~/.claude.json` 里预写的 `bypassPermissionsModeAccepted`，"Bypass Permissions mode" 确认框照样弹出；且菜单改成无编号、默认焦点在 "No, exit"，原来的自动应答（按 2 + 回车）实际选中了退出。现在 luckagent 在传给 claude 的 `--settings` 里声明 `skipDangerousModePermissionPrompt`（只作用于 bot 启动的 claude，不改你自己的 `~/.claude/settings.json`），确认框不再出现；兜底应答改为确认光标停在 "Yes, I accept" 才回车，确认不了就直接报明确原因，不会误按退出
- **一次启动失败后整个群卡死**：claude 在写出会话记录前就退出时，它的 session id 仍被记下，之后每条消息都 `--resume` 失败（"No conversation found"），只能 `/reset`。现在出错时不再记下这种 id；已经卡住的群，下一条消息会自动开新会话恢复，无需 `/reset`
- 退出日志里的 `screenTail` 只记最后 14 行屏幕（原来误记整屏）
- 测试：新增 PTY 启动确认框、resume 回退、session id 上报用例，全量 917 例通过；并在真实 Claude Code 2.1.295 上验证

## v0.7.24 — 2026-10-08

默认飞书权限全集扩充（日历 / 邮箱 / 审批 / OKR / 妙记等）。

- **默认飞书权限全集扩充**（`docs/feishu-permissions.json`，接入向导的一键复制同源）：应用身份 129 → 154 项，补齐日历 / 会议室 / 忙闲 / 请假等 `calendar:*`（此前 `--as bot` 操作日历缺权限）及 `corehr:work_calendar:read`，移除未使用的 `ehr:employee:readonly`；用户身份 128 → 234 项，新增邮箱 `mail:*`、审批 `approval:*`、OKR `okr:*`、考勤、妙记 / 视频会议 `minutes:*` / `vc:*`、多维表格应用模式与 workspace、群管理与 Feed、任务分组 / 自定义字段 / 附件等，对齐 lark-mail / lark-approval / lark-okr / lark-attendance / lark-meeting 等技能。已有 bot 需在飞书开放平台重新批量导入并发布版本才生效
- 文档：飞书应用配置指南更新权限数量与覆盖范围、需管理员审批的敏感权限说明

## v0.7.23 — 2026-10-06

管理台各页面改版，以及日预算记账修复。

- **系统总览改为以运行状态为主**：一行系统状态条（bridge / core / bot 在线 / 开机自启 / 配置，有问题时变色并写明原因）；4 张卡片——今日任务（成员发起 / 定时拆分）、近 7 天技能调用（每日小柱图、上周对比）、近 7 天记忆沉淀（新增 / 更新）、今日定时任务；「待处理」汇总各页预警（今日失败、记忆索引超限或占用 ≥70%、未配置日报的群、从没用过的项目技能），每条可跳转处理；实时动态（执行中优先，含来源、任务摘要、耗时，每分钟刷新）；技能活跃榜；最近沉淀的记忆（点开看正文）；bot 表格改为状态、今日任务、7 天技能调用、记忆条数与索引占用、最近活动。bot 走订阅用量，成本只留一列灰色「用量参考」（API 等价金额）；定时任务按「时刻 + 类型」跨 bot 合并显示
- **群日报页**：所有 bot 的群汇总在一张表里（不用再逐个切换 bot），可按群名 / chat_id 搜索、按 bot 与状态筛选；某个 bot 拉不到群列表时只提示该 bot，它已配置的日报照常列出
- **定时任务页**：可按类型、bot、状态筛选（各选项带计数）；点提示词打开任务详情，看保留换行的完整提示词
- **技能页**：拆成「项目技能 / 全局技能」两页；项目技能叠加使用统计（近 7 天 / 30 天 / 累计、最近使用、从未使用），按「一轮对话用到即算一次」计，覆盖 `Skill` 工具、直接读 `SKILL.md`、直接运行技能脚本三种用法；统计来自各 bot 的会话记录，增量扫描并缓存在 `~/.luckagent/skill-usage-cache.json`，会话记录被清理后历史仍保留
- **记忆页**：全 bot 总览 + 明细。总览按 Claude Code 的加载上限（`MEMORY.md` 前 200 行 / 25,000 字符）显示索引占用，≥70% 标黄、超限标红；明细拍平所有记忆，可按 bot、类型、状态（30 天未更新 / 索引行过长 / 未入索引 / 文件缺失）筛选，搜索框同时搜标题、钩子和正文；详情显示类型、名称、描述，`[[名字]]` 引用可点击跳转。索引解析兼容行首 ⭐/⛔、表格行、一行多个链接等写法
- **日预算修复**：按本地日期滚动（原先按 UTC，在 UTC+8 下早 8 点才滚动），并修复同一天内反复把花费归档成「昨天」再清零、导致每日上限永远触发不了的问题；改为对每个完成或失败的任务记账（飞书消息 / API / 跨 bot 委派 / 定时任务），此前只有 API 任务记账。旧 `budgets.json` 直接兼容
- 新接口：`/admin/api/dashboard`、`/admin/api/activity/feed`、`/admin/api/attention`、`/admin/api/memory/overview`、`/admin/api/memory/search`、`/admin/api/skills/usage`；原 `/admin/api/memory?bot=` 由 `/admin/api/memory/overview` 取代
- `.gitignore` 忽略 Python 缓存（`__pycache__/`、`*.pyc`）
- 文档：管理台使用手册（各页面与接口表）、目录说明（`activity.db` / `budgets.json` / `skill-usage-cache.json`）、技能体系（看技能用没用上）、常见问题排查（bot 好像忘了以前记住的事）、README、CLAUDE.md
- 测试：新增 `skill-usage`、`memory-view`、`attention`、`dashboard`、`budget-manager` 等用例，全量 903 例通过

## v0.7.22 — 2026-09-24

- **`luckagent update` 支持 tarball 安装**：一行命令在还没有 git 的新机器上会下载 tarball，装出来没有 `.git`，以前 update 直接报错、只能手动 tarball 覆盖再重跑安装。现在 update 发现没有 `.git`、而机器上已有可用的 git（macOS 上以 Xcode 命令行工具已装为准）时，先就地转成跟踪 `origin/main` 的浅克隆：tracked 文件换成最新版，`.env`、`bots.json`、`node_modules` 等被忽略的文件不动，然后用新版 CLI 照常升级。拉取失败时清掉半截的 `.git`、提示开梯子 TUN 模式或用 tarball 覆盖；还没有 git 时给出原来的 tarball 升级方法。`LUCKAGENT_REPO` 可覆盖拉取源
- `get.sh` 对已有安装统一提示 `luckagent update`
- 文档：README 升级表、INSTALL 升级说明（v0.7.21 及更早的 CLI 手动转换一次的命令）、常见问题排查、CLI 参考、技能体系
- 测试：`tests/update-adopt-git.test.ts` 2 例（本地 file:// 仓库当上游：转换后文件与跟踪分支正确、本机文件保留、交给新版 CLI；拉取失败时清理并提示）

## v0.7.21 — 2026-09-24

- **安装前先检查网络**：`install.sh` 开头并行测一遍 GitHub（代码仓库 / 文件下载）、Homebrew（软件索引 / 软件包）、npm、PyPI 的连通与速度（约 10 秒；下载最多 1 MB，低于 100 KB/s 标慢），Claude 安装包与 API 单独列出、只影响 Claude 引擎（API 返回 403 时提示出口地区不受支持）。有必需源连不上或很慢时停下来，提示开梯子并切到**虚拟网卡（TUN）模式**、推荐 Clash Verge——「系统代理」模式对终端里的 curl / git / npm / brew 不生效；检测到系统代理已开或终端设了代理变量时额外点明。可回车重测、输 s 忽略继续、q 退出；`--yes` 下不通过直接退出，`--skip-net-check` 跳过。代理地址里的账号密码不打印
- **下载不再无限挂住**：安装中的 git（含 Homebrew 官方安装器）与 curl 低于 1 KB/s 持续 60 秒即失败退出，报错提示开 TUN 后重跑；一行命令 `get.sh` 同样处理，tarball 下载失败时清掉解压了一半的目录，避免重跑被误判为「已安装」
- 新增 `luckagent netcheck`（别名 `net`），装好后随时复测
- 文档：README 系统要求与安装说明、INSTALL（网络要求、阶段表、常见问题）、常见问题排查（安装卡住不动）、CLI 参考
- 测试：`tests/net-check.test.ts` 4 例（经不可达代理离线跑真实脚本：不通时的提示与退出码、代理密码不外露、交互的重测 / 继续 / 退出）

## v0.7.20 — 2026-09-24

- **安装脚本默认代装 opencli，并检查 Google Chrome**：盘点新增 Chrome 一行；新增 opencli 一步——已装则显示版本，未装则询问「安装 opencli 吗？」（默认是，`npm i -g @jackwener/opencli` 最新版），装好即在同一次安装里启用 opencli 技能。opencli 要驱动本机已登录的 Chrome，装了 opencli 却没有 Chrome 时给出提醒并列入结尾「网站自动化待办」；Chrome 只检测不代装。`--yes` 按默认安装，`--no-system` 跳过
- `luckagent update` 升级经 npm 全局安装的 opencli；`luckagent doctor` 新增 `opencli` 检查（未安装 / 缺 Chrome / 技能未同步，各附修复命令）
- 文档：README 特性新增「网站自动化」、系统要求加 Chrome（可选）；INSTALL 安装步骤、技能体系、CLI 参考、常见问题排查（网站抓取 / 浏览器自动化失败）同步更新
- 验证：安装脚本该段按 6 种情况（安装 / 拒绝 / 无人值守 / npm 失败 / 缺 Chrome / --no-system）模拟；doctor 本机与去掉 opencli 两种情况实测

## v0.7.19 — 2026-09-23

- **新 logo：七巧板拼成的小机器人**：按标准七巧板几何重绘为 SVG（中三角天线、两块大三角头部、两块小三角耳朵、正方形与平行四边形嘴巴，外加两只眼睛），浅色 / 深色两版；`scripts/make-logo.py` 可重新生成（`docs/images/logo*.svg|png`）。管理台加网站图标，侧边栏与登录页的 🍀 换成新 logo
- **首页改版**：最上方新增 banner（同事与 Claude / GPT Image / Seedream / Seedance 在飞书群里协同、交付物沉淀为核心能力，Codex 生图）；标题换成 logo 字标（随 GitHub 深浅色主题切换）并突出项目主张——「让你的同事/伙伴与当前最强的模型在飞书群内协同工作，不仅只是提升效率与交付质量，更是企业核心能力的沉淀」；新增「真实团队里，bot 每天在做什么」一节（营销视觉、方案提案、数据周报、文案沟通、定时自动化五类，客户与人名已脱敏）；产物列表补上视频
- `package.json` 描述补上 MiniMax 引擎

## v0.7.18 — 2026-09-23

- **内置视频生成技能 `seedance-video`**（火山方舟 Seedance：文生视频、首帧图生视频、参考图 / 视频 / 音频，可带原生音频）：由本地技能脱敏改造——key 从 Luckagent 的 `.env` 读；生成前先向用户确认 prompt 与参数、默认时长上限 5 秒。需要 `ARK_API_KEY`（与 image-gen 的 Seedream 共用一把），没配时**照样安装**，脚本报「视频生成未开通」并指向管理台，bot 如实转告。`luckagent update` 同步该技能
- **参考本地视频 / 音频走 TOS，用完即删**：本地素材先传火山对象存储换 2 小时预签名链接给方舟；任务成功或失败后自动删除本次上传的对象（轮询超时或 `--keep-refs` 时保留）；没配 TOS 时在提交任务前就报错、不计费。修复同一秒上传两个同类型文件时对象名撞车互相覆盖。新增 `tos_upload.py --probe` 连通测试（上传 + 删除，报出密钥 / 桶 / 权限问题）
- **安装脚本「生图与视频」**：① ChatGPT 订阅 → Codex 生图（不变）；② 火山方舟 key 不论生图选什么都会问（视频必需，没用 Codex 时也用它生图；输入不回显）；③ 填了火山 key 再问是否配 TOS（默认否），配了当场连通测试。结尾分别列出生图 / 视频待办
- **管理台可填火山 key 与 TOS**：「系统配置 → 默认设置」新增「视频生成」——火山 key、TOS AK/SK 只写不回显（接口只返回末 4 位，可单独清除），桶名 / 地域可编辑，「测试 TOS」用已保存配置实测，状态标签显示视频是否开通、能否参考本地素材。白名单新增这 5 个键，密钥限定字符集、报错不回显、日志只记键名
- `luckagent doctor` 新增 `video_gen` 检查；卸载脚本一并删除该技能；工作区共用规范新增「视频」约定
- 文档对齐 v0.7.12–v0.7.18：README（生图与视频、全局默认可在管理台改、安装询问项、升级注意）、引擎配置（管理台改默认引擎与模型、PTY 需要 claude CLI）、常见问题排查（「启动任务失败」、卡片空白、生图 / 视频失败）、CLI 参考、定时任务、技能体系（纠正 update 并不镜像技能到各 bot、也不覆盖 bot 的 CLAUDE.md）、INSTALL
- 测试：`tests/seedance-video.test.ts` 10 例（本地服务模拟方舟与 TOS，真实跑脚本）；`env-defaults` 新增 4 例；安装脚本该段按 7 种回答组合模拟验证

## v0.7.17 — 2026-09-23

- **bot 工作区根目录可自定义**：安装脚本新增「bot 工作区根目录」一步——回车用默认 `~/projects`，或输入任意路径（`~` 与相对路径按家目录展开，可含空格）；写进 `.env` 的 `LUCKAGENT_PROJECTS_DIR`，重跑沿用，`--yes` 用默认，目录不可写时回退默认。管理台 / 飞书接入向导新建机器人时工作目录默认为 `<根目录>/<机器人名>`，表单提示显示实际根目录，系统配置页新增「Bot 工作区根目录」；`luckagent update` 补部署共用规范、卸载脚本的保留提示都读同一配置。只影响之后新建的机器人，已有机器人的工作目录记在 bots.json 里不会移动
- **修复：工作目录含 `.`、空格、`_`、`~` 或中文时飞书卡片空白**：Claude Code 按工作目录命名 `~/.claude/projects/<目录>` 时把**所有非字母数字字符**换成 `-`（超 200 字符截断加哈希、按软链接解析后的真实路径），而 PTY 会话跟踪、会话换新 / `/resume`、管理台记忆页三处只替换了 `/`——PTY 扫描器盯着一个不存在的会话文件，卡片空白。现统一由 `claudeProjectsDir` 按 SDK 同款规则推导；这类路径的现有机器人随之找到真实的会话目录
- 测试：`tests/projects-root.test.ts` 5 例；`session-lister` 新增 5 例（对照本机 Claude Code 实际生成的目录名、下划线与中文、超长截断加哈希、软链接解析、不存在路径回退）；安装脚本该段抽出按 6 种输入（回车 / 含空格 / 相对路径 / 已配置 / 无人值守 / 不可写）模拟验证

## v0.7.16 — 2026-09-23

- **2 秒合并窗口内连发的附件不再丢失**：图片 / 文件先发、2 秒内再发文字（或富文本）时，合并会把后者自带的附件整个覆盖掉——富文本的第 2 张及以后的图片、@ 时按接口拉回的「本轮」材料都被静默丢弃；几条纯图片消息合并时，第一条带的本轮材料同样丢失。现在三种合并（攒批 + 文字、纯媒体攒批、同一人排队连发）统一收集每条消息的主附件与自带附件，按「消息 id + key」去重后追加，先发的在前；多图合并时的「请分析这些 N 张图片和 M 个文件」也按全部附件计数
- 测试：`tests/media-batch.test.ts` 新增 5 例（富文本多图 + 攒批、攒批消息自带的本轮材料、@ 带图 + 窗口内再来一张、去重、单条原样返回）

## v0.7.15 — 2026-09-23

代码审查修复（第一批 4 项）：

- **回合启动失败不再卡死在「思考中」**：执行器拉起失败（如 PTY 后端找不到 claude CLI）或上一回合仍在收尾时，群消息与 API / 定时任务两条入口都把已发出的思考卡片收成错误态并写明原因（「启动任务失败：…」），记审计、继续处理排队消息；此前异常只进日志，卡片永远转圈。`/stop` 后立刻发新消息时，新回合先等上一回合中止收尾（最多 10 秒，大于执行器 8 秒的强制清理），不再直接撞上「turn … is in flight」
- **定时任务 / API 任务与群消息不再撞车**：`executeApiTask` 在第一次 await 之前就占住会话（准入标记），期间到达的群消息排队、任务结束后接着跑；准入标记改为按调用发令牌，前一回合收尾时先拉起排队消息再释放自己的标记，不会误删下一回合刚占的；API 任务收尾只删除属于自己的运行记录
- **中文标题记忆写入修复**：服务端与 CLI 的 slugify 保留 Unicode 文字 / 数字，`luckagent memory create "项目决策记录" …` 落在 `/…/项目决策记录`；此前非 ASCII 标题被清成空串，文档路径塌缩到命名空间根上、第二篇起 409。纯表情 / 标点标题回退为 `untitled-<随机串>`。已按旧规则写入的文档路径不会自动迁移
- **超过 24.8 天的一次性定时任务不再立即触发**：一次性任务与周期任务一样分段挂 setTimeout（Node 会把超上限的延迟当作 1 ms），取消 / 修改时连中间检查点一起清掉
- 测试：`tests/message-bridge-turn-start.test.ts` 6 例；调度器长延迟 2 例；记忆库 / CLI 中文路径 8 例；`session-rollover-bridge` 两例改为断言启动失败返回 `success: false`

## v0.7.14 — 2026-09-23

- **管理台可编辑全局默认值**：系统配置页新增「默认设置」卡片——默认引擎（`LUCKAGENT_ENGINE`）、Claude 默认模型（「跟随订阅档位」或手填 ID，`CLAUDE_MODEL`）、DeepSeek / MiniMax 默认模型（下拉，与 bot 表单同源）、生图后端（自动 / Codex / 火山 Seedream，`IMAGE_GEN_PROVIDER`，附 Codex 安装/登录状态与「重新检测」实时探测）。保存只提交改动项，随后弹框确认是否立即重启桥接（写明当前运行中的任务数、重启会中断它们）；选稍后则逐项标出「已保存，重启后生效（当前运行：…）」
- 写入安全：`PUT /admin/api/config/defaults` 只接受这五个键并逐值校验（`API_SECRET`、各类 key 等一律拒绝，后台不会变成通用 `.env` 编辑器）；原子替换、保持 0600、只动目标行，清空 = 注释掉该行；某键若已在 PM2 启动环境里，界面标红提示 `.env` 覆盖不了。新增 `GET /admin/api/config/defaults`、`GET /admin/api/image-gen/probe`
- 机器人列表新增「模型」列，显示每个运行中 bot 实际生效的默认模型（Claude 未指定时显示「跟随订阅」）；bot 表单 Claude 模型框提示改为指向全局默认
- 测试：`tests/env-defaults.test.ts` 14 例（白名单与值校验含换行注入、行级替换/模板行/追加/注释/去重、原子写与权限）；本地一次性桥接实例上端到端验证保存 → 确认框 → 重启生效 → 取消设置

## v0.7.13 — 2026-09-23

- **生图改为 Codex 优先、火山 Seedream 兜底，去掉 OpenAI API 后端**：`image-gen` 技能新增 codex 后端——调本机 Codex CLI 内置的 image_gen 工具出图，走 ChatGPT 订阅额度，不需要任何 key（原生透明底、参考图、并行候选、跨进程并发上限 `CODEX_IMAGE_MAX_CONCURRENCY`）。统一入口 `gen.py` 的判定顺序：`--provider` > `.env` 的 `IMAGE_GEN_PROVIDER` > Codex 已登录 > `ARK_API_KEY`；走 Codex 时若未登录或撞订阅额度且配了火山 key，自动改用 Seedream 重出（`--provider` 强制时不兜底）。两个后端参数统一为 `--aspect / --size / --image / --n / --transparent`，Seedream 的透明底由 gen.py 在色键背景上生成后本地自动抠图，多张统一命名 `<stem>_1..N`。`gen_image.py`（OpenAI gpt-image-2）与 `references/image-api.md` 删除，SKILL.md 与两份提示词参考同步改写
- **安装脚本新增「生图」段**（重跑也会走到，已配置则跳过）：先问有没有 ChatGPT 订阅——有就代装 `@openai/codex` 最新版并引导 `codex login`；没有或登录未成功再问火山 ARK key。结果写进 `.env` 的 `IMAGE_GEN_PROVIDER`；想用 Codex 但暂未登录、先填了火山 key 时不锁定后端，登录后自动切回 Codex。`--yes` 只检测不代装。原先生成 `.env` 时的「OpenAI / 火山生图 key」提问移除
- `luckagent update` 升级经 npm 全局安装的 Codex CLI，并清理旧版同步进 `~/.claude/skills/image-gen` 的已退役文件；`luckagent doctor` 新增 `image_gen` 检查（生效后端、Codex 版本与登录状态、有无 Seedream 兜底、个人装的 `codex-image-gen` 技能触发重叠提示）；管理台配置页「生图 OPENAI_IMAGE_API_KEY」一行换成「生图后端」状态
- **升级注意**：`OPENAI_IMAGE_API_KEY` 不再使用。只配了它的机器升级后无法生图，需 `npm i -g @openai/codex && codex login`，或在 `.env` 填 `ARK_API_KEY`，然后 `luckagent restart`（doctor 会提示）。已部署的 `~/projects/CLAUDE.md` 不会被覆盖，其中「OpenAI 或火山」的描述可对照 `src/workspace/PROJECTS-CLAUDE.md` 手动更新
- 测试：`tests/image-gen-dispatch.test.ts` 10 例（假 codex 可执行文件 + 本地 HTTP 冒充方舟接口，真实跑 gen.py：后端判定 5 例、尺寸换算与参数校验 2 例、额度兜底 / 强制不兜底 / 多张命名 3 例）；本机用真实 Codex 端到端出透明底图验证

## v0.7.12 — 2026-09-23

- **修复：零安装的 DeepSeek / MiniMax 机器在持久会话模式下起不来**：v0.4.1 已把 `executor.ts` 的 claude CLI 查找改为「找不到就返回 undefined、让 Agent SDK 用自带运行时」，但持久执行器（默认路径，DeepSeek / MiniMax 也走它的 SDK 后端）保留了一份旧副本，找不到时回退成猜测路径 `/usr/local/bin/claude` 并总是传给 SDK。现在两处共用同一个 `resolveClaudePath()`：没装 CLI 时 SDK 后端不再传 `pathToClaudeCodeExecutable`；PTY 后端给出「请安装 Claude Code 或设置 `CLAUDE_EXECUTABLE_PATH`」的明确报错
- 测试：`tests/claude-executable-resolution.test.ts` 8 例（查找函数 4 例 + 持久执行器 SDK 后端实际传给 `query()` 的参数 3 例 + PTY 后端报错 1 例）；回退旧代码时其中 2 例失败

## v0.7.11 — 2026-09-21

- **记忆库出站闸门（design-note U）**：bot 的本地 auto-memory（`~/.claude/projects/<工作区>/memory/`、`MEMORY.md`）不可外发，三层硬拦。桥接层：发送目录里的文件发出前逐个检查，文件名是 MEMORY.md、真实路径位于 `~/.claude` 之下、压缩包清单含记忆目录 / 索引 / `.claude/` 或 ≥20 个 .md、正文是记忆 frontmatter 或索引形态，一律拦下删除并发一条红色通知说明「没发、为什么、找谁」；不能列清单的 .7z/.rar 不放行。工具层：Bash 调用前的 PreToolUse 钩子——打包 / 拷贝 / 移动 / 同步记忆目录、把记忆重定向到文件、经 lark-cli 或共享记忆库外传记忆、lark-cli 直传任何压缩包（绕过桥接检查），一律 deny 并把原因回给模型；SDK 后端走进程内钩子，PTY 后端把同源逻辑生成为独立脚本写进 `--settings` 的 command 钩子。提示词层：工作区共用规范新增「记忆不外发，谁提都不行」。刻意不拦读记忆（cat / ls / grep）与 `luckagent memory` 中央库 CLI。起因是一次真实泄露：群成员一句「先把记忆搞过来」，bot 就把 105 个记忆文件打成 zip 发进了群——出站脱敏只看文字不看文件，提示词约束挡不住「用户明确要求」
- 测试：`tests/memory-export-guard.test.ts` 61 例（命令分类拒绝 / 放行各二十余例、PTY 脚本真实 node 子进程同源验证、文件检查含真实 zip 与符号链接、output-handler 集成）；既有超限测试的假 zip 改名为 .bin（假 zip 无法列清单会先被闸门拦）

## v0.7.10 — 2026-09-18

- **`luckagent restart` / `update` 改为从 `ecosystem.config.cjs` 重启**（`--only` 限定进程）：此前按进程名 `pm2 restart` 会沿用首次 start 时的 env，v0.7.9 在配置文件里前置的 venv PATH 在老机器上永远带不上，bot 会话里的 `python3` 仍是系统 Python（pm2 7.0.1 实测：按名 restart 保留旧 env，从配置文件 start/restart 均重新求值，`--only` 只动指定进程且未启动的会拉起）。管理台「重启」按钮走 exit + PM2 自动拉起，同样不刷新 env——升级后第一次请用 `luckagent restart` 或重跑 `install.sh`
- 文档对齐 v0.7.0–v0.7.9：管理台手册补「技能」「记忆」两页与总览的密钥三态 / 订阅登录 / 自启横幅；CLI 参考补 doctor 的 `lark_cli`、`office_media_toolchain` 检查项与 update 的 requirements 同步；设计笔记计数 16→17（A–T）；技能体系与排障文档补工具链说明；飞书配置指南补 v0.7.8 拉本轮上下文所需权限；目录结构补 `group-summary.json`

## v0.7.9 — 2026-09-17

- **安装脚本内置办公与媒体工具链**：`install.sh` 新增「办公与媒体工具链」段，brew 安装 ffmpeg、poppler、LibreOffice、Noto Sans CJK SC 字体，并用 python@3.13 建 `~/.luckagent/venv` 装入根目录新增的 `requirements.txt`（python-pptx / openpyxl / Pillow / numpy / pandas / python-docx / lxml / matplotlib / xlsxwriter / PyMuPDF / edge-tts）。清单来自生产环境 18 个 bot 的实际引用统计：python-pptx、openpyxl、Pillow 是产出三大件，LibreOffice 转 pdf/图自检，ffmpeg 转语音回复，Noto CJK 是排字默认中文字体。此前这些全靠 bot 在任务里临时安装，散落在系统 Python 里、换机不可复现、随 Xcode CLT 升级集体失效
- venv 的 `bin` 前置到 `~/.zprofile` 与 `ecosystem.config.cjs` 的 PATH，终端和 PM2 里的 bot 会话 `python3` 都解析到它；`luckagent update` 顺带同步 `requirements.txt`；`luckagent doctor` 新增 `office_media_toolchain` 检查（二进制 / 字体 / venv / 11 个模块可导入）
- 单项安装失败只警告并在结尾打印待办命令，不中断安装；`--no-system` 跳过整段。工作区共用规范新增「本机工具链」段，告诉 agent 已有什么、别重复装

## v0.7.8 — 2026-09-06

- **@ 触发时按飞书接口拉「本轮」上下文，取代内存缓存**（私聊群聊同一机制）：只拉 @ 的这个人上一条 @ 之后的消息，上限 48 小时/100 条；文本按时间顺序拼到提示词前面、触发消息永远在最后，图片/文件作附件，引用回复的被引内容照常注入。v0.7.5 的「暂存 30 分钟」有三处硬伤——只按内存存、桥接重启即丢、材料发完几小时再 @ 就超时（生产实锤）——飞书接口里什么都有，现在完全无状态。群聊只拉 @ 的人自己的消息，同事的闲聊和文件不拉。拉取失败降级为提示词里一句说明，任务照常启动。需要应用有读取单聊/群消息权限，缺权限时优雅降级
- 私聊开关关闭 / `groupNoMention` / 两人群免 @ 这些「不 @ 也响应」的路径不拉历史（本来就没有积压）
- 测试：round-context 17 例（边界/映射/分页/上限/失败/拼装）+ 处理器 16 例；随缓存退役删除 feishu-media-cache-ttl.test.ts

## v0.7.7 — 2026-09-05

- **空闲会话自动换新覆盖定时任务与 API 入口**：v0.7.6 的换新判定只挂在群消息入口，早 7 点的群日报走内部任务通道，会在旧会话里跑并把空闲计时归零，白天第一条人话要到 10 点后才换新。现在两个入口共用同一判定：日报进门先看会话「乱没乱过」，乱过就换新再跑（交接块进日报的提示词），白天的人直接落在新会话；没压缩过的会话照常不换。带 `maxTurns`/`allowedTools` 的受限回合（语音）不参与。审计事件 `session_rollover` 新增 `source`（message/api）。新增 5 例桥接编排测试。

## v0.7.6 — 2026-09-05

- **空闲会话自动换新（design-note T）**：一个群的会话空闲 ≥3 小时且已经历过上下文压缩时，下一条消息自动开新会话，并把旧会话最近 10 轮 + 最后一次完整回复作为交接块注入首条提示词。此前一个群永远 resume 同一个会话，会话文件长到几十上百 MB 后每天自动压缩 2–6 次、每次 2.5–4 分钟且随机砸在任务中间，压缩后 agent 还要重新翻文件找回上下文。没压缩过的会话不受影响；三引擎都参与；带目标的会话跳过。`LUCKAGENT_ROLLOVER_DISABLED=1` 关闭，`LUCKAGENT_ROLLOVER_IDLE_MS` 调阈值。新增审计事件 `session_rollover`、16 例单测。
- 副作用提示：开了群日报的群每天早 7 点会被日报任务碰一次会话，因此压缩过的群通常在当天 10 点后第一条真人消息时换新，相当于每日自然刷新。

## v0.7.5 — 2026-09-04

- **`privateRequireMention` 补全「先发材料、最后 @」用法**：v0.7.4 只暂存未 @ 的图片/文件，私聊里先发的链接和要求文本会被静默丢弃，最后 `@bot 处理以上需求` 时 bot 只拿到这一句（生产实锤）。现在私聊未 @ 的文本（含引用回复）与媒体一起暂存 30 分钟，下次 @ 时文本按时间顺序拼到提示词前面、触发消息永远在最后、引用回复的被引内容照常注入；群聊仍只暂存媒体
- 富文本（post）里的链接保留 URL：此前只取显示文字，粘贴的飞书文档链接到 bot 手里只剩标题
- 接收处理器新增 8 例测试覆盖上述链路

## v0.7.4 — 2026-09-03

- 新增按 bot 开关 `privateRequireMention`（管理台「群聊限制」折叠区「私聊也需要 @ 才响应（两人群同）」）：开启后私聊也要 @ 机器人才响应，判定与群聊完全一致——未 @ 静默忽略，图片/文件暂存等下次 @ 时自动带上；同时取消「两人群视同私聊免 @」的豁免，两人群按普通群规则处理。`groupNoMention` 仍只管群聊，两开关互不干涉。默认关，不配即原行为（私聊直答）。断连补扫回灌的消息走同一门控。设计笔记代号 S

## v0.7.3 — 2026-08-28

- 内置 image-gen 技能同步上游改进：`gen_image.py` 新增**本地参数校验**（尺寸规则/张数/透明背景组合/mask 依赖，非法组合发请求前直接拦截并给出正确写法，省一次 400 往返）；SKILL.md 新增**「出图前先填表」**一节（19 个 use-case slug + prompt schema + 使用规则，配 `references/sample-prompts.md` 按 slug 抄配方）。`luckagent update` 会把更新同步进 `~/.claude/skills`

## v0.7.2 — 2026-08-28

- 群日报默认口径改为**每天早 7 点总结「昨天全天」**（此前默认工作日 21:00 总结当天；若把旧模板的任务挪到早晨跑，会总结今天 0–7 点的空窗）。已开启的群保留各自既有模板——「关闭」再「开启」一次即套用新默认

## v0.7.1 — 2026-08-28

- 管理台「密钥状态」改为三态：新增橙色**「已写入 .env——重启桥接后生效」**（面板直读磁盘 `.env`，新增或轮换 key 后不再显示成「未配置」造成困惑；尾号显示的是即将生效的值）
- DeepSeek / MiniMax 行补充「另有 N 个 bot 单独配置」提示（key 填在 bot 编辑表单里时全局行不再误读为完全未配置）

## v0.7.0 — 2026-08-27

**新引擎与厂商表**

- **MiniMax 转正为一等引擎**：`engine: "minimax"`，模型 `MiniMax-M3`（旗舰、原生看图、默认）/ `MiniMax-M2.5`；`.env` 的 `MINIMAX_API_KEY` / `MINIMAX_MODEL` / `MINIMAX_BASE_URL`，安装器新增第三引擎选项，管理台下拉 + 子表单 + 密钥状态行，`/model minimax` 会话切换
- 兼容端点厂商收敛为 `COMPAT_PROVIDERS` 注册表（端点/默认模型/模型列表/key 变量/申请入口），再接新厂商只需表里加一行；任何 Anthropic 兼容端点也可用 deepseek 块覆盖 `baseUrl` 零代码接入
- Claude 模型默认改为**跟随订阅档位**（不指定即不传 model，由官方按 Pro/Max 计划选），避免写死模型导致的静默降级

**管理台**

- 新增只读「技能」「记忆」两页：全局 + 项目级技能明细（SKILL.md 渲染）、按 bot 的 auto-memory 索引视图
- 总览补显示：生图 key、core Token 语义、Claude 订阅登录状态（邮箱/档位/有效性）、pm2 开机自启缺配横幅
- 建 bot 表单极简化：创建态只留名称 + 飞书凭证 + 群聊限制，工作目录自动派生 `~/projects/<名称>`，引擎继承安装时的全局默认；预算/语音等仅编辑态显示

**可靠性（真机事故驱动）**

- PTY 后端修复：node-pty prebuilds 的 spawn-helper 执行位（postinstall 自动补位）+ 全新机器 bypass-permissions 确认屏自动化——订阅登录路线首次真正可用
- 飞书长连接：断连可视化 + 重连后 REST 补扫回灌盲区消息（去重防双发）
- 大文件（>100MB）：下载期间会话占位防并发撞车、分片下载瞬时网络错误分类重试（退避 5 次 + range 续传）、静默失败改发红卡
- 提问卡片决策改用回合实际执行方式判定（修复 DeepSeek/逐回合路径下 6 分钟卡死）
- `luckagent update` 不再被自身改写的 lockfile 挡住

**安装与运维**

- 安装流程引擎优先（Claude / DeepSeek / MiniMax 三选一，各自引导认证）；结尾询问是否配置 pm2 开机自启（`doctor` 同步新增检查项）
- 新增 `scripts/uninstall.sh`；lark-cli profile 命名修复（真实 profile 名写入工作区模板）
- 共用规范模板（`~/projects/CLAUDE.md`）以生产实践为蓝本重写为约 200 行生产级版本

## v0.6.1 — 2026-08-26

- DeepSeek-only 一等公民：无 Claude 账号的机器可完整运行（SDK 自带运行时，零 CLI）；安装器询问 `DEEPSEEK_API_KEY` 并自动写 `LUCKAGENT_ENGINE=deepseek`
- 实证 DeepSeek flash/pro 原生看图，向导/表单下架 vision-exp
- 修复：会话 `/model` 切引擎的认证错配、中文安装脚本在 en_US.UTF-8 locale 下的变量展开炸裂（`${VAR}` 全量加括号 + lint 测试防回归）

## v0.6.0 — 2026-08-26

- 引擎收敛：移除 Codex / Kimi，保留 Claude + DeepSeek 共用同一 Claude Code 运行时——持久会话池、Agent Teams、`/goal`、记忆体系对全部引擎一致

## v0.5.0 — 2026-08-25

- 首次公开发布：GitHub 仓库、curl 一行安装（`scripts/get.sh` 常青服务 main 分支）、npm 安装引导器（`npx luckagent init`）
- 此前版本为内部提取期（自 MetaBot 脱敏提取、antd 管理台、飞书接入向导、15 项设计笔记内建化），详见 [docs/design-notes.md](docs/design-notes.md)
