# 常见问题排查

遇事先跑一条命令：

```bash
luckagent doctor --json
```

它会逐项检查安装目录、PM2 进程、桥接健康、core 服务、bots.json、语音、生图、视频与办公工具链，每个失败项都带修复建议。下面按症状分条。

## 安装卡住不动（网络）

**症状**：`install.sh` 停在「Downloading and installing Homebrew...」（`remote: Compressing objects: 100%` 之后没下文）、`npm install`、拉取技能等步骤，长时间没有输出也不报错。

**原因**：安装要从 GitHub / Homebrew / npm / PyPI 下载，连不上时这些下载会一直挂住。常见的坑是梯子开的是「系统代理」模式——它只对浏览器生效，终端里的 curl / git / npm / brew 不走系统代理，于是「浏览器能打开 GitHub，安装却卡住」。

**处置**：

1. `Ctrl+C` 中断；
2. 开启梯子并切到**虚拟网卡（TUN）模式**（推荐 Clash Verge：设置 → 虚拟网卡模式，首次要安装服务模式并输入开机密码）；要用 Claude 引擎的话，节点选美国 / 日本 / 新加坡等地区（Claude 不支持中国大陆和香港出口）；
3. 测网络，全部 ✓ 再继续：

```bash
bash ~/luckagent/scripts/net-check.sh
```

4. 重新 `cd ~/luckagent && bash install.sh`——可重复执行，已完成的步骤跳过，中断留下的半个 `/opt/homebrew` 不用删。

安装脚本开头会自动做同样的检查（`--skip-net-check` 可跳过）；装好后用 `luckagent netcheck` 随时再测。v0.7.21 起安装中的 git / curl 下载低于 1 KB/s 持续 60 秒会失败退出并提示，不再无限挂住。

## 端口被占（EADDRINUSE / 起不来）

```bash
lsof -i :9100    # 谁占了桥接端口
lsof -i :9200    # 谁占了 core 端口
```

- 占用者是**残留的旧进程**：`pm2 ls` 看一眼，`pm2 delete <name>` 清掉再 `luckagent start`；
- 确实撞了别的服务：改 `.env` 里的 `API_PORT`（桥接），core 端口在 `ecosystem.config.cjs` 的 `LUCKAGENT_CORE_PORT` 环境变量里改，改完 `luckagent restart --all`。CLI 会自动跟着 `.env` 的端口走。

## 手工跑脚本触发飞书 API 循环重定向（代理变量坑）⚠️

**真实踩坑**：shell 里若导出了 `HTTPS_PROXY` / `HTTP_PROXY`（常见于本机开着代理客户端的场景），代理可能把发往 `open.feishu.cn` 的请求兜进**循环重定向**，表现为手工跑的脚本调飞书接口一直 30x / 超时，而桥接进程本身（由 PM2 启动、不继承你终端的代理变量）一切正常。

**处置**：凡是**手工在终端里跑**、会触碰飞书 API 的脚本或命令，先清掉代理变量：

```bash
env -u HTTPS_PROXY -u HTTP_PROXY node your-script.js
# 或本条 shell 里
unset HTTPS_PROXY HTTP_PROXY
```

**长期方案**：真需要代理时在 `.env` 里配置 `HTTP_PROXY` / `HTTPS_PROXY`，并用 `NO_PROXY` 把不该走代理的域名放行（支持精确域名、`.example.com` 后缀与 `*` 通配），例如：

```bash
NO_PROXY=open.feishu.cn,localhost,127.0.0.1
```

## `luckagent: command not found`

CLI 装在 `~/.local/bin/luckagent`，你的 PATH 里没有它。加进 shell 配置：

```bash
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc   # bash 用 ~/.bashrc
source ~/.zshrc
```

临时救急也可以直接跑 `~/luckagent/bin/luckagent …`。

## 开机自启（重启机器后进程没了）

PM2 需要注册系统级开机自启（macOS 上是 launchd，Linux 上是 systemd）：

```bash
pm2 startup          # 按它打印的提示执行一次（可能要 sudo）
luckagent start      # 起两个进程
pm2 save             # 固化当前进程列表（luckagent start/update 也会自动 save）
```

之后重启机器，PM2 会自动拉起 luckagent-bridge 与 luckagent-core。

## 机器人不回话/启动失败

按命中率排序自查：

1. **飞书应用没发布版本**——凭证有效、连接正常，但没发版对成员就不可用。去开放平台「版本管理与发布」补发。
2. **长连接事件没配好**——「事件与回调」里必须选「使用长连接接收事件」并订阅 `im.message.receive_v1`；注意**保存时桥接必须在线**（飞书会实时验证 WebSocket）。
3. **凭证错**——管理台「机器人管理 → 测试连接」实时验证 App ID/Secret。
4. **权限没开通**——至少要有 `im:message`、`im:message:readonly`、`im:resource`、`im:chat:readonly`，加完权限要重新发版。清单见[飞书应用配置](feishu-app-setup.md#第四步配置权限)。
5. **改了配置没重启**——`bots.json` 的任何增删改都需要 `luckagent restart` 生效，管理台会亮「配置已变更」提示。
6. **bots.json 语法错 / 工作目录不存在**——`luckagent doctor` 的 `bots_config` 检查项会指出来。
7. **没 @ 机器人**——默认群聊需要 @ 才响应（除非该 bot 配了 `groupNoMention: true`）；配了 `privateRequireMention: true` 的 bot 连私聊和两人群也要 @（不 @ 静默不回，飞书私聊输入 @ 能选到机器人；私聊里不 @ 发的链接/要求/文件不会丢，下一次 @ 时按飞书接口拉本轮消息一起带上，48 小时内有效；群聊同理但只拉 @ 的那个人自己发的）；配了 `groupOnly` 的 bot 私聊只理白名单。
8. **某个群一直不回、日志里 claude 启动即退出**——Claude Code 2.1.29x 起「Bypass Permissions mode」确认框的写法变了，v0.7.24 及更早会误选退出，之后该群每条消息都 `--resume` 失败（日志 `No conversation found`）。升级到 v0.7.25 以上即可（`luckagent update`），已卡住的群下一条消息会自动开新会话，不用 `/reset`。
9. **Claude 引擎认证**——`.env` 里配 `ANTHROPIC_API_KEY`，或设 `CLAUDE_EXECUTABLE_PATH` 指向一个已登录的 Claude Code CLI 复用订阅。

以上都对还不行，看日志找具体报错（下一条）。

## 日志在哪看

```bash
luckagent logs            # bridge 实时日志
luckagent logs --core     # core 实时日志
luckagent logs -n 200     # 先回放最近 200 行
```

文件位置：`<安装目录>/logs/{out,error,core-out,core-error}.log`。管理台「运行日志」页可在浏览器 tail bridge 的两个文件。

## 时间差了几个小时 / 「今天」的统计不对

所有时间按全局时区 `LUCKAGENT_TIMEZONE`（默认 `Asia/Shanghai`）计算，与本机系统时区无关。先跑 `luckagent doctor`，看 `app_timezone` 一项显示的时区对不对：

- **时区不对**：在 `.env` 里设 `LUCKAGENT_TIMEZONE=Asia/Shanghai`（IANA 名称，不要写 `GMT+8`、`UTC+8` 或 `+08:00`——这些写法会被拒绝并回退到 `Asia/Shanghai`），再执行 `luckagent restart --all`；
- **只有日志行开头的时间不对**：这个时间由 pm2 守护进程按它自己的时区生成。开机自启（launchd）或在普通终端里直接敲 `pm2 ls` 拉起的守护进程会落在本机时区。`luckagent doctor` 的 `pm2_daemon_timezone` 一项会报出来；`luckagent start` / `restart --all` / `update` 检测到不一致会自动重启守护进程（先 `pm2 save` 再 `resurrect`，其他 pm2 应用一并恢复；会中断正在运行的 bot 会话），并把 `TZ` 写进 pm2 的 launchd 开机配置，下次开机就是对的。单独 `restart`（只重启 bridge 或 core）只提示不处理；
- **管理台时间不对**：管理台按服务器的全局时区显示，不跟浏览器所在时区，页头会注明当前时区。升级后刷新已打开的页面。

## 管理台打不开或登录失败

| 症状 | 原因与处置 |
| --- | --- |
| 连不上 / 拒绝连接 | 桥接没在跑：`luckagent status` 看进程，`luckagent start` 拉起 |
| 打开了但登录报 401 | 口令错：登录用的是 `.env` 里的 `API_SECRET` 原文 |
| 一直 429 | 触发限流：鉴权连续失败超过 10 次会锁定约 1 分钟，稍等重试（别用脚本爆破自己）。本机请求按所用凭证分别计数，只有用错密钥的那个客户端被锁——检查它的 `.env` / token 是否过期；点重启后 30 秒内再点也会 429，属防抖 |
| 本机能开、远程打不开 | 默认只绑 `127.0.0.1`，这是特性不是 bug。远程访问用 `tailscale serve --bg 9100` 或 `ssh -L 9100:127.0.0.1:9100 you@server` 端口转发（见[远程访问](admin-console.md#远程访问)）；真要暴露公网请读[安全说明](admin-console.md#安全说明) |
| 页面开了但数据全空 | 浏览器里存的口令过期/错误，登出重登；或看 `/api/health` 是否正常 |

## npm 装依赖报 EACCES（缓存被 sudo 污染）

曾经用 `sudo npm …` 跑过命令的机器，`~/.npm` 缓存里会留下 root 属主的文件，之后普通用户 `npm install` 报 `EACCES: permission denied`。修复：

```bash
sudo chown -R "$(whoami)" ~/.npm
```

然后重跑 `npm install`（或 `luckagent update`）。原则：**不要用 sudo 跑 npm/安装脚本**，Luckagent 全套都装在用户目录，不需要 root。

## 卡片显示「启动任务失败」

回合在真正开始前就失败了，卡片会写明原因（v0.7.15 起；更早的版本卡片会一直停在「思考中」）。常见原因：

- **`PTY backend requires the claude CLI binary…` / `claude CLI resolved to … but it is missing`**：Claude 引擎的 PTY 后端找不到 `claude` CLI。PM2 的 PATH 可能和终端不同——在终端跑 `which claude`，把结果写进 `.env` 的 `CLAUDE_EXECUTABLE_PATH`，然后 `luckagent restart`。只用 DeepSeek / MiniMax 的机器不需要 CLI。
- **`turn … is in flight`**：同一个群上一轮还没收尾就来了新一轮。桥接会先等最多 10 秒；仍然出现说明上一轮卡住了，发 `/stop` 或 `/reset` 后重试。

其他报错原样出现在卡片里，结合 `logs/error.log` 排查。

## 卡片空白（任务跑了，卡片里没有内容）

多半是 bot 的工作目录路径含 `.`、空格、`_`、`~` 或中文。Claude Code 会把这些字符都换成 `-` 来命名会话目录，v0.7.17 之前桥接只换了 `/`，于是盯着一个不存在的会话文件。`luckagent update` 升级到 v0.7.17 及以后即可，无需迁移数据。

**PTY 后端（本机 Claude 登录）的 bot 每轮都回空**：如果 pm2 是在某个 Claude Code 会话里启动的（比如在 Claude Code 里跑过 `pm2 start` / `luckagent start`），桥接进程会一直带着那个会话的 `CLAUDE_CODE_SESSION_ID`、`CLAUDE_CODE_CHILD_*` 等环境变量，之后 `restart` 也会沿用。v0.7.39 之前，PTY 起的 `claude` 会因此把自己当成那个（早已结束的）会话的子会话，不在 `~/.claude/projects/<工作目录>/` 写会话文件，桥接读不到回复。确认方法：

```bash
pm2 env 0 | grep -E '^CLAUDE_CODE_(SESSION_ID|CHILD)'   # 有输出就是这个原因
```

`luckagent update` 升级到 v0.7.39 及以后即可。想顺手清掉残留变量，在普通终端（不要在 Claude Code 里）执行 `pm2 restart luckagent-bridge --update-env`。走 SDK 后端的 bot（DeepSeek 等）不受影响。

## 生图失败 / bot 说没有生图能力

```bash
luckagent doctor
```

看 `image_gen` 一项：

- **Codex 未安装 / 未登录**：有 ChatGPT 订阅的话在这台 Mac 上执行 `npm i -g @openai/codex` 和 `codex login`（本机所有 bot 共用这一个登录），管理台「系统配置」点「重新检测」确认；
- **没有订阅**：在 `.env` 填火山方舟的 `ARK_API_KEY`，并在方舟控制台「开通管理」开通 Doubao-Seedream 模型，然后 `luckagent restart`；
- **升级前只配了 `OPENAI_IMAGE_API_KEY`**：v0.7.13 起不再使用，按上面两条之一重新配置；
- **后端被固定在不想要的那个**：`.env` 的 `IMAGE_GEN_PROVIDER` 改成 `codex` / `seedream`，或删掉这行走自动判定，也可以在管理台「系统配置 → 默认设置」里改；改完都要重启桥接。
- **撞了 ChatGPT 订阅额度**：配了火山 key 时会自动改用 Seedream 重出；没配就等额度窗口重置。

## 视频生成失败 / bot 说视频未开通

```bash
luckagent doctor
```

看 `video_gen` 一项：

- **「视频生成未开通」**：缺火山方舟 key。在管理台「系统配置 → 默认设置 → 视频生成」填写（或 `.env` 写 `ARK_API_KEY`），保存后确认重启；并在方舟控制台「开通管理」开通 Doubao-Seedance 模型。
- **`HTTP 401/403`**：key 无效，或账号没开通 Seedance。
- **参考群里发的视频 / 音频时失败**：本地素材要先传到 TOS。没配 TOS 时脚本在提交前就报错，不会扣费；配了还失败就在管理台点「测试 TOS」，按提示检查密钥、桶名、地域和桶权限（需要上传、读取、删除三项）。
- **TOS 桶里留了 `seedance-refs/` 下的文件**：正常情况下素材在任务结束后自动删除；轮询超时（任务可能还在跑）或加了 `--keep-refs` 时会保留，可在控制台手动清理。

## 网站抓取 / 浏览器自动化失败

```bash
luckagent doctor
```

看 `opencli` 一项：

- **`opencli_missing`**：没装 opencli。执行 `npm i -g @jackwener/opencli`，再重跑 `bash install.sh`（或 `luckagent update`）启用技能。
- **`chrome_missing`**：装了 opencli 但本机没有 Google Chrome。装好 Chrome，登录 bot 要访问的网站。
- **命令卡住或报浏览器连接失败**：在终端跑 `opencli doctor` 检查浏览器桥接，必要时 `opencli daemon restart`。
- **偶发 `Navigation rejected.`**：Chrome 扩展过旧。opencli 2.0 不会拒绝旧扩展，但建议升到 1.0.26：从 jackwener/OpenCLI 的 releases 下载 ZIP，在 `chrome://extensions` 里加载，再 `opencli daemon restart`、`opencli doctor` 确认（v0.7.29 起 `luckagent update` 升级 opencli 后会自动检查并提示）。
- **小红书搜索报 `search_input_not_available`**：opencli 2.0.2 的已知问题（上游 jackwener/OpenCLI#2673）。内置技能里写了绕行办法：直接打开搜索结果页再读笔记卡片，上游修好后会移除。
- **需要登录的站点报错**：登录要人来做——在这台 Mac 的 Chrome 里登录对应网站（或按 `opencli <站点> login` 的提示操作），bot 不会替你输入账号密码。

## `luckagent update` 失败

- `git pull --ff-only` 拒绝合并：本地改过源码导致无法快进。先 `git stash`（或提交到自己的分支）再 update；
- 报「不是 git 检出（无 .git，无法 git pull）」：一行命令在无 git 的新机器上用的是 tarball 下载。v0.7.22 起 update 会自动转成 git 检出；报这句说明 CLI 还是旧版，手动转一次（`.env`、`bots.json` 等不受影响）再 `luckagent update`：

```bash
cd ~/luckagent && git init -q && git remote add origin https://github.com/haoyan-yam/luckagent.git && git fetch --depth 1 origin main && git checkout -f -B main FETCH_HEAD && git branch -u origin/main
```

- 报「转换失败」：多为连不上 GitHub，开梯子的虚拟网卡（TUN）模式后重跑 `luckagent update`（`luckagent netcheck` 可先测网络）；半截的 `.git` 已自动清掉。
- 报「本机也还没有可用的 git」：还没装 Xcode 命令行工具。`xcode-select --install` 装好后再 update，或按提示用 tarball 覆盖后重跑 `bash install.sh`。

## 做 PPT / Excel / PDF 时报缺包，或找不到 soffice / ffmpeg

bot 产出办公文件依赖安装脚本装的**办公与媒体工具链**（`~/.luckagent/venv` 里的 python-pptx / openpyxl / Pillow / pandas / PyMuPDF 等，以及 LibreOffice、ffmpeg、poppler、Noto CJK 字体）。先看：

```bash
luckagent doctor
```

`office_media_toolchain` 一项会列出缺什么。处置：

- **缺项**：重跑 `cd ~/luckagent && bash install.sh`（幂等，只装缺的）；`luckagent update` 只同步 Python 包，不装 brew 侧的东西；
- **v0.7.9 之前装的老机器**：工具链从未装过，同样重跑一次 `install.sh`；
- **venv 损坏**（多半是 `brew upgrade` 换了 Python 小版本后 `ModuleNotFoundError` 或 `python: bad interpreter`）：`install.sh` 会检测到并自动重建；
- **bot 会话里 `python3` 仍是系统 Python**：PM2 进程还带着旧 PATH。`pm2 restart <进程名>` 与管理台的「重启」按钮都**沿用首次启动时的 env**，不会重读 `ecosystem.config.cjs`（pm2 7 实测）；执行 `luckagent restart`（v0.7.10 起改为从配置文件重启，会重新求值 PATH），或重跑 `bash install.sh`。

## 发给 bot 的文件它说没收到

- **文字和文件一起发、或引用一条带文件的消息**：v0.7.25 及更早只取文字，附件被丢掉；升级到 v0.7.26 以上会一并下载到 `inputs/`。
- **引用 bot 自己发过的文件**：飞书发文件时会给文件换新 key，v0.7.26 起先找发送 bot 的 `outputs/` 里同名同大小的留档，找不到再按消息里实际的 key 从飞书下载。
- **以前发过、现在 bot 说找不到**：可能已被「清理归档」移到外置硬盘，见下一条。

## bot 说找不到以前的文件

开启「清理归档」后，长期没动的大文件会被移出本机（规则见[管理台使用手册](admin-console.md#清理归档)）。找回：

1. **管理台**：「清理归档 → 执行记录」点开对应那次，搜文件路径，点「恢复」（从硬盘恢复需要接着 NAS，会校验 SHA-1，不覆盖已有文件）。
2. **按清单手动拷**：`~/.luckagent/housekeeping/归档总清单.tsv` 第 5 列是原路径、第 6 列是硬盘位置，`cp` 回去即可。
3. **硬盘不在手边**：飞书收到的附件查 `inputs/.feishu-index.tsv`、发过群的成品查 `outputs/.feishu-index.tsv`，用 message_id 和 key 重新下载：`lark-cli im +messages-resources-download --profile <bot> --as bot --message-id <om_…> --file-key <key> --type <file|image> --output <原路径>`。

**让某个文件永远不被移走**：把它的路径写进 bot 的 `ref-` / `spec-` 类记忆、项目 `CLAUDE.md` 或项目技能里——清理时会自动跳过，执行记录里标「受保护」。

## 磁盘快满了

先看是什么在涨：

```bash
df -h /System/Volumes/Data
du -xhd1 ~ | sort -hr | head
```

- **`~/.codex` 很大**（v0.7.29 及更早）：生图每次都会把带图片的会话写进 `~/.codex/sessions` 和 `thread_history_1.sqlite`。升级到 v0.7.30 后不再写；旧记录可以清——会话文件里 `"originator":"codex_exec"` 的都是生图留下的，可以删，`codex-tui` 是你手动开的 Codex 会话，按需保留；删 `thread_history_1.sqlite` 前先 `codex app-server daemon stop`，删完再 `start`。
- **`~/projects` 很大**：用管理台「清理归档」——先填归档目录、点「预览全部」看会处理哪些，再「立即执行」或打开定时；建议同时开「异常提醒」，可用空间低于提醒线时私聊或发群提醒。
- **清理后空间没变**：「移到回收站」的文件要等保留期满（默认 7 天，设置里「回收站保留」）被彻底删除后才释放，急用可以手动删掉 `~/.luckagent/housekeeping/回收站/` 里的旧批次（删了就不能在管理台恢复）。
- **归档规则被跳过**：归档目录所在的硬盘没接上（执行记录和异常提醒都会写明）。

## bot 好像忘了以前记住的事

先在管理台「记忆」页看这个 bot 的**索引占用**。bot 每次会话开始只加载记忆索引 `MEMORY.md` 的前 **200 行 / 25,000 字符**（Claude Code 的硬上限），超出部分 bot 看不到，记忆文件本身还在，只是不会被想起。

- **占用超过 70%（标黄）或已超限（标红）**：精简索引——每条记忆在索引里只留一句话指针，细节写进记忆文件本身。「明细」里筛「索引行过长」能找出超过 150 字的行；
- **记忆在、索引里没有**：「明细」里筛「未入索引」。会话开头自动加载的只有索引，不在索引里的记忆只有 bot 主动去查时才可能用上，需要的话补进 `MEMORY.md`；
- **想确认 bot 到底记没记过某件事**：「明细」搜索框会全文检索所有 bot 的记忆正文。
- **记忆在、bot 却从来不读**：看「召回」列（v0.7.27 起）——「从未召回」或 30 天未召回的记忆多半是钩子写得不具体、或与别的记忆重复，改写钩子或合并。

## bot 说「记忆库不可外发」/ 命令被拦下

这是记忆库出站闸门（[设计笔记 U](design-notes.md)）在 Bash 调用前拦下了一条命令：判断为把本地记忆或会话记录拷贝、打包、重定向到记忆目录以外，或经 lark-cli / 网络工具 / 共享记忆库外传。读记忆、往记忆里写、同一条命令里另一段读记忆都不拦。

每次拦截的完整命令写在 `<安装目录>/logs/memory-guard-denials.jsonl`，一行一条，含时间、bot、chatId、工作目录和命中的规则 `rule`：

```bash
tail -n 20 logs/memory-guard-denials.jsonl
```

| `rule` | 含义 | 处置 |
|---|---|---|
| `copy-out` / `archive` / `tee-out` / `find-exec` / `xargs` | 记忆作为源被拷贝、打包或交给外传工具 | 按设计拦截。确实要迁移记忆，请由管理员在主机上操作 |
| `lark-arg` / `lark-pipe` / `net-arg` / `net-pipe` / `central-write` | 记忆内容进入 lark-cli、curl 等工具的参数或管道，或写进共享记忆库 | 按设计拦截 |
| `archive-upload` | lark-cli 直传压缩包 | 把文件放进本轮的发送目录，由桥接检查后发送 |
| `redirect-out` / `script-api` | 记忆内容被写到记忆目录以外，或交给带打包 / 上传 API 的脚本 | 多数是 bot 在整理自己的数据：让它把结果写回记忆目录，或拆成两条命令 |
| `legacy-fallback` | 命令写法太复杂、无法解析，按旧规则保守拦截 | 让 bot 把命令拆简单一点 |

如果你认为某条是误拦，把这一行日志附在 issue 里反馈。被拦的命令不会执行，所以不会出现只执行了一半的情况。

## 还没解决？

- 翻[设计笔记](design-notes.md)确认你遇到的是不是「特性」（比如发送暂存目录里文件消失＝已发送成功）；
- 带着 `luckagent doctor --json` 的输出与 `logs/error.log` 的相关片段提 issue。
