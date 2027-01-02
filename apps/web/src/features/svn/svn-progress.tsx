import {Progress} from '../../shared/ui/ui-controls';
import { useEffect, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { apiResponse } from '../../shared/api/drive-api';
import { useDriveLocale } from '../../shared/i18n/drive-language';

type Step = {
  phase:
    'checking' | 'reading' | 'verifying' | 'saving' | 'trashing' | 'finalizing';
  index?: number;
  total?: number;
  path?: string;
};
export type SyncProgress = {
  started: number;
  completed: number;
  count: number;
  batch: number;
  step: Step;
};
type Result = {
  applied: number;
  next: { token: string; after: string } | null;
};

// Use one POST per batch. Never replay an interrupted write to recover a stream.
export async function streamBatch(
  path: string,
  payload: object,
  report: (step: Step) => void,
): Promise<Result> {
  const res = await apiResponse(path, {
    method: 'POST',
    headers: {
      Accept: 'text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!res.headers.get('content-type')?.startsWith('text/event-stream'))
    return res.json();
  const reader = res.body?.pipeThrough(new TextDecoderStream()).getReader();
  const interrupted =
    '결과 확인이 중단됐습니다. 다시 실행하기 전에 SVN 상태를 새로고침하세요.';
  if (!reader) throw Error(interrupted);
  let buffer = '';
  try {
    while (true) {
      const chunk = await reader.read().catch(() => {
        throw Error(interrupted);
      });
      if (chunk.done) throw Error(interrupted);
      buffer += chunk.value;
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const event = JSON.parse(line.slice(5));
        if (event.type === 'error') throw Error(event.error);
        if (event.type === 'result')
          return { applied: event.applied, next: event.next };
        if (event.type === 'progress') report(event);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function SyncMeter({
  progress: p,
  compact = false,
}: {
  progress: SyncProgress;
  compact?: boolean;
}) {
  const { label } = useDriveLocale();
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - p.started) / 1000));
  const time = [Math.floor(seconds / 60), seconds % 60]
    .map((x) => String(x).padStart(2, '0'))
    .join(':');
  const { phase, index, total, path } = p.step;
  const title = {
    checking: label('변경 목록 확인 중', 'Checking changes'),
    reading: label('SVN 파일 읽는 중', 'Reading SVN files'),
    verifying: label('최신 상태 대조 중', 'Verifying source'),
    saving: label('드라이브에 저장 중', 'Saving to Drive'),
    trashing: label('휴지통으로 이동 중', 'Moving to trash'),
    finalizing: label('반영 결과 확인 중', 'Finalizing changes'),
  }[phase];
  const confirmed = Math.floor((p.completed / p.count) * 100);
  if (compact)
    return (
      <div className="svn-mini-progress">
        <div className="svn-mini-head">
          <strong aria-live="polite">
            <LoaderCircle size={15} aria-hidden />
            {title}
          </strong>
          <span>
            {p.completed} / {p.count} · {confirmed}%
          </span>
        </div>
        <Progress
          label={label('전체 반영 진행률', 'Overall progress')}
          max={p.count}
          value={p.completed}
        />
        <div className="svn-mini-step">
          <span>
            {label('묶음', 'Batch')} {p.batch}
            {index && total ? ' · ' + index + ' / ' + total : ''}
          </span>
          <span title={path}>{path?.split('/').at(-1)}</span>
          <time>{time}</time>
        </div>
      </div>
    );
  return (
    <section
      className="svn-meter"
      aria-label={label('SVN 동기화 진행 상황', 'SVN sync progress')}
    >
      <div className="svn-meter-heading">
        <strong aria-live="polite">
          <LoaderCircle size={17} aria-hidden />
          {title}
        </strong>
        <span>
          {label('경과', 'Elapsed')} {time}
        </span>
      </div>
      <div className="svn-meter-stage">
        <span>
          {label('묶음', 'Batch')} {p.batch}
          {index && total
            ? label(
                ' · ' + total + '개 중 ' + index + '번째',
                ' · Item ' + index + ' of ' + total,
              )
            : ''}
        </span>
        <span title={path}>{path?.split('/').at(-1)}</span>
      </div>
      <Progress
        label={label('현재 단계 진행률', 'Stage progress')}
        max={total ?? 1}
        value={index && index > 1 ? index - 1 : undefined}
      />
      <div className="svn-meter-heading">
        <span>
          {label('반영 확정', 'Confirmed')}{' '}
          <b>
            {p.completed} / {p.count}
          </b>{' '}
          · {confirmed}%
        </span>
        <span>
          {label(
            '팝업을 닫아도 계속됩니다. 브라우저 탭은 열어 두세요.',
            'You can close this dialog. Keep the browser tab open.',
          )}
        </span>
      </div>
      <Progress
        label={label('전체 반영 진행률', 'Overall progress')}
        value={p.completed}
        max={p.count}
      />
    </section>
  );
}
