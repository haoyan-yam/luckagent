import { Alert } from 'antd';

/**
 * Shown when a polled request fails, so a failed load never looks like an
 * empty list ("no bots", "no tasks") or an endless spinner.
 */
export function PollError({ error, what = '数据' }: { error: string | null | undefined; what?: string }) {
  if (!error) return null;
  return (
    <Alert
      type="error"
      showIcon
      style={{ marginBottom: 16 }}
      message={`${what}加载失败`}
      description={`${error}。会自动重试；若一直失败，去「运行日志」看桥接是否在线。`}
    />
  );
}
