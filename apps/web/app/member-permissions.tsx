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
  if(!roots.length) return <p>등록된 활성 팀 드라이브가 없습니다.</p>;
  return <div className="account-list-scroll">
    <table className="account-list">
      <thead><tr><th>팀 드라이브</th><th>접근 허용<br/>(읽기)</th><th>생성</th><th>수정</th><th>삭제</th></tr></thead>
      <tbody>{roots.map(root=><tr key={root.storageId}>
        <th scope="row">{root.name}<small>{root.provider}</small></th>
        {(['read','create','update','delete'] as const).map((key,index)=><td key={key}>
          <input type="checkbox" aria-label={root.name+' '+['읽기','생성','수정','삭제'][index]}
            checked={active&&root[key]} disabled={key!=='read'&&(!allowWrites||!active||!root.read)}
            onChange={event=>onChange(root.storageId,key,event.target.checked)}/>
        </td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}
