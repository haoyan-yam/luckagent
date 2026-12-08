import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LEAD_ROLLOVER_TOKENS,
  MEMBER_EVIDENCE_RULES,
  buildLeadModePrompt,
  isTeamMemberChat,
  leadRolloverThreshold,
  memberRolloverThreshold,
  normalizeLeadTeam,
} from '../src/agent-teams/lead-mode.js';

describe('normalizeLeadTeam', () => {
  it('accepts an object or a bare team name', () => {
    expect(normalizeLeadTeam({ team: ' ds-v2 ' })).toEqual({ team: 'ds-v2' });
    expect(normalizeLeadTeam('ds-v2')).toEqual({ team: 'ds-v2' });
    expect(normalizeLeadTeam({ team: 'ds', rolloverAtTokens: 60000.9 })).toEqual({ team: 'ds', rolloverAtTokens: 60000 });
    expect(normalizeLeadTeam({ team: 'ds', rolloverAtTokens: 0 })).toEqual({ team: 'ds', rolloverAtTokens: 0 });
  });

  it('drops invalid input', () => {
    for (const v of [undefined, null, '', '  ', 42, {}, { team: '' }, { team: 3 }]) {
      expect(normalizeLeadTeam(v)).toBeUndefined();
    }
    expect(normalizeLeadTeam({ team: 'ds', rolloverAtTokens: -1 })).toEqual({ team: 'ds' });
    expect(normalizeLeadTeam({ team: 'ds', rolloverAtTokens: 'big' })).toEqual({ team: 'ds' });
  });
});

describe('leadRolloverThreshold', () => {
  it('defaults to 80k, honours overrides, 0 disables, no lead → undefined', () => {
    expect(leadRolloverThreshold(undefined)).toBeUndefined();
    expect(leadRolloverThreshold({ team: 'ds' })).toBe(DEFAULT_LEAD_ROLLOVER_TOKENS);
    expect(DEFAULT_LEAD_ROLLOVER_TOKENS).toBe(80_000);
    expect(leadRolloverThreshold({ team: 'ds', rolloverAtTokens: 50_000 })).toBe(50_000);
    expect(leadRolloverThreshold({ team: 'ds', rolloverAtTokens: 0 })).toBeUndefined();
  });
});

describe('isTeamMemberChat', () => {
  it('matches only synthetic team chats', () => {
    expect(isTeamMemberChat('team:ds-v2:worker')).toBe(true);
    expect(isTeamMemberChat('team:ds-v2:worker:run-1')).toBe(true);
    expect(isTeamMemberChat('oc_241d70a771cf6a09819312fdc0f895f4')).toBe(false);
    expect(isTeamMemberChat('lead:ds-v3:A')).toBe(false);
  });
});

describe('buildLeadModePrompt', () => {
  const roster = [
    { name: 'worker', engine: 'deepseek', role: 'executor', status: 'idle' },
    { name: 'checker', engine: 'deepseek', role: 'checker', status: 'idle' },
    { name: 'old', engine: 'deepseek', status: 'stopped' },
  ];

  it('names the team and active members and uses the real CLI commands', () => {
    const p = buildLeadModePrompt('ds-v2', roster);
    expect(p).toContain('## 指挥模式');
    expect(p).toContain('团队 `ds-v2` 的指挥');
    expect(p).toContain('- worker（deepseek，executor）');
    expect(p).toContain('- checker（deepseek，checker）');
    expect(p).not.toContain('- old');
    expect(p).toContain(`luckagent teams dispatch ds-v2 worker "<标题>" --id --description - <<'EOF'`);
    expect(p).toContain('luckagent teams wait ds-v2 $a');
    expect(p).toContain('不用加载 luckagent-team skill');
    expect(p).toContain('不超过 5 次工具调用');
    expect(p).toContain('在前台执行');
    expect(p).toContain('不要 `run_in_background`');
    expect(p).toContain('不要先回一句「正在等」');
    expect(p).toContain('不要带 `--need-notification`');
  });

  it('makes the checker mandatory for inventory tasks only when the team has one', () => {
    expect(buildLeadModePrompt('ds-v2', roster)).toContain('检索/盘点类必须同时派 checker');
    expect(buildLeadModePrompt('ds-v2', roster)).toContain('不要读 worker 的报告、任务结果或产出文件');
    const noChecker = buildLeadModePrompt('ds-v2', [roster[0]]);
    expect(noChecker).not.toContain('必须同时派 checker');
    expect(noChecker).toContain('最好再派一个成员独立做一份');
    expect(noChecker).toContain('不要看其他成员的结果');
  });

  it('has checker review batch outputs item by item and gives non-code acceptance steps', () => {
    const p = buildLeadModePrompt('ds-v2', roster);
    expect(p).toContain('**批量产出类**');
    expect(p).toContain('必须派 checker 逐条核对');
    expect(p).toContain('有问题的条目：编号 + 问题');
    expect(p).toContain('非代码产出');
    expect(p).toContain('总览图（contact sheet）');
    expect(buildLeadModePrompt('ds-v2', [roster[0]])).toContain('最好再派一个成员逐条核对');
  });

  it('decides who does the work and writes hidden context into dispatches', () => {
    const p = buildLeadModePrompt('ds-v2', roster);
    expect(p).toContain('**先判断谁来做**');
    expect(p).toContain('是不是直接给客户的成品');
    expect(p).toContain('你自己做：创意内容');
    expect(p).toContain('派给成员：文档整理和搬运');
    expect(p).toContain('混合（方案、PPT、数据分析、图片）');
    expect(p).toContain('「你亲自写 / 你自己做」或「交给团队」');
    expect(p).toContain('成员看不到群聊');
    expect(p).toContain('口径（统计谁的、按什么算）');
    expect(p).toContain('有没有混进内部信息');
  });

  it('closes the gaps seen on the first Samsclubbot runs', () => {
    const p = buildLeadModePrompt('ds-v2', roster);
    expect(p).toContain('给客户的文案你先写定稿');
    expect(p).toContain('在已有产出上追加的批量活');
    expect(p).toContain('不能在派单里自行缩小');
    expect(p).toContain('视频拆帧/截图/切镜头');
    expect(p).toContain('产出超过 10 条就算');
  });

  it('falls back to the first member when there is no "worker"', () => {
    const p = buildLeadModePrompt('t', [{ name: 'coder', engine: 'deepseek' }]);
    expect(p).toContain('luckagent teams dispatch t coder "<标题>"');
  });

  it('tells the lead how to recover when the roster is unavailable or empty', () => {
    expect(buildLeadModePrompt('t')).toContain('luckagent teams status t --summary');
    expect(buildLeadModePrompt('t', [])).toContain('luckagent teams agents spawn t <name> --engine deepseek');
  });
});

describe('MEMBER_EVIDENCE_RULES', () => {
  it('asks for an evidence section and reverse verification for tests', () => {
    expect(MEMBER_EVIDENCE_RULES).toContain('"Evidence" section');
    expect(MEMBER_EVIDENCE_RULES).toContain('exit codes');
    expect(MEMBER_EVIDENCE_RULES).toContain('git diff --stat');
    expect(MEMBER_EVIDENCE_RULES).toContain('temporarily break the code under test');
  });
});

describe('memberRolloverThreshold', () => {
  it('defaults to 60k, honours the env override, 0 disables, junk falls back', () => {
    expect(memberRolloverThreshold({})).toBe(60_000);
    expect(memberRolloverThreshold({ LUCKAGENT_TEAM_MEMBER_ROLLOVER_TOKENS: '40000' })).toBe(40_000);
    expect(memberRolloverThreshold({ LUCKAGENT_TEAM_MEMBER_ROLLOVER_TOKENS: '0' })).toBeUndefined();
    expect(memberRolloverThreshold({ LUCKAGENT_TEAM_MEMBER_ROLLOVER_TOKENS: 'abc' })).toBe(60_000);
  });
});
