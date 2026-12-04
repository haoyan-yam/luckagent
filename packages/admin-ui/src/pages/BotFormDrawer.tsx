import { useEffect, useState } from 'react';
import {
  Alert,
  AutoComplete,
  Button,
  Collapse,
  Drawer,
  Form,
  Input,
  InputNumber,
  Select,
  Space,
  Switch,
  Typography,
  message,
} from 'antd';
import { useProjectsRoot } from '../hooks/useProjectsRoot';
import { api } from '../api/client';
import type { BotEntry, ModelConnectionsResponse } from '../api/types';
import MemberPicker from '../components/MemberPicker';

const MASK_PREFIX = '••••';
const DEFAULT_LEAD_ROLLOVER_TOKENS = 80_000;

/** Lead-mode team naming convention (must match the backend's leadTeamNameFor). */
const leadTeamNameFor = (botName: string) => `${botName.toLowerCase()}-team`;

/**
 * Create/edit form for one feishuBots entry.
 *
 * Secret-field contract (must match the backend):
 *  - On edit, secrets arrive masked ("••••1234"). Leaving the field untouched
 *    means "unchanged" — the key is REMOVED from the payload entirely (the
 *    server treats ''/null as "delete this key" and additionally strips any
 *    surviving mask, so a mask must never be sent as a value).
 *  - Typing a new value replaces the secret.
 */
export default function BotFormDrawer({
  open,
  editing,
  onClose,
  onSaved,
}: {
  open: boolean;
  editing: string | null; // bot name when editing, null when creating
  onClose: () => void;
  onSaved: () => void;
}) {
  const [connections, setConnections] = useState<ModelConnectionsResponse>();
  const [connectionError, setConnectionError] = useState('');
  const [initialConnectionChoice, setInitialConnectionChoice] = useState('inherit');
  const [legacyEngine, setLegacyEngine] = useState<string>();
  const [form] = Form.useForm();
  const [loading, setLoading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [leadInitiallyOn, setLeadInitiallyOn] = useState(false);
  const [teamNames, setTeamNames] = useState<string[]>([]);
  const projectsRoot = useProjectsRoot();

  useEffect(() => {
    if (!open) return;
    form.resetFields();
    form.setFieldValue('modelConnection', 'inherit');
    setInitialConnectionChoice('inherit');
    setLegacyEngine(undefined);
    setConnections(undefined);
    setConnectionError('');
    setLeadInitiallyOn(false);
    void api.get<ModelConnectionsResponse>('/admin/api/model-connections').then(setConnections).catch(e => setConnectionError(e.message));
    void api.get<{ teams: Array<{ name: string }> }>('/api/agent-teams')
      .then((r) => setTeamNames((r.teams || []).map((t) => t.name)))
      .catch(() => setTeamNames([]));
    if (editing) {
      void api.get<{ config: BotEntry; connectionChoice: string }>(`/api/bots/${encodeURIComponent(editing)}`).then((r) => {
        const cfg = r.config || {};
        const choice = r.connectionChoice || cfg.modelConnection || 'inherit';
        setInitialConnectionChoice(choice);
        setLegacyEngine(cfg.engine);
        const lead = cfg.leadTeam;
        const leadTeam = typeof lead === 'string' ? { team: lead } : lead;
        setLeadInitiallyOn(!!leadTeam?.team);
        const { leadTeam: _omit, ...rest } = cfg;
        form.setFieldsValue({
          ...rest,
          modelConnection: choice,
          groupOnlyAllowUsers: cfg.groupOnlyAllowUsers || [],
          leadEnabled: !!leadTeam?.team,
          leadTeamName: leadTeam?.team,
          leadRolloverAtTokens: leadTeam?.rolloverAtTokens,
        });
      }).catch(e => message.error(e.message));
    }
  }, [open, editing, form]);

  const isMasked = (v: unknown) => typeof v === 'string' && v.startsWith(MASK_PREFIX);

  // Non-secret top-level fields that may be CLEARED from the edit form.
  // In edit mode an empty value is sent as '' — the server's updateBot treats
  // '' as "delete this key", so clearing the whitelist / model override etc.
  // actually removes it from bots.json instead of being ignored.
  const CLEARABLE = [
    'description', 'model', 'maxTurns', 'maxBudgetUsd', 'budgetLimitDaily',
    'maxConcurrentTasks', 'downloadsDir', 'ttsVoice', 'groupOnlyAllowUsers',
  ];

  const isEmpty = (v: unknown) =>
    v === '' || v === undefined || v === null || (Array.isArray(v) && v.length === 0);

  const buildPayload = (formValues: Record<string, unknown>): Record<string, unknown> => {
    const { leadEnabled, leadTeamName, leadRolloverAtTokens, ...values } = formValues;
    const payload: Record<string, unknown> = { ...values };
    if (Array.isArray(payload.groupOnlyAllowUsers)) {
      payload.groupOnlyAllowUsers = (payload.groupOnlyAllowUsers as string[])
        .map((s) => s.trim())
        .filter(Boolean);
    }
    // Never send masked/unchanged secrets or empty strings.
    const scrub = (obj: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(obj)) {
        if (isMasked(v)) delete obj[k];
        else if (isEmpty(v)) delete obj[k];
        else if (v && typeof v === 'object' && !Array.isArray(v)) {
          scrub(v as Record<string, unknown>);
          if (Object.keys(v as object).length === 0) delete obj[k];
        }
      }
    };
    // Edit mode: record which clearable fields the user emptied BEFORE scrub
    // removes them, then re-add them as explicit '' delete-markers.
    const cleared = editing ? CLEARABLE.filter((k) => k in values && isEmpty(values[k])) : [];
    scrub(payload);
    for (const k of cleared) payload[k] = '';
    // Lead mode (set AFTER scrub: an empty team name must still mean "use the
    // <bot>-team convention", not vanish). '' = turn it off.
    if (leadEnabled) {
      const team = typeof leadTeamName === 'string' ? leadTeamName.trim() : '';
      payload.leadTeam = {
        ...(team ? { team } : {}),
        ...(typeof leadRolloverAtTokens === 'number' ? { rolloverAtTokens: leadRolloverAtTokens } : {}),
      };
    } else if (editing && leadInitiallyOn) {
      payload.leadTeam = '';
    }
    return payload;
  };

  const onSubmit = async () => {
    const values = await form.validateFields();
    const payload = buildPayload(values);
    if (editing && payload.modelConnection === initialConnectionChoice) delete payload.modelConnection;
    if (legacyCompatModel) delete payload.model;
    setLoading(true);
    try {
      let createdTeam: string | undefined;
      if (editing) {
        const r = await api.put<{ createdTeam?: string }>(`/api/bots/${encodeURIComponent(editing)}`, payload);
        createdTeam = r?.createdTeam;
        message.success('已保存，重启桥接后生效');
      } else {
        const r = await api.post<{ skillsWarning?: string; createdTeam?: string }>('/api/bots', { ...payload, platform: 'feishu', installSkills: true });
        if (r.skillsWarning) message.warning(r.skillsWarning, 8);
        createdTeam = r.createdTeam;
        message.success('机器人已创建（含工作目录/技能/模板），重启桥接后生效');
      }
      if (createdTeam) message.info(`已创建团队 ${createdTeam}（成员 worker、checker，DeepSeek）`, 6);
      onSaved();
      onClose();
    } catch (err: any) {
      message.error(err?.message || '保存失败');
    } finally {
      setLoading(false);
    }
  };

  const onTest = async () => {
    const appId = form.getFieldValue('feishuAppId');
    const appSecret = form.getFieldValue('feishuAppSecret');
    setTesting(true);
    try {
      const body =
        isMasked(appSecret) || !appSecret
          ? { botName: editing }
          : { appId, appSecret };
      const r = await api.post<{ ok: boolean; msg: string; feishuCode: number | null }>(
        '/admin/api/feishu/test-connection',
        body,
      );
      if (r.ok) message.success('凭证有效 ✓');
      else message.error(`验证失败：${r.msg}（code ${r.feishuCode ?? 'n/a'}）`);
    } catch (err: any) {
      message.error(err?.message || '测试失败');
    } finally {
      setTesting(false);
    }
  };

  const connectionChoice = Form.useWatch('modelConnection', form);
  const legacySelection = connectionChoice === 'legacy' || (connectionChoice === 'inherit' && connections?.defaultConnection === 'legacy');
  const legacyCompatModel = legacySelection && (legacyEngine || connections?.legacyDefaultEngine || 'claude') !== 'claude';
  const botName = Form.useWatch('name', form);
  const leadEnabled = Form.useWatch('leadEnabled', form);
  const leadTeamName = Form.useWatch('leadTeamName', form);
  const conventionTeam = leadTeamNameFor(String(editing || botName || '<名称>'));
  const effectiveLeadTeam = (typeof leadTeamName === 'string' && leadTeamName.trim()) || conventionTeam;
  const selectedConnection = connections?.connections.find((c) => c.id === connectionChoice);
  const leadOnNonClaude = !!leadEnabled && (
    (selectedConnection && (selectedConnection.provider ?? selectedConnection.displayProvider) === 'deepseek')
    || (connectionChoice === 'inherit' && connections?.connections.find((c) => c.id === connections.defaultConnection)?.provider === 'deepseek')
  );

  return (
    <Drawer
      title={editing ? `编辑机器人：${editing}` : '新建机器人'}
      width={520}
      open={open}
      onClose={onClose}
      extra={
        <Space>
          <Button onClick={onTest} loading={testing}>
            测试连接
          </Button>
          <Button type="primary" onClick={onSubmit} loading={loading}>
            保存
          </Button>
        </Space>
      }
    >
      <Form form={form} layout="vertical" initialValues={{}}>
        <Form.Item
          name="name"
          label="名称"
          rules={[{ required: true, message: '必填' }, { pattern: /^[\w-]+$/, message: '仅限字母/数字/下划线/连字符' }]}
        >
          <Input disabled={!!editing} placeholder="my-bot" />
        </Form.Item>
        <Form.Item name="description" label="描述">
          <Input placeholder="这个 bot 是做什么的" />
        </Form.Item>
        <Form.Item
          name="feishuAppId"
          label="飞书 App ID"
          rules={editing ? [] : [{ required: true, message: '必填' }]}
        >
          <Input placeholder="cli_xxxxxxxxxxxxxxxx" />
        </Form.Item>
        <Form.Item
          name="feishuAppSecret"
          label={
            <span>
              飞书 App Secret{' '}
              {editing && <Typography.Text type="secondary">（留空 = 不修改）</Typography.Text>}
            </span>
          }
          rules={editing ? [] : [{ required: true, message: '必填' }]}
        >
          <Input.Password placeholder={editing ? '不修改请留空' : 'App Secret'} />
        </Form.Item>
        {editing ? (
          <Form.Item name="defaultWorkingDirectory" label="工作目录">
            <Input disabled />
          </Form.Item>
        ) : (
          <Form.Item label="工作目录">
            <Typography.Text type="secondary">
              自动创建：{projectsRoot}/{botName || '<名称>'}（含 inputs/ 附件目录与说明模板；技能走全局层）
            </Typography.Text>
          </Form.Item>
        )}
        {connectionError && <Alert type="error" message={`模型连接加载失败：${connectionError}`} />}
        <Form.Item name="modelConnection" label="模型连接" rules={[{ required: true }]} extra="在「系统配置 → 模型接入」统一管理服务商、Key 和默认模型。保存后重启桥接生效。">
          <Select disabled={!connections} options={[
            { value: 'inherit', label: '继承全局默认连接' },
            { value: 'legacy', label: `兼容旧配置（${legacyEngine || connections?.legacyDefaultEngine || 'claude'}）` },
            { value: 'local', label: '本机 Claude 登录（官方端点）' },
            ...(connections?.connections || []).map(c => ({ value: c.id, label: `${c.name} · ${c.model}${c.hasApiKey ? '' : '（未填 Key）'}` })),
          ]} />
        </Form.Item>
        {legacyCompatModel && <Alert type="info" message="此 bot 保留旧引擎配置。可先到「模型接入 → 旧配置兼容与复制」创建独立连接，再在这里选择；切换前原有 Key 和模型继续生效。" />}

        <Collapse
          size="small"
          style={{ marginTop: 16 }}
          items={[
            ...(editing ? [
            {
              key: 'limits',
              forceRender: true,
              label: '限制与预算（可选）',
              children: (
                <>
                  <Form.Item name="model" label="模型覆盖（可选）">
                    <Input disabled={legacyCompatModel} placeholder="留空 = 使用所选连接的默认模型" />
                  </Form.Item>
                  <Form.Item name="maxTurns" label="单任务最大回合数">
                    <InputNumber min={1} style={{ width: '100%' }} />
                  </Form.Item>
                  <Form.Item name="maxBudgetUsd" label="单任务预算上限（美元）">
                    <InputNumber min={0} step={0.1} style={{ width: '100%' }} />
                  </Form.Item>
                  <Form.Item name="budgetLimitDaily" label="每日预算上限（美元）">
                    <InputNumber min={0} step={0.5} style={{ width: '100%' }} />
                  </Form.Item>
                  <Form.Item name="maxConcurrentTasks" label="最大并发任务数">
                    <InputNumber min={1} style={{ width: '100%' }} />
                  </Form.Item>
                </>
              ),
            }] : []),
            {
              key: 'group',
              forceRender: true,
              label: '群聊限制（可选）',
              children: (
                <>
                  <Form.Item name="groupOnly" label="仅群聊模式（私聊只允许白名单）" valuePropName="checked">
                    <Switch />
                  </Form.Item>
                  <Form.Item name="groupOnlyAllowUsers" label="私聊白名单（按姓名选群成员，或粘贴 open_id）">
                    <MemberPicker botName={editing} />
                  </Form.Item>
                  <Form.Item name="groupNoMention" label="群里无需 @ 也响应" valuePropName="checked">
                    <Switch />
                  </Form.Item>
                  <Form.Item
                    name="privateRequireMention"
                    label="私聊也需要 @ 才响应（两人群同）"
                    tooltip="开启后私聊里不 @ 机器人的消息静默忽略（图片/文件会暂存，下次 @ 时自动带上）；两人群不再视同私聊，按普通群规则处理"
                    valuePropName="checked"
                  >
                    <Switch />
                  </Form.Item>
                </>
              ),
            },
            {
              key: 'lead',
              forceRender: true,
              label: '指挥模式（可选）',
              children: (
                <>
                  <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
                    开启后，这个 bot 在群里当团队指挥：把具体工作派给团队成员（DeepSeek）去做，自己只负责拆解、验收和汇报，用来省指挥模型的消耗。建议模型连接选 Claude（如「本机 Claude 登录」）。
                  </Typography.Paragraph>
                  <Form.Item name="leadEnabled" label="开启指挥模式" valuePropName="checked">
                    <Switch />
                  </Form.Item>
                  {leadEnabled && (
                    <>
                      <Form.Item
                        name="leadTeamName"
                        label="团队"
                        rules={[{ pattern: /^[\w.-]*$/, message: '仅限字母/数字/下划线/点/连字符' }]}
                        extra={teamNames.includes(effectiveLeadTeam)
                          ? `使用已有团队 ${effectiveLeadTeam}`
                          : `团队 ${effectiveLeadTeam} 还不存在，保存时自动创建，成员 worker、checker（DeepSeek）`}
                      >
                        <AutoComplete
                          allowClear
                          placeholder={`留空 = ${conventionTeam}`}
                          options={teamNames.map((t) => ({ value: t }))}
                          filterOption={(input, option) => String(option?.value ?? '').toLowerCase().includes(input.toLowerCase())}
                        />
                      </Form.Item>
                      <Form.Item
                        name="leadRolloverAtTokens"
                        label="换会话阈值（token）"
                        extra={`指挥上一轮上下文达到这个数就带交接摘要换新会话。留空 = ${DEFAULT_LEAD_ROLLOVER_TOKENS}，0 = 关闭`}
                      >
                        <InputNumber min={0} step={10000} placeholder={String(DEFAULT_LEAD_ROLLOVER_TOKENS)} style={{ width: '100%' }} />
                      </Form.Item>
                      {leadOnNonClaude && (
                        <Alert type="warning" showIcon style={{ marginBottom: 12 }} message="当前模型连接是 DeepSeek：指挥和成员都会用 DeepSeek，省不了多少。指挥模式的设计是 Claude 指挥。" />
                      )}
                    </>
                  )}
                  <Alert type="info" showIcon message="保存后需重启桥接才生效（bots.json 只在启动时读取）。" />
                </>
              ),
            },
            ...(editing ? [
            {
              key: 'paths',
              forceRender: true,
              label: '目录与语音（可选）',
              children: (
                <>
                  <Form.Item name="downloadsDir" label="附件下载目录" extra="聊天里发来的文件落在这里，持久保留">
                    <Input placeholder="留空 = 自动使用 <工作目录>/inputs" />
                  </Form.Item>
                  <Form.Item name="ttsVoice" label="TTS 音色">
                    <Input placeholder="留空用默认" />
                  </Form.Item>
                </>
              ),
            }] : []),
          ]}
        />
      </Form>
    </Drawer>
  );
}
