import { useDriveLocale as useUiLocale, useDriveLocale } from './drive-language';
import type { ComponentProps } from 'react';
import { LayoutGrid, List, Pencil, X } from 'lucide-react';

type NamedButtonProps = Omit<ComponentProps<'button'>, 'children'> & { label: string };

export function CloseButton({ label, className, ...props }: NamedButtonProps) {
  return <button {...props} type="button" className={className ? 'workspace-close ' + className : 'workspace-close'} aria-label={label} title={label}>
    <X size={16} aria-hidden="true" />
  </button>;
}

export function EditButton({ label, className, ...props }: NamedButtonProps) {
  const {t:localizedUi}=useUiLocale();

  const { label: translate } = useDriveLocale();
  return <button {...props} type="button" className={className ? 'workspace-edit ' + className : 'workspace-edit'} aria-label={label}>
    <Pencil size={16} aria-hidden="true" />{translate(localizedUi("ui.edit-4"), 'Edit')}
  </button>;
}

export function FileLayoutSwitch({ layout, onChange, className }: {
  layout: 'list' | 'grid';
  onChange: (layout: 'list' | 'grid') => void;
  className: string;
}) {
  const { label } = useDriveLocale();
  const listLabel = label('목록 보기', 'List view');
  const gridLabel = label('격자 보기', 'Grid view');
  return <div className={className + ' segmented-control segmented-control-icons'} role="group" aria-label={label('파일 목록 표시 방식', 'File layout')}>
    <button type="button" title={listLabel} aria-label={listLabel} aria-pressed={layout === 'list'} onClick={() => onChange('list')}>
      <List size={16} aria-hidden="true" />
    </button>
    <button type="button" title={gridLabel} aria-label={gridLabel} aria-pressed={layout === 'grid'} onClick={() => onChange('grid')}>
      <LayoutGrid size={16} aria-hidden="true" />
    </button>
  </div>;
}
