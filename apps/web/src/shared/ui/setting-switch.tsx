import { useId, type InputHTMLAttributes, type ReactNode } from 'react';

type SettingSwitchProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'role' | 'id'> & {
  label: ReactNode;
  description: ReactNode;
};

export function SettingSwitch({label,description,className,...props}: SettingSwitchProps) {
  const id = useId();
  return <div className={['setting-switch-row',className].filter(Boolean).join(' ')}>
    <div className="setting-switch-copy">
      <label htmlFor={id}>{label}</label>
      <small id={id+'-hint'}>{description}</small>
    </div>
    <span className="setting-switch">
      <input {...props} id={id} type="checkbox" role="switch" aria-describedby={id+'-hint'}/>
      <span aria-hidden="true" className="setting-switch-track"/>
    </span>
  </div>;
}
