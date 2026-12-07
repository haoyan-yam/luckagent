import { useMemo, useState } from 'react';
import {
  Button,
  Card,
  Descriptions,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Radio,
  Segmented,
  Select,
  Space,
  Table,
  Tag,
  Typography,
  message,
} from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import { fmt } from '../lib/time';
import { api } from '../api/client';
import { usePoll } from '../hooks/usePoll';
import { PollError } from '../components/PollError';
import type { Overview, ScheduleTask } from '../api/types';

type TypeFilter = ScheduleTask['type'] | 'all';

// waiting = fired but queued behind a busy chat (runs as soon as the bot is free)
const STATUS_LABEL: Record<string, string> = { active: '进行中', paused: '已暂停', pending: '待执行', waiting: '排队中' };
const STATUS_ORDER = ['active', 'paused', 'pending', 'waiting'];

const statusTag = (v: string) =>
  v === 'active' ? (
    <Tag color="green">进行中</Tag>
  ) : v === 'paused' ? (
    <Tag color="orange">已暂停</Tag>
  ) : v === 'pending' ? (
    <Tag color="blue">待执行</Tag>
  ) : v === 'waiting' ? (
    <Tag color="gold">排队中</Tag>
  ) : (
    <Tag>{v}</Tag>
  );

export default function SchedulePage() {
  const [createOpen, setCreateOpen] = useState(false);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [botFilter, setBotFilter] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [detail, setDetail] = useState<ScheduleTask | null>(null);
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);

  const { data, error, refresh } = usePoll<{ tasks: ScheduleTask[]; recurringTasks: ScheduleTask[] }>(
    () => api.get('/api/schedule'),
    10000,
  );
  const { data: overview } = usePoll<Overview>(() => api.get('/admin/api/overview'), 30000);
  const botNames = (overview?.bots || []).map((b) => b.name);

  const all: ScheduleTask[] = useMemo(
    () => [...(data?.recurringTasks || []), ...(data?.tasks || []).filter((t) => t.status === 'pending' || t.status === 'waiting')],
    [data],
  );

  // 每个维度的计数都基于「另外两个维度」筛完后的结果，切换任一筛选时其余数字跟着变
  const matchType = (t: ScheduleTask) => typeFilter === 'all' || t.type === typeFilter;
  const matchBot = (t: ScheduleTask) => !botFilter || t.botName === botFilter;
  const matchStatus = (t: ScheduleTask) => statusFilter === 'all' || t.status === statusFilter;
  const visible = all.filter((t) => matchType(t) && matchBot(t) && matchStatus(t));
  const forType = all.filter((t) => matchBot(t) && matchStatus(t));
  const forStatus = all.filter((t) => matchType(t) && matchBot(t));
  const countType = (v: ScheduleTask['type']) => forType.filter((t) => t.type === v).length;
  const countStatus = (v: string) => forStatus.filter((t) => t.status === v).length;
  // 已知状态固定顺序在前，接口若返回其他状态也能筛到
  const statusOptions = [
    ...STATUS_ORDER,
    ...Array.from(new Set(all.map((t) => t.status))).filter((s) => !STATUS_ORDER.includes(s)),
  ];
  const botOptions = Array.from(new Set([...botNames, ...all.map((t) => t.botName)]));

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      message.success(ok);
      void refresh();
    } catch (err: any) {
      message.error(err?.message || '操作失败');
    }
  };

  const onCreate = async () => {
    const v = await form.validateFields();
    setSaving(true);
    try {
      if (v.mode === 'cron') {
        await api.post('/api/schedule', {
          botName: v.botName,
          chatId: v.chatId,
          prompt: v.prompt,
          cronExpr: v.cronExpr,
          label: v.label || undefined,
        });
      } else {
        await api.post('/api/schedule', {
          botName: v.botName,
          chatId: v.chatId,
          prompt: v.prompt,
          delaySeconds: v.delaySeconds,
          label: v.label || undefined,
        });
      }
      message.success('已创建');
      setCreateOpen(false);
      form.resetFields();
      void refresh();
    } catch (err: any) {
      message.error(err?.message || '创建失败');
    } finally {
      setSaving(false);
    }
  };

  const columns = [
    {
      title: '类型',
      dataIndex: 'type',
      key: 'type',
      render: (v: string) => (v === 'recurring' ? <Tag color="blue">周期</Tag> : <Tag>一次性</Tag>),
    },
    { title: 'Bot', dataIndex: 'botName', key: 'bot' },
    {
      title: '标签 / 提示词',
      key: 'prompt',
      render: (_: unknown, t: ScheduleTask) => (
        <span style={{ cursor: 'pointer' }} title="点击查看完整提示词" onClick={() => setDetail(t)}>
          {t.label && <Tag color="geekblue">{t.label}</Tag>}
          <Typography.Link style={{ fontSize: 12 }}>
            {t.prompt.length > 60 ? `${t.prompt.slice(0, 60)}…` : t.prompt}
          </Typography.Link>
        </span>
      ),
    },
    {
      title: '计划',
      key: 'plan',
      render: (_: unknown, t: ScheduleTask) =>
        t.type === 'recurring' ? (
          <span>
            <Typography.Text code>{t.cronExpr}</Typography.Text>{' '}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              下次 {t.nextExecuteAt ? fmt(t.nextExecuteAt, 'MM-DD HH:mm') : '—'}
            </Typography.Text>
          </span>
        ) : (
          <span>{t.executeAt ? fmt(t.executeAt, 'MM-DD HH:mm') : '—'}</span>
        ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      render: (v: string) => statusTag(v),
    },
    {
      title: '操作',
      key: 'actions',
      render: (_: unknown, t: ScheduleTask) => (
        <Space>
          {t.type === 'recurring' && t.status === 'active' && (
            <Button size="small" onClick={() => act(() => api.post(`/api/schedule/${t.id}/pause`), '已暂停')}>
              暂停
            </Button>
          )}
          {t.type === 'recurring' && t.status === 'paused' && (
            <Button size="small" onClick={() => act(() => api.post(`/api/schedule/${t.id}/resume`), '已恢复')}>
              恢复
            </Button>
          )}
          <Popconfirm title="确认删除该任务？" onConfirm={() => act(() => api.del(`/api/schedule/${t.id}`), '已删除')}>
            <Button size="small" danger>
              删除
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <>
      <PollError error={error} />
      <Card
        title="定时任务"
        extra={
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
            新建任务
          </Button>
        }
      >
        <Space wrap style={{ marginBottom: 12 }}>
          <Segmented<TypeFilter>
            value={typeFilter}
            onChange={setTypeFilter}
            options={[
              { value: 'all', label: `全部类型 (${forType.length})` },
              { value: 'recurring', label: `周期 (${countType('recurring')})` },
              { value: 'one-time', label: `一次性 (${countType('one-time')})` },
            ]}
          />
          <Select
            allowClear
            showSearch
            style={{ width: 180 }}
            placeholder="全部 bot"
            value={botFilter}
            onChange={(v) => setBotFilter(v ?? null)}
            options={botOptions.map((n) => ({ value: n, label: n }))}
          />
          <Segmented<string>
            value={statusFilter}
            onChange={setStatusFilter}
            options={[
              { value: 'all', label: `全部状态 (${forStatus.length})` },
              ...statusOptions.map((s) => ({ value: s, label: `${STATUS_LABEL[s] || s} (${countStatus(s)})` })),
            ]}
          />
        </Space>
        <Table
          rowKey="id"
          dataSource={visible}
          columns={columns}
          pagination={{ pageSize: 20 }}
          size="small"
          locale={{ emptyText: all.length === 0 ? '暂无定时任务' : '没有符合筛选条件的任务' }}
        />
        <Typography.Paragraph type="secondary">
          任务持久化在 <Typography.Text code>~/.luckagent/scheduled-tasks.json</Typography.Text>
          ，桥接重启后自动恢复；周期任务按 cron 表达式与时区（<Typography.Text code>SCHEDULE_TIMEZONE</Typography.Text>）计算下次触发。
        </Typography.Paragraph>

        <Modal
          title={detail?.label ? `任务详情：${detail.label}` : '任务详情'}
          open={!!detail}
          onCancel={() => setDetail(null)}
          footer={<Button onClick={() => setDetail(null)}>关闭</Button>}
          width={720}
        >
          {detail && (
            <>
              <Descriptions size="small" column={2} bordered style={{ marginBottom: 16 }}>
                <Descriptions.Item label="类型">{detail.type === 'recurring' ? '周期' : '一次性'}</Descriptions.Item>
                <Descriptions.Item label="状态">{statusTag(detail.status)}</Descriptions.Item>
                <Descriptions.Item label="Bot">{detail.botName}</Descriptions.Item>
                <Descriptions.Item label="目标会话">
                  <Typography.Text copyable style={{ fontSize: 12 }}>
                    {detail.chatId}
                  </Typography.Text>
                </Descriptions.Item>
                {detail.type === 'recurring' ? (
                  <>
                    <Descriptions.Item label="cron">
                      <Typography.Text code>{detail.cronExpr}</Typography.Text>
                      {detail.timezone ? ` (${detail.timezone})` : ''}
                    </Descriptions.Item>
                    <Descriptions.Item label="下次执行">
                      {detail.nextExecuteAt ? fmt(detail.nextExecuteAt, 'YYYY-MM-DD HH:mm') : '—'}
                    </Descriptions.Item>
                    <Descriptions.Item label="上次执行">
                      {detail.lastExecutedAt ? fmt(detail.lastExecutedAt, 'YYYY-MM-DD HH:mm') : '—'}
                    </Descriptions.Item>
                  </>
                ) : (
                  <Descriptions.Item label="执行时间">
                    {detail.executeAt ? fmt(detail.executeAt, 'YYYY-MM-DD HH:mm') : '—'}
                  </Descriptions.Item>
                )}
                <Descriptions.Item label="创建时间">{fmt(detail.createdAt, 'YYYY-MM-DD HH:mm')}</Descriptions.Item>
              </Descriptions>
              <Typography.Text strong>
                提示词 <Typography.Text copyable={{ text: detail.prompt, tooltips: ['复制提示词', '已复制'] }} />
              </Typography.Text>
              <pre
                style={{
                  marginTop: 8,
                  padding: 12,
                  maxHeight: 400,
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  background: 'rgba(0, 0, 0, 0.04)',
                  borderRadius: 6,
                  fontSize: 13,
                }}
              >
                {detail.prompt}
              </pre>
            </>
          )}
        </Modal>

        <Modal title="新建定时任务" open={createOpen} onCancel={() => setCreateOpen(false)} onOk={onCreate} confirmLoading={saving} okText="创建" cancelText="取消">
          <Form form={form} layout="vertical" initialValues={{ mode: 'cron' }}>
            <Form.Item name="botName" label="Bot" rules={[{ required: true }]}>
              <Select options={botNames.map((n) => ({ value: n, label: n }))} showSearch placeholder="选择 bot" />
            </Form.Item>
            <Form.Item name="chatId" label="目标会话 chatId" rules={[{ required: true }]} extra="飞书群 oc_ 开头；可在群里让 bot 告诉你，或从日志中获取">
              <Input placeholder="oc_xxxxxxxx" />
            </Form.Item>
            <Form.Item name="prompt" label="提示词" rules={[{ required: true }]}>
              <Input.TextArea rows={3} placeholder="到点后发给 bot 执行的内容" />
            </Form.Item>
            <Form.Item name="label" label="标签（可选）">
              <Input placeholder="daily-report" />
            </Form.Item>
            <Form.Item name="mode" label="触发方式">
              <Radio.Group
                options={[
                  { value: 'cron', label: '周期（cron）' },
                  { value: 'once', label: '一次性（延迟秒数）' },
                ]}
              />
            </Form.Item>
            <Form.Item noStyle shouldUpdate={(a, b) => a.mode !== b.mode}>
              {({ getFieldValue }) =>
                getFieldValue('mode') === 'cron' ? (
                  <Form.Item name="cronExpr" label="cron 表达式" rules={[{ required: true }]} extra="如 0 9 * * 1-5（工作日每天 9:00）">
                    <Input placeholder="0 9 * * 1-5" />
                  </Form.Item>
                ) : (
                  <Form.Item name="delaySeconds" label="延迟秒数" rules={[{ required: true }]}>
                    <InputNumber min={10} style={{ width: '100%' }} placeholder="3600 = 一小时后" />
                  </Form.Item>
                )
              }
            </Form.Item>
          </Form>
        </Modal>
      </Card>
    </>
  );
}
