import { useDriveLocale as useUiLocale, UiText as LocalizedUiText } from '../../shared/i18n/drive-language';
export type DrivePermission = {
  storageId:number;name:string;provider:string|null;
  read:boolean;create:boolean;update:boolean;delete:boolean;
};
export type DrivePermissionKey = 'read'|'create'|'update'|'delete';

export function DrivePermissionTable({roots,active=true,allowWrites=true,onChange}:{
  roots:DrivePermission[];
  active?:boolean;
  allowWrites?:boolean;
  onChange:(storageId:number,key:DrivePermissionKey,enabled:boolean)=>void;
}) {
  const {t:localizedUi}=useUiLocale();

  if(!roots.length) return <p><LocalizedUiText id="ui.no-active-team-drives-registered"/></p>;
  return <div className="account-list-scroll">
    <table className="account-list permissions-matrix">
      <thead><tr><th><LocalizedUiText id="ui.team-drives"/></th><th><LocalizedUiText id="ui.allow-access"/><br/><LocalizedUiText id="ui.read"/></th><th><LocalizedUiText id="ui.create-2"/></th><th><LocalizedUiText id="ui.edit"/></th><th><LocalizedUiText id="ui.delete"/></th></tr></thead>
      <tbody>{roots.map(root=><tr key={root.storageId}>
        <th scope="row">{root.name}<small>{root.provider}</small></th>
        {(['read','create','update','delete'] as const).map((key,index)=><td key={key}>
          <input type="checkbox" aria-label={root.name+' '+[localizedUi("ui.read-2"),localizedUi("ui.create-2"),localizedUi("ui.edit"),localizedUi("ui.delete")][index]}
            checked={active&&root[key]} disabled={key!=='read'&&(!allowWrites||!active||!root.read)}
            onChange={event=>onChange(root.storageId,key,event.target.checked)}/>
        </td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}
