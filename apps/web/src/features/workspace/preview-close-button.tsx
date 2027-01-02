import { X } from 'lucide-react';
import type { ComponentProps } from 'react';

type CloseButtonProps = Omit<ComponentProps<'button'>, 'children' | 'type' | 'className'>;

export function PreviewCloseButton(props: CloseButtonProps) {
  return <button type="button" className="preview-close-button" {...props}>
    <X size={18} aria-hidden />
  </button>;
}
