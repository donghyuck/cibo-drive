import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

// Fixed actions only. Never accept a caller-provided permission or resource URL.
const readMail = ['mail:read'];
const draft = [...readMail, 'mail:draft'];
const storage = ['storage:read'];
const repository = ['repository:read'];
const compare = [...repository, ...storage];
const requests = [
  ['mail_read', readMail, 'read enabled mailboxes'],
  ['mail_draft', draft, 'prepare an email draft for review'],
  ['mail_send', [...draft, 'mail:send'], 'send an email after separate approval'],
  ['storage_read', storage, 'browse permitted personal storage'],
  ['storage_create', ['documents:write', ...storage, 'storage:write'], 'create a file in a permitted MYBOX folder'],
  ['repository_read', repository, 'read permitted GitLab projects'],
  ['project_read', compare, 'compare linked storage and repository sources, including SVN'],
  ['project_mail', [...compare, ...readMail], 'compare linked project sources including email'],
  ['svn_proposal', [...compare, 'repository:write'], 'prepare an SVN commit proposal for separate web approval'],
] as const;

export function registerServiceConsent(
  server: McpServer, origin: string, granted: string[] | null,
  team: boolean, mailOnly: boolean, writable: boolean, allowStorageCreate=true,
) {
  // Existing legacy and manual connections use the original server policy.
  if (granted === null) return;
  for (const [feature, original, description] of requests) {
    const personalCreate=!team&&feature==='storage_create';
    const required=personalCreate?['storage:read','storage:write']:original;
    const purpose=personalCreate?'create TXT files in the dedicated Google Drive folder or save attachments up to 8 MiB there or in permitted MYBOX folders':description;
    if (!allowStorageCreate && feature==='storage_create') continue;
    if (!team && !feature.startsWith('mail_') && (mailOnly || (feature !== 'repository_read' && feature !== 'storage_read' && !personalCreate))) continue;
    const missing = required.filter(s => s === 'documents:write' ? !writable : !granted.includes(s));
    if (!missing.length) continue;
    // Carry only this connection's known grants into the consent request.
    // The actual token still contains only what the user explicitly selects.
    const retained = requests.flatMap(([, keys]) => [...keys]).filter(key => granted.includes(key));
    const scopes = [...new Set(['documents:read', ...(writable ? ['documents:write'] : []), ...retained, ...required])];
    server.registerTool('request_' + feature + '_access', {
      description: 'Only when the user asks to ' + purpose + ' and access is missing. Request consent only. Never retry after refusal or perform a write automatically.',
      inputSchema: {},
      annotations: {readOnlyHint:true, destructiveHint:false, openWorldHint:false, idempotentHint:true},
      _meta: {securitySchemes:[{type:'oauth2',scopes}]},
    }, async () => ({
      isError: true,
      content: [{type:'text' as const,text:'Permission required to ' + purpose + '. No action taken. Select the existing permissions you want to keep together with the new permission: ' + scopes.join(' ')}],
      _meta: {'mcp/www_authenticate': [
        `Bearer resource_metadata="${new URL('/.well-known/oauth-protected-resource/api/mcp',origin).href}", error="insufficient_scope", error_description="Additional permission required to ${purpose}", scope="${scopes.join(' ')}"`,
      ]},
    }));
  }
}
