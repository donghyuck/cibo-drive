import { useState } from 'react';
import { LoadingImage } from '../../shared/ui/loading-image';

const colors: Record<string, string> = {
  DOCX: '#205aba',
  DOC: '#205aba',
  PPTX: '#bc451c',
  PPT: '#bc451c',
  XLSX: '#14754d',
  XLSM: '#14754d',
  HWP: '#1464b4',
  HWPX: '#1464b4',
  XLS: '#14754d',
  PDF: '#c12c42',
  EPUB: '#7046b0',
  TXT: '#50637b',
  MD: '#146f83',
  JPG: '#3c758a',
  PNG: '#3c758a',
};

export function DocumentIcon({ name }: { name: string }) {
  const format = name.match(/\.([a-z0-9]{1,5})$/i)?.[1].toUpperCase() ?? 'FILE';
  return (
    <span
      aria-hidden="true"
      className="document-format-icon"
      style={{ color: colors[format] ?? '#50637b' }}
    >
      <span>{format}</span>
    </span>
  );
}

export function DocumentArt({
  name,
  src,
  className,
}: {
  name: string;
  src?: string;
  className?: string;
}) {
  const [failed, setFailed] = useState<string>();
  if (!src || failed === src) return <DocumentIcon name={name} />;
  return (
    <LoadingImage
      src={src}
      draggable={false}
      loading="lazy"
      decoding="async"
      className={className}
      alt=""
      onError={() => setFailed(src)}
    />
  );
}
