export type RootPermissions = {read:boolean;create:boolean;update:boolean;delete:boolean};
export type StorageRoot = {
  id: string;
  storageId: number;
  name: string;
  folderName: string;
  writesPaused?: boolean;
  provider: string | null;
  permissions?: RootPermissions;
};

export type CatalogType = string;

export const indexLabels = {
  extraction_failed: '본문 추출 실패',
  empty: '추출할 본문 없음',
  missing: '미지원 형식',
  unindexed:'색인 대기열 미등록',
  encrypted:'암호화 · 원본 보호',
  ocr:'OCR 필요',
  hwp:'HWP 추출기 필요',
  archive:'압축파일 · 내부 추출 필요',
  extracting: '본문 추출 대기 또는 처리 중',
  splitting: '검색 문단 생성 대기',
  failed: '임베딩 실패',
  disabled: '임베딩 모델 미설정',
  ready: '색인 완료',
  model_changed: '모델 변경으로 재색인 대기',
  pending: '임베딩 대기 또는 처리 중',
};
