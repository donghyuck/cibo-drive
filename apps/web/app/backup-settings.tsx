import { useEffect, useState } from 'react';
import { api, post } from './drive-api';

type Policy = {
  enabled: boolean;
  frequency: string;
  weekday: number;
  time: string;
  retentionDays: number;
};
type Status = {
  outcome: 'running' | 'success' | 'failed';
  lastSuccess?: string;
  startedAt: string;
};
const weekdays = ['일', '월', '화', '수', '목', '금', '토'];
function date(value?: string) {
  return value
    ? new Date(value).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })
    : '기록 없음';
}
export function BackupSettings() {
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const load = async (first: boolean) => {
      try {
        const data = await api('admin/backup', { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (first) setPolicy(data.settings);
        setStatus(data.status);
      } catch (error) {
        if (!controller.signal.aborted) setMessage((error as Error).message);
      }
    };
    void load(true);
    const timer = setInterval(() => void load(false), 15000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, []);
  async function send(run: boolean) {
    setBusy(true);
    try {
      await post(run ? 'admin/backup/run' : 'admin/backup', run ? {} : policy!);
      setMessage(
        run ? '서버에 백업을 요청했습니다.' : '백업 일정을 저장했습니다.',
      );
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="admin backup-settings">
      <h1>백업 관리</h1>
      {message && <p role="status">{message}</p>}
      {policy && (
        <>
          <h2>서버 백업 일정</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void send(false);
            }}
          >
            <label>
              <input
                type="checkbox"
                checked={policy.enabled}
                onChange={(e) =>
                  setPolicy({ ...policy, enabled: e.target.checked })
                }
              />{' '}
              자동 백업 사용
            </label>
            <label>
              주기{' '}
              <select
                aria-label="주기"
                value={policy.frequency}
                onChange={(e) =>
                  setPolicy({ ...policy, frequency: e.target.value })
                }
              >
                <option value="daily">매일</option>
                <option value="weekly">매주</option>
              </select>
            </label>
            {policy.frequency === 'weekly' && (
              <label>
                요일{' '}
                <select
                  aria-label="요일"
                  value={policy.weekday}
                  onChange={(e) =>
                    setPolicy({ ...policy, weekday: Number(e.target.value) })
                  }
                >
                  {weekdays.map((d, i) => (
                    <option key={d} value={i}>
                      {d}요일
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              실행 시각 (한국 시간){' '}
              <input
                required
                type="time"
                value={policy.time}
                onChange={(e) => setPolicy({ ...policy, time: e.target.value })}
              />
            </label>
            <label>
              암호화 백업 보관 일수
              <input
                required
                type="number"
                min={1}
                max={365}
                step={1}
                value={
                  Number.isFinite(policy.retentionDays)
                    ? policy.retentionDays
                    : ''
                }
                onChange={(e) =>
                  setPolicy({
                    ...policy,
                    retentionDays: e.target.valueAsNumber,
                  })
                }
              />
            </label>
            <button className="primary" disabled={busy}>
              일정 저장
            </button>
          </form>
          <h2>실행 상태</h2>
          <p>최근 성공 (KST) · {date(status?.lastSuccess)}</p>
          <p>
            최근 시도 (KST) · {date(status?.startedAt)}{' '}
            {status &&
              { running: '진행 중', success: '성공', failed: '실패' }[
                status.outcome
              ]}
          </p>
          <button
            disabled={busy || status?.outcome === 'running'}
            onClick={() => void send(true)}
          >
            지금 백업
          </button>
          <p>
            보관 기간은 1~365일입니다. 기간을 줄이면 다음 백업 성공 후 기존
            암호화 사본에도 적용됩니다.
          </p>
        </>
      )}
    </section>
  );
}
