import { useEffect, useRef } from 'react';

export type Citation = { segment: number; offset: number; text: string };
export function CitedText({
  text,
  source,
  segment,
  scrollToMark = true,
}: {
  text: string;
  source?: Citation;
  segment: number;
  scrollToMark?: boolean;
}) {
  const mark = useRef<HTMLElement>(null);
  useEffect(() => {
    if (scrollToMark) mark.current?.scrollIntoView({ block: 'center' });
  }, [text, source, segment, scrollToMark]);
  if (!source || source.segment !== segment || !source.text) return <>{text}</>;
  const chars = Array.from(text);
  const end = source.offset + Array.from(source.text).length;
  if (chars.slice(source.offset, end).join('') !== source.text)
    return <>{text}</>;
  return (
    <>
      {chars.slice(0, source.offset).join('')}
      <mark ref={mark}>{source.text}</mark>
      {chars.slice(end).join('')}
    </>
  );
}
