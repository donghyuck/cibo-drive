import { LoadingStatus } from './loading-status';
import { useEffect, useState } from 'react';
import { post } from './drive-api';

type Preview = {
  path: string[] | null;
  svnConnections: number;
  folders: number;
  files: number;
  versions: number;
  bytes: number;
  unknownSizes: number;
  token: string;
  coverage: {
    archives: number;
    unknown: number;
    currentIncluded: number;
    versionsIncluded: number;
  };
};
export function TrashPurge({
  target,
  cancel,
  done,
}: {
  target: { id?: string; name: string };
  cancel: () => void;
  done: () => void;
}) {
  const [plan, setPlan] = useState<Preview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const scope = target.id ? 'selected' : 'all';
  useEffect(() => {
    let active = true;
    post('trash/purge/preview', { scope, id: target.id })
      .then((v) => {
        if (active) setPlan(v);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [target.id, scope]);
  async function confirm() {
    if (!plan || busy) return;
    setBusy(true);
    try {
      await post('trash/purge/confirm', {
        scope,
        id: target.id,
        token: plan.token,
      });
      done();
    } catch (e) {
      setPlan(null);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="삭제 전 확인">
      <h3>{target.name}</h3>
      {error && <p role="alert">{error}</p>}
      {!plan && !error && <LoadingStatus>삭제 범위를 확인하는 중…</LoadingStatus>}
      {plan && (
        <>
          {plan.svnConnections > 0 && <div className="svn-impact">
            <strong>SVN 연결 {plan.svnConnections}개가 영구 해제됩니다.</strong>
            <p>드라이브의 폴더와 파일, 보관 버전 및 연결 설정이 삭제됩니다. SVN 원본은 그대로 유지됩니다.</p>
          </div>}
          {plan.path && <p>{plan.path.join(' / ')}</p>}
          <p>
            폴더 {plan.folders}개 · 파일 {plan.files}개 · 과거 버전{' '}
            {plan.versions}개
          </p>
          <p>
            원본과 버전의 합계 {plan.bytes.toLocaleString()}바이트
            {plan.unknownSizes > 0 &&
              ' + 크기 미기록 ' + plan.unknownSizes + '개'}
          </p>
          <p>
            {plan.coverage.archives > 0
              ? `서버 백업 ${plan.coverage.archives}개에서 확인: 현재 원본 ${plan.coverage.currentIncluded}/${plan.files}개 · 보관 버전 ${plan.coverage.versionsIncluded}/${plan.versions}개`
              : '백업 포함 여부를 확인할 수 없습니다.'}
            {plan.coverage.unknown > 0 &&
              ' 포함 목록이 없는 서버 백업 ' + plan.coverage.unknown + '개.'}
          </p>
          <p>
            삭제 후 휴지통에서 복원할 수 없습니다. 기존 백업 사본은 보관 정책에
            따라 유지됩니다.
          </p>
          <button disabled={busy} onClick={() => void confirm()}>
            {busy ? '처리 중…' : plan.svnConnections ? '영구 삭제' : '삭제 확정'}
          </button>
        </>
      )}
      <button disabled={busy} onClick={cancel}>
        취소
      </button>
    </section>
  );
}
