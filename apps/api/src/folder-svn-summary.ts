import type pg from 'pg';

// Enrich only folders already visible to this team. Personal connection IDs,
// credentials and account names are never part of a folder listing.
export async function addFolderSvnSummaries(db:pg.Pool,space:number,actor:string,folders:{id:string;svn?:unknown}[]) {
  if(!folders.length)return;
  const {rows}=await db.query(
    `SELECT p.folder_id,c.address,c.account_id=$3 AS owned,p.directory,p.allow_create,p.allow_update,p.allow_delete
     FROM svn_folder_policy p JOIN personal_svn_connection c ON c.id=p.connection_id
     WHERE p.space_id=$1 AND p.folder_id=ANY($2::uuid[])`,[space,folders.map(item=>item.id),actor]);
  const links=new Map(rows.map(row=>[row.folder_id,row]));
  for(const item of folders){
    const link=links.get(item.id);
    if(!link)continue;
    const url=new URL(link.address);
    item.svn={repository:decodeURIComponent(url.pathname.split('/').filter(Boolean).pop()??url.hostname),
      ...(link.owned&&{address:link.address}),path:link.directory,create:link.allow_create,update:link.allow_update,delete:link.allow_delete};
  }
}
