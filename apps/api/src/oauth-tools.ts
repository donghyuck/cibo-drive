import { core } from './rust-core.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

// Never derive grants from discovery metadata. The verified token is the
// only authority. A new server instance is created for each MCP request.
const read = ['documents:read'];
const write = [...read, 'documents:write'];
const edit = [...write, 'documents:edit'];
const trash = [...write, 'documents:trash'];
const mail = [...read, 'mail:read'];
const draft = [...mail, 'mail:draft'];
const storage = [...read, 'storage:read'];
const repository = [...read, 'repository:read'];
const project = [...repository, 'storage:read'];
const proposal = [...project, 'repository:write'];
const create = [...write, 'storage:read', 'storage:write'];
const policies = new Map<string, string[]>();
function declare(scopes: string[], ...names: string[]) {
  for (const name of names) policies.set(name, scopes);
}
declare(mail, 'list_mail_accounts', 'list_mail_folders', 'search_mail', 'read_mail', 'read_mail_attachment');
declare(draft, 'prepare_mail_draft', 'get_mail_draft_status');
declare([...draft, 'mail:send'], 'send_approved_mail');
declare(repository, 'list_gitlab_projects', 'read_gitlab_project', 'inspect_gitlab_ci');
declare(project, 'search_label_evidence', 'get_label_context', 'list_google_svn_bindings',
  'review_google_svn_changes', 'get_google_svn_commit_status');
declare(proposal, 'prepare_google_svn_commit', 'approve_google_svn_commit');
declare([...write,'mail:read'],'save_mail_attachment_to_team');
declare(create,'save_generated_to_personal','copy_group_to_personal');
declare([...write,'storage:read'],'copy_group_to_team');
declare(storage,'list_personal_app_files','read_personal_app_file');
declare([...storage,'storage:write'],'create_personal_app_file','save_personal_attachment');
declare(storage,'list_copy_locations','browse_copy_location');
declare([...write,'storage:read'],'copy_to_team');
declare(create,'copy_to_personal');
declare(storage, 'prepare_mybox_download', 'list_mybox_folders', 'browse_mybox', 'read_mybox_file','inspect_mybox_hwpx');
declare(create, 'prepare_mybox_upload', 'create_mybox_file','save_mybox_hwpx_as');
declare(write, 'start_ai_job', 'get_ai_job', 'create_folder', 'prepare_file_upload',
  'save_file_as', 'save_generated_file', 'create_team_text');
declare(edit, 'rename_entry', 'move_entry', 'prepare_file_replacement', 'restore_file_version',
  'save_file_version', 'apply_workbook_cells', 'replace_team_text');
declare(trash, 'list_trash', 'preview_trash_action', 'confirm_trash_action');

export class OAuthToolServer extends McpServer {
  private access?: { origin: string, granted: Set<string> };

  useStableCatalog(origin: string, granted: string[]) {
    this.access = {origin, granted: new Set(['documents:read', ...granted])};
  }

  override registerTool: McpServer['registerTool'] = (name, config, handler) => {
    const required = policies.get(name) ?? read;
    const securitySchemes = [{type: 'oauth2', scopes: required}];
    const spec = {...config, _meta: {securitySchemes, ...config._meta}};
    const access = this.access;
    const granted = required.reduce((bits,s,i)=>access?.granted.has(s) ? bits | (1<<i) : bits,0);
    const mask = core && required.length < 32 ? core.missing((1<<required.length)-1,granted) : undefined;
    if (access && (mask===undefined ? required.some(s=>!access.granted.has(s)) : mask!==0)) {
      // Register the original schema but never install the privileged handler.
      // No retry or execution of a pending action on the server after consent.
      const missing = required.filter((s,i) => mask===undefined ? !access.granted.has(s) : !!(mask & (1<<i)));
      const scopes = [...access.granted, ...missing];
      const resource = new URL('/.well-known/oauth-protected-resource/api/mcp', access.origin);
      const reason = 'Additional permission required for ' + missing.join(' ');
      const deny = async (..._ignored: unknown[]) => ({
        isError: true,
        content: [{type: 'text' as const, text: reason + '. No action taken. Ask for consent and stop if declined.'}],
        _meta: {'mcp/www_authenticate': [
          `Bearer resource_metadata="${resource.href}", error="insufficient_scope", error_description="${reason}", scope="${scopes.join(' ')}"`,
        ]},
      });
      // The SDK specializes callback arguments by schema. Denial ignores them.
      return super.registerTool(name, spec, deny as Parameters<McpServer["registerTool"]>[2]);
    }
    return super.registerTool(name, spec, handler);
  };
}
