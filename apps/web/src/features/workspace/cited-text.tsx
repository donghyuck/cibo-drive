import { useEffect, useRef } from 'react';

export type Citation = { segment: number; offset: number; text: string };
export function CitedText({
  text,
  displayText,
  source,
  segment,
  scrollToMark = true,
}: {
  text: string;
  displayText?: string;
  source?: Citation;
  segment: number;
  scrollToMark?: boolean;
}) {
  const mark = useRef<HTMLElement>(null);
  useEffect(() => {
    if (scrollToMark) mark.current?.scrollIntoView({ block: 'center' });
  }, [text, source, segment, scrollToMark]);
  if (!source || source.segment !== segment || !source.text) return <>{displayText ?? text}</>;
  const chars = Array.from(text);
  const end = source.offset + Array.from(source.text).length;
  if (chars.slice(source.offset, end).join('') !== source.text)
    return <>{displayText ?? text}</>;
  const shown = displayText ? Array.from(displayText) : chars;
  const rendered = shown.length === chars.length ? shown : chars;
  return (
    <>
      {rendered.slice(0, source.offset).join('')}
      <mark ref={mark}>{rendered.slice(source.offset, end).join('')}</mark>
      {rendered.slice(end).join('')}
    </>
  );
}
