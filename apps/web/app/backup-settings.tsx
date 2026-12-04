import { useEffect, useState } from 'react';
import { api, post } from './drive-api';

type Policy = {
  enabled: boolean;
  frequency: string;
  weekday: number;
  time: string;
  retentionDays: number;
};
type ArchiveInventory = {
  files: { name: string; size: number; at: string }[];
  lastDeletion: {
    name: string;
    outcome: 'deleted' | 'absent' | 'failed';
  } | null;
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
  const [archives, setArchives] = useState<ArchiveInventory | null>(null);
  const [selected, setSelected] = useState('');
  const [confirmation, setConfirmation] = useState('');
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
        setArchives(data.archives);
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
  async function deleteArchive() {
    if (!selected || confirmation !== selected) return;
    setBusy(true);
    try {
      await post('admin/backup/delete', { name: selected, confirmation });
      setSelected('');
      setMessage('서버에 백업 사본 삭제를 요청했습니다.');
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="admin backup-settings">
      <h1>백업 관리</h1>
      <p>
        <strong>백업 대상</strong> Cibo Drive가 관리하는 Object Storage의 파일
        원본과 보관 버전, PostgreSQL의 파일 정보·폴더·접근 권한·검색 색인을 함께
        저장합니다.
      </p>
      <p>
        <strong>보관 위치</strong> 암호화 사본은 백업 서버에 보관합니다. 원격
        백업이 설정되어 있으면 전용 백업 버킷에도 저장합니다.
      </p>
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
                className="form-select"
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
                  className="form-select"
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
          <h2>서버에 보관된 암호화 사본</h2>
          {!archives ? (
            <p>서버 백업 목록을 기다리는 중입니다.</p>
          ) : (
            <>
              {archives.lastDeletion && (
                <p role="status">
                  {archives.lastDeletion.name} ·
                  {
                    {
                      deleted: '삭제 완료',
                      absent: '이미 삭제됨',
                      failed: '삭제 실패',
                    }[archives.lastDeletion.outcome]
                  }
                </p>
              )}
              {archives.files.length === 0 && <p>보관된 백업이 없습니다.</p>}
              <ul className="index-list">
                {archives.files.map((file) => (
                  <li key={file.name}>
                    <div>
                      <strong>{file.name}</strong>
                      <br />
                      <small>
                        {date(file.at)} KST · {(file.size / 1048576).toFixed(1)}{' '}
                        MiB
                      </small>
                    </div>
                    {selected !== file.name ? (
                      <button
                        disabled={busy}
                        aria-label={file.name + ' 삭제'}
                        onClick={() => {
                          setSelected(file.name);
                          setConfirmation('');
                        }}
                      >
                        삭제
                      </button>
                    ) : (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void deleteArchive();
                        }}
                      >
                        <p>
                          이 서버 사본을 영구 삭제하면 이 사본으로 복구할 수
                          없습니다.
                        </p>
                        <label>
                          확인할 백업 파일명
                          <input
                            value={confirmation}
                            onChange={(e) => setConfirmation(e.target.value)}
                          />
                        </label>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setSelected('')}
                        >
                          취소
                        </button>
                        <button disabled={busy || confirmation !== selected}>
                          사본 영구 삭제
                        </button>
                      </form>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}
