'use client';

import { useState, type ImgHTMLAttributes } from 'react';

type Props = ImgHTMLAttributes<HTMLImageElement> & { src: string };

export function LoadingImage(props: Props) {
  return <ImageRequest key={props.src} {...props} />;
}

function ImageRequest({onLoad, onError, ...props}: Props) {
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  return <img {...props} data-image-state={state} aria-busy={state === 'loading'}
    onLoad={event => { setState('ready'); onLoad?.(event); }}
    onError={event => { setState('failed'); onError?.(event); }} />;
}
