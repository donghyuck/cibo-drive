import { ContentSkeleton } from './content-skeleton';
import { SettingSwitch } from './setting-switch';
import { useEffect, useState } from 'react';
import { api, post } from './drive-api';

type Policy = {
  enabled: boolean;
  frequency: string;
  weekday: number;
  time: string;
  retentionDays: number;
};
type BackupDisk = { totalBytes: number; usedBytes: number; availableBytes: number };
type ArchiveInventory = {
  disk?: BackupDisk | null;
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
function diskSize(bytes: number) {
  const unit = bytes >= 1024 ** 4 ? 'TiB' : bytes >= 1024 ** 3 ? 'GiB' : 'MiB';
  const divisor = unit === 'TiB' ? 1024 ** 4 : unit === 'GiB' ? 1024 ** 3 : 1024 ** 2;
  return new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 1 }).format(bytes / divisor) + ' ' + unit;
}

function BackupCapacity({ disk }: { disk?: BackupDisk | null }) {
  const measured = disk && disk.totalBytes > 0;
  const used = measured ? disk.usedBytes / disk.totalBytes * 100 : 0;
  const available = measured ? disk.availableBytes / disk.totalBytes * 100 : 0;
  const reserved = measured ? Math.max(0, disk.totalBytes - disk.usedBytes - disk.availableBytes) : 0;
  return <section className="operation-block backup-capacity">
    <header><h3>백업 디스크 용량</h3>{measured && <strong>{used.toFixed(1)}% 사용</strong>}</header>
    {measured ? <>
      <div className="backup-capacity-bar" aria-hidden="true">
        <span style={{ width: used + '%' }} />
        <span style={{ width: available + '%' }} />
      </div>
      <dl>
        <div><dt>전체</dt><dd>{diskSize(disk.totalBytes)}</dd></div>
        <div><dt>사용 중</dt><dd>{diskSize(disk.usedBytes)}</dd></div>
        <div><dt>사용 가능</dt><dd>{diskSize(disk.availableBytes)}</dd></div>
        {reserved > 0 && <div><dt>시스템 예약</dt><dd>{diskSize(reserved)}</dd></div>}
      </dl>
      <p>로컬 백업 사본이 저장되는 디스크 기준입니다.</p>
    </> : <p>백업 서버의 디스크 용량 정보가 아직 없습니다.</p>}
  </section>;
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
      <h2>백업 및 복구</h2>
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
      {!policy && !message && <ContentSkeleton layout="settings" count={3} label="백업 일정을 불러오는 중…"/>}
      {policy && (
        <>
          <BackupCapacity disk={archives?.disk} />
          <h2>서버 백업 일정</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void send(false);
            }}
          >
            <SettingSwitch
              label="자동 백업 사용"
              description="설정한 일정에 따라 서버 백업을 자동으로 실행합니다."
              checked={policy.enabled}
                onChange={(e) =>
                  setPolicy({ ...policy, enabled: e.target.checked })
                }
            />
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
          <section className="operation-block">
            <header>
              <h3>실행 상태</h3>
              <button type="button" disabled={busy || status?.outcome === 'running'} onClick={() => void send(true)}>지금 백업</button>
            </header>
            <ul className="operation-list backup-rows">
              <li><strong>최근 시도</strong><span>{date(status?.startedAt)}</span>
                {status && <span className="backup-outcome" data-outcome={status.outcome}>
                  {{running:'진행 중', success:'성공', failed:'실패'}[status.outcome]}
                </span>}
              </li>
              <li><strong>최근 성공</strong><span>{date(status?.lastSuccess)}</span></li>
            </ul>
            <small>실행 시각은 한국 시간 기준입니다.</small>
          </section>
          <p>
            보관 기간은 1~365일입니다. 기간을 줄이면 다음 백업 성공 후 기존
            암호화 사본에도 적용됩니다.
          </p>
          <section className="operation-block">
          <header><h3>백업 이력</h3></header>
          <p>서버에 보관된 암호화 사본입니다.</p>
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
              <ul className="operation-list backup-rows backup-history">
                {[...archives.files].sort((a, b) => b.at.localeCompare(a.at)).map((file) => (
                  <li key={file.name}>
                    <div>
                      <strong>{file.name}</strong>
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
          </section>
        </>
      )}
    </section>
  );
}
