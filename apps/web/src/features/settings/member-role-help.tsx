import {useDriveLocale} from '../../shared/i18n/drive-language';

type Role = 'viewer' | 'editor' | 'admin';

export function AccountRoleHelp({role,id}:{role:Role;id:string}) {
  const {label}=useDriveLocale();
  return <div className="member-role-help" id={id}>
    <p aria-live="polite">{role==='admin'
      ? label('관리자는 전체 서비스의 멤버 승인, 권한 변경, 저장소·백업 설정을 관리합니다. 서비스 운영자에게만 지정하세요.',
          'Administrators can approve members, change permissions and manage storage and backups across the service. Reserve this role for service operators.')
      : role==='editor'
      ? label('편집자는 팀 역할을 따로 지정하지 않았을 때의 기본값입니다. 이미 지정한 팀 역할은 바뀌지 않으며 서비스 설정 권한도 없습니다.',
          'Editor is the default for a team without an assigned role. It does not change existing team roles or grant service settings access.')
      : label('조회자와 편집자는 모두 서비스 설정을 관리할 수 없습니다. 새 멤버는 보통 조회자로 두고 팀별 역할을 지정하세요.',
          'Neither viewers nor editors can manage service settings. For most new members, start with Viewer and choose a role for each team.')}</p>
    <p>{label('별도 팀 역할이 없으면 이 값이 기본으로 표시됩니다. 팀 문서를 보려면 팀 공간 접근과 드라이브 읽기도 허용해야 합니다.',
      'This is the default when no team role is set. Team documents also require workspace access and permission to read the drive.')}</p>
  </div>;
}

export function TeamRoleHelp({role,access=true,id}:{role:Role;access?:boolean;id:string}) {
  const {t,label}=useDriveLocale();
  const items = [
    ['viewer',t('ui.viewer'),label('허용된 드라이브에서 문서를 찾고 읽습니다. 파일을 만들거나 수정·삭제할 수 없습니다.',
      'Find and read documents on permitted drives. Cannot create, edit or delete files.')],
    ['editor',t('ui.editor'),label('읽기 외에 드라이브별로 허용한 작업만 할 수 있습니다. 예를 들어 생성만 허용하면 기존 파일은 수정·삭제할 수 없습니다.',
      'Can also perform actions granted per drive. With Create alone, an editor can add files but cannot edit or delete existing ones.')],
    ['admin',t('ui.team-administrator'),label('이 팀의 저장소 연결과 자료 분류를 관리합니다. 파일 작업에는 드라이브별 권한이 적용되며 다른 팀이나 서비스 전체를 관리할 수는 없습니다.',
      'Manage storage connections and document classification for this team. File actions depend on drive permissions. This role does not grant control of other teams or service settings.')],
  ] as const;
  return <div className="member-role-help" id={id}>
    <p aria-live="polite">{access ? items.find(([key])=>key===role)?.[2] : label(
      '팀 공간 접근이 꺼져 있어 이 역할로는 팀 문서를 볼 수 없습니다. 본인이 연결한 회사 메일에는 영향을 주지 않습니다.',
      'Workspace access is off. This role provides no team document access and does not affect the member’s own company mail.')}</p>
    <details>
      <summary>{label('팀 역할 3가지 비교','Compare the three team roles')}</summary>
      <dl>{items.map(([key,name,description])=><div key={key}>
        <dt>{name}{role===key&&<span>{label('선택됨','Selected')}</span>}</dt>
        <dd>{description}</dd>
      </div>)}</dl>
      <p>{label('휴지통 비우기는 팀 관리자에게 기본으로 허용됩니다. 그 외에는 별도의 비우기 권한과 해당 드라이브의 삭제 권한이 필요합니다.',
        'Team administrators have permission to empty trash by default. Other members need separate trash permission and Delete access on the drive.')}</p>
      <p>{label('본인이 연결한 회사 메일의 열람·발송은 메일 연결 설정에서 따로 관리합니다.',
        'Members manage reading and sending from their own company mail in their mail connection settings.')}</p>
    </details>
  </div>;
}
