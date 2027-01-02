'use client';

import { useEffect, useRef, useState, type ImgHTMLAttributes } from 'react';

type Props = ImgHTMLAttributes<HTMLImageElement> & { src: string };

export function LoadingImage(props: Props) {
  return <ImageRequest key={props.src} {...props} />;
}

function ImageRequest({onLoad, onError, ...props}: Props) {
  const [state, setState] = useState<'initial' | 'loading' | 'ready' | 'failed'>('initial');
  const image = useRef<HTMLImageElement>(null);
  const settled = useRef(false);
  useEffect(() => {
    const element = image.current;
    if (!element || settled.current) return;
    // The static page can finish fetching before React attaches its handlers.
    if (element.complete) element.dispatchEvent(new Event(element.naturalWidth ? 'load' : 'error'));
    else setState('loading');
  }, []);
  return <img ref={image} {...props} data-image-state={state} aria-busy={state === 'loading'}
    onLoad={event => { if (settled.current) return; settled.current = true; setState('ready'); onLoad?.(event); }}
    onError={event => { if (settled.current) return; settled.current = true; setState('failed'); onError?.(event); }} />;
}
