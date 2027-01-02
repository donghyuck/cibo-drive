import { OperationNoticeContext } from '../workspace/operation-toast';
import { useContext, useState } from 'react';
import { post } from '../../shared/api/drive-api';

export function useCatalogQueue() {
  const notify = useContext(OperationNoticeContext);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [requesting, setRequesting] = useState(false);
  const [showBatch, setShowBatch] = useState(false);
  const [requested, setRequested] = useState<string[]>([]);
  async function enqueueCatalog(fileIds: string[]) {
    setRequesting(true);
    try {
      const result = await post('admin/catalog/reprocess', { fileIds });
      notify({ message: `재처리 요청 ${result.queued.length}개 · 처리할 본문 없음 ${result.unavailable.length}개` });
      setSelected([]);
      setSelecting(false);
      setRequested(result.queued);
    } finally {
      setRequesting(false);
    }
  }
  return {
    selecting,
    setSelecting,
    selected,
    setSelected,
    requesting,
    showBatch,
    setShowBatch,
    requested,
    setRequested,
    enqueueCatalog,
  };
}
