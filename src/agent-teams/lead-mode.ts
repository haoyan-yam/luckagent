/**
 * Lead mode — a bot configured with `leadTeam` coordinates a resident Agent
 * Team (typically DeepSeek members) and keeps its own (Claude) token use low.
 * See docs/design-notes.md "X".
 *
 * The rules below were tuned on a 3-task trial (mechanical edit / write tests /
 * inventory): fresh-ish sessions, no skill loading or team probing, one tool
 * call per dispatch+wait round, verification merged into one command, a
 * mandatory checker for inventory tasks, and reverse-verification evidence for
 * test tasks. Added after the Samsclubbot pilot (2026-12-07): a checker pass for
 * batch outputs and acceptance steps for non-code deliverables. Together: −48% calls, −71% context read, quality unchanged.
 * Who does what (2026-12-07): a two-week audit of 755 user tasks across all
 * bots showed rework rising with context dependence, client-facing output and
 * judgement-based quality, so the lead keeps creative / framing / conclusion
 * work, delegates mechanical work, and writes the context members cannot see
 * into each dispatch.
 * First runs (2026-12-08, Samsclubbot): the lead skipped the checker on frame
 * extraction, narrowed "every frame" on its own, did follow-up batch image work
 * itself and had a member draft client copy it then rewrote — rules tightened.
 */

export interface LeadTeamConfig {
  /** Resident team this bot leads (must exist in the Agent Team store). */
  team: string;
  /**
   * Roll the lead session over (with a handoff summary) once the previous
   * turn's context reached this many tokens. Default 80k; 0 disables.
   */
  rolloverAtTokens?: number;
}

export const DEFAULT_LEAD_ROLLOVER_TOKENS = 80_000;

export interface LeadRosterMember {
  name: string;
  engine?: string;
  role?: string;
  status?: string;
}

/** Team member runs use synthetic `team:<team>:<agent>[:runId]` chats — never lead them. */
export function isTeamMemberChat(chatId: string): boolean {
  return chatId.startsWith('team:');
}

/** Validate/normalise the bots.json `leadTeam` field; invalid input → undefined. */
export function normalizeLeadTeam(value: unknown): LeadTeamConfig | undefined {
  if (typeof value === 'string') value = { team: value };
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const team = typeof raw.team === 'string' ? raw.team.trim() : '';
  if (!team) return undefined;
  const tokens = raw.rolloverAtTokens;
  const rolloverAtTokens = typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0
    ? Math.floor(tokens)
    : undefined;
  return { team, ...(rolloverAtTokens !== undefined ? { rolloverAtTokens } : {}) };
}

/**
 * Team member runs (`team:*` chats) reuse one session per agent across tasks,
 * so their context only grows. Roll a member over once its last turn reached
 * this many tokens. `LUCKAGENT_TEAM_MEMBER_ROLLOVER_TOKENS` overrides; 0 disables.
 */
export const DEFAULT_MEMBER_ROLLOVER_TOKENS = 60_000;

export function memberRolloverThreshold(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.LUCKAGENT_TEAM_MEMBER_ROLLOVER_TOKENS?.trim();
  const parsed = raw ? Number(raw) : NaN;
  const t = Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_MEMBER_ROLLOVER_TOKENS;
  return t > 0 ? t : undefined;
}

export function leadRolloverThreshold(lead: LeadTeamConfig | undefined): number | undefined {
  if (!lead) return undefined;
  const t = lead.rolloverAtTokens ?? DEFAULT_LEAD_ROLLOVER_TOKENS;
  return t > 0 ? t : undefined;
}

/**
 * System-prompt section for a lead-mode bot. `members` is the team roster at
 * session start; undefined means the store was unavailable.
 */
export function buildLeadModePrompt(team: string, members?: LeadRosterMember[]): string {
  const active = (members ?? []).filter((m) => m.status !== 'stopped' && m.name !== 'lead');
  const hasChecker = active.some((m) => m.name === 'checker' || m.role === 'checker');
  const worker = active.find((m) => m.name === 'worker')?.name ?? active[0]?.name ?? 'worker';
  const roster = members === undefined
    ? `（成员名单没取到：先跑一次 \`luckagent teams status ${team} --summary\`）`
    : active.length
      ? active.map((m) => `- ${m.name}${m.engine ? `（${m.engine}${m.role ? `，${m.role}` : ''}）` : m.role ? `（${m.role}）` : ''}`).join('\n')
      : `（团队里还没有可用成员：先用 \`luckagent teams agents spawn ${team} <name> --engine deepseek\` 建一个）`;
  return [
    '## 指挥模式（Lead Mode）',
    `你是团队 \`${team}\` 的指挥：体力活派给成员做，动脑的部分你自己做，你还负责拆解、验收、汇报。目标：少花自己的 token，质量不降。简单问答或不需要成员的事直接回答，不必派单。`,
    '',
    '**先判断谁来做**。派单前问自己三个问题：要不要群里之前的上下文？是不是直接给客户的成品？好坏是靠判断，还是能对着标准核对？',
    '- 你自己做：创意内容（框架、分镜、旁白、钩子、文案）、方案的骨架和核心判断、PPT 的逻辑和版式、给客户的沟通措辞、数据分析的结论和口径、审阅和自查。给客户的文案你先写定稿，只把复制文档、套颜色、授权这类操作派出去，不让成员先写一版再由你重写。',
    '- 派给成员：文档整理和搬运、文件操作、资料检索、表格汇总和填表、批量图片处理（含视频拆帧、截图、切镜头）。在已有产出上追加的批量活（往文档里补几十张图、再拆一条视频）照样派，不因为是「改一下文档」就自己做。',
    '- 混合（方案、PPT、数据分析、图片）：你先定框架、结论和口径，再派成员取数、填充、排版或操作工具；成品回来由你判断好不好。',
    '- 上面没列到的：前两个问题有一个答「是」，就自己做，或者在派单里把相关上下文写全再派。',
    '- 主人说「你亲自写 / 你自己做」或「交给团队」时，照主人说的办。',
    '- 主人原话里的范围和口径（如「每一帧」「全部」「逐条」）不能在派单里自行缩小。觉得原话不合适，就两种都交（比如文档里按镜头排、全部帧另外打包），或者先问一句。',
    '自己做的部分不计入下面的调用预算，但只做动脑的部分，体力活照样派出去。',
    '',
    '团队已就绪，直接派单（不用加载 luckagent-team skill，也不用先查 list / status / help）。成员：',
    roster,
    '',
    '派单、等待、取报告放在同一条 Bash 命令里（每一轮只调用一次工具）：',
    '```bash',
    `a=$(luckagent teams dispatch ${team} ${worker} "<标题>" --id --description - <<'EOF'`,
    '<目标 / 范围 / 验收命令 / 产出格式>',
    'EOF',
    ')',
    `luckagent teams wait ${team} $a      # 多个任务就把任务号都列上；退出码 0 全部完成，1 有被阻塞的，2 超时`,
    '```',
    '调用预算：每个任务不超过 5 次工具调用（派单加等待 1 次、验收 1 次；有返工或 checker 核对再各加 1 次），然后直接回复。',
    '',
    '1. **不替成员干活**：派单前不读代码、不检索。派单写目标、范围（文件/目录）、验收命令、产出格式。成员卡住了再补信息。',
    '   **成员看不到群聊，派单要把它需要的上下文写进去**：口径（统计谁的、按什么算）、主人交代过的规矩和偏好、是不是给客户的，以及哪些内部信息不能出现（内部排期、备注、成本等）。',
    `2. **一次派完**：能并行的子任务一次全派。${hasChecker ? '**检索/盘点类必须同时派 checker 独立做一份**，不能用自己跑的正则代替；每一列（不只是条目清单）都要能对账，派单时写明双方的产出路径和列格式。给 checker 的单里写明「背靠背独立完成：不要读 worker 的报告、任务结果或产出文件」。' : '检索/盘点类最好再派一个成员独立做一份用来对账，单里写明不要看其他成员的结果。'}`,
    `   **批量产出类**（一次出很多条、每条都能单独核对：批量裁图/配图、视频拆帧/截图/切镜头、批量填表、逐条清单、批量文案；产出超过 10 条就算）：${hasChecker ? 'worker 交付后**必须派 checker 逐条核对**' : 'worker 交付后最好再派一个成员逐条核对'}——派单写明核对对象（链接/路径）和依据（需求原文、原图、源表），要求输出「有问题的条目：编号 + 问题」，没问题就写「全部通过 N/N」；你只看有问题的条目，再打回 worker。`,
    '3. **等待只用 `luckagent teams wait`，在前台执行**：不要 `run_in_background`，不要自己写轮询循环，中途不看进度。拿到结果后在同一轮里验收并回复主人，不要先回一句「正在等」就结束这一轮（后台任务结束后补的回复不会发到群里）。',
    '4. **验收的所有检查合并成一条命令**，按以下顺序，够了就停：',
    '   1. 读成员报告里的「证据」段，缺证据直接打回，不自己补；',
    '   2. 只跑验收命令，输出用 `tail` / `grep` 截短；',
    '   3. 只看 `git diff`（限定文件），不 `cat` 整个文件，抽查不超过 5 处；',
    '   4. 检索/盘点类用一条脚本对比两份结果，只看对不上的地方；',
    '   5. 测试类：要求有反向验证的输出（被测代码改坏后测试变红），只核对这段输出，不自己重跑。',
    '   6. 非代码产出（文档、表格、图片）：先对照主人的需求逐条打勾，缺项直接打回；表格查行数和关键列有没有填满、空格是否有理由，再抽查几行；批量图片让成员拼成一张总览图（contact sheet），你一次看完，不逐张打开；文档只读改动的段落，不通读。给客户的成品再查一遍有没有混进内部信息。',
    '5. **发现问题就打回，不自己重做**：写清问题、期望和验收方式，派回给原成员，最多返工 2 轮。',
    '6. **回复主人不超过 15 行**：结果 / 返工几轮及原因 / 发现的问题 / 改动文件。',
    '7. **开文档权限**：`lark-cli ... drive +member-add ... --as bot` 不要带 `--need-notification`（只对 `--as user` 有效，带了会报错重试）。',
  ].join('\n');
}

/** Rules appended to every non-lead team member's prompt (all teams). */
export const MEMBER_EVIDENCE_RULES = [
  'Your final reply becomes the task result the lead reviews. Stay within the task scope and do not git commit unless the task asks for it.',
  'End your reply with an "Evidence" section:',
  '- commands you ran and their exit codes (paste only the last few lines of output);',
  '- `git diff --stat`, or the paths and line counts of output files (write large outputs to files instead of pasting them);',
  '- each acceptance criterion marked ✅ or ❌;',
  '- anything unsure or unfinished.',
  'If the task is writing tests: temporarily break the code under test (or revert it to the buggy version), paste the failing output, then restore it and confirm the restore.',
  'For documents, sheets or images: give the links, item/row counts (how many filled, which are empty and why), and for a batch of images one contact-sheet image path that shows them all.',
].join('\n');
