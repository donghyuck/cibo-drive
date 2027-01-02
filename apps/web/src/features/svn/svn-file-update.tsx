import { useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown } from 'lucide-react';
import { useDriveLocale } from '../../shared/i18n/drive-language';
import { PluginConnectDialog } from '../workspace/plugin-directory';

type Props = {
  name: string;
  path: string;
  snapshot: string;
  conflict: boolean;
  google?: boolean;
  row?: boolean;
  onApprove: () => void;
};

export function SvnFileUpdate({
  name,
  path,
  snapshot,
  conflict,
  google,
  row,
  onApprove,
}: Props) {
  const { label } = useDriveLocale();
  const [review, setReview] = useState<{ host: Element; snapshot: string }>();
  const title = label('SVN 업데이트', 'Update from SVN');
  const stale = review?.snapshot !== snapshot;
  return (
    <>
      <button
        type="button"
        className={
          row
            ? google
              ? 'direct-svn-commit'
              : 'team-svn-commit'
            : 'svn-primary'
        }
        aria-label={row ? name + ' ' + title : title}
        title={title}
        onClick={(e) => {
          e.stopPropagation();
          setReview({
            host: e.currentTarget.closest('.shell') ?? document.body,
            snapshot,
          });
        }}
      >
        <ArrowDown size={14} aria-hidden />
        {row ? label('업데이트', 'Update') : title}
      </button>
      {review &&
        createPortal(
          <PluginConnectDialog
            title={title}
            icon={<ArrowDown size={18} />}
            busy={false}
            onClose={() => setReview(undefined)}
          >
            <div className="svn-update-confirm">
              <strong>{name}</strong>
              <small>SVN · {path}</small>
              <p>
                {google
                  ? label(
                      '기존 파일을 백업한 뒤 이 파일만 SVN 내용으로 덮어씁니다. Google Drive 링크는 유지됩니다.',
                      'Back up this file, then overwrite it with the SVN content. Its Google Drive link stays the same.',
                    )
                  : label(
                      '이 파일만 SVN 내용으로 덮어씁니다. 원문 링크는 유지되고 이전 내용은 버전 기록에 남습니다.',
                      'Overwrite only this file with the SVN content. Its link and previous version are preserved.',
                    )}
              </p>
              {conflict && (
                <p role="alert">
                  {label(
                    '두 파일의 내용이 다릅니다. 저장소에서 수정한 내용도 SVN 내용으로 교체됩니다.',
                    'The files differ. Changes in this drive will also be replaced.',
                  )}
                </p>
              )}
              {stale && (
                <p role="alert">
                  {label(
                    '변경 상태가 달라졌습니다. 다시 확인하세요.',
                    'The file changed. Review it again.',
                  )}
                </p>
              )}
              <footer>
                <button type="button" onClick={() => setReview(undefined)}>
                  {label('취소', 'Cancel')}
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={stale}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (stale) return;
                    setReview(undefined);
                    onApprove();
                  }}
                >
                  {label('이 파일만 덮어쓰기', 'Overwrite this file')}
                </button>
              </footer>
            </div>
          </PluginConnectDialog>,
          review.host,
        )}
    </>
  );
}
