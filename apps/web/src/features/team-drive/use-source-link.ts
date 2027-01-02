import { parseSourceLink } from './source-link';
import { useEffect } from 'react';
import { type DriveItem } from './entry-tools';
import { type EvidenceHit } from '../search/evidence-search';
import { api } from '../../shared/api/drive-api';

type SourcePreview = Pick<DriveItem, 'name' | 'id'> & { source?: EvidenceHit; replaced?: boolean };

export function useSourceLink(setPreview: (file: SourcePreview) => void, setError: (message: string) => void) {
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const link = parseSourceLink(query);
    if (link.kind === 'none') return;
    if (link.kind === 'invalid') {
      setError('올바르지 않은 출처 링크입니다.');
      return;
    }
    const { id } = link;
    const c = new AbortController();
    if (link.kind === 'file') {
      void api('files/' + id + '/info', { signal: c.signal })
        .then((data) => {
          if (!c.signal.aborted) setPreview({ id, name: data.name });
        })
        .catch((error) => {
          if (!c.signal.aborted) setError(error.message);
        });
      return () => c.abort();
    }
    const { segment, offset, length, revision } = link;
    void api('files/' + id + '/text?offset=' + segment, { signal: c.signal })
      .then((data) => {
        if (c.signal.aborted) return;
        if (revision !== data.revision) {
          setPreview({ id, name: data.name, replaced: true });
          return;
        }
        const part = data.segments[0];
        if (!part) throw new Error('출처 구간을 찾을 수 없습니다. 문서를 다시 검색하세요.');
        setPreview({
          id,
          name: data.name,
          source: {
            ...part,
            revision: data.revision,
            segment,
            offset,
            fileId: id,
            name: data.name,
            path: [],
            text: Array.from(part.text as string)
              .slice(offset, length ? offset + length : undefined)
              .join(''),
          },
        });
      })
      .catch((err) => {
        if (!c.signal.aborted) setError(err.message);
      });
    return () => c.abort();
  }, []);
}
