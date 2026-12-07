import { useDriveLocale } from './drive-language';

type Availability = boolean | null | undefined;

export function StoragePermissions({read,createFile,createFolder,edit,remove}: {
  read:Availability; createFile:Availability; createFolder:Availability; edit:Availability; remove:Availability;
}) {
  const {label} = useDriveLocale();
  const entries = [
    [label('조회','Read'),read],
    [label('파일 생성','Create files'),createFile],
    [label('폴더 생성','Create folders'),createFolder],
    [label('편집','Edit'),edit],
    [label('삭제','Delete'),remove],
  ] as const;
  return <dl>{entries.map(([name,available]) => <div key={name} className="storage-permission-row">
    <dt>{name}</dt><dd>{available === undefined ? label('확인 중','Checking')
      : available === null ? label('확인 불가','Unknown')
      : available ? label('가능','Allowed') : label('불가','Unavailable')}</dd>
  </div>)}</dl>;
}
