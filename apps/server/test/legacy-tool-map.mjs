import assert from 'node:assert/strict';
import { TOOL_NAMES, toolInputSchemas } from '../../../packages/protocol/dist/index.js';

// Compatibility fixtures for the catalog migration. An unqualified action keeps
// the legacy inner fields. A variant fixes that legacy field during translation.
const routes = {
  device_list: ['device', 'list', 'observe', 'registry'],
  device_info: ['device', 'info', 'observe'],
  workspace_open: ['workspace', 'open', 'local state', 'grant'],
  workspace_info: ['workspace', 'info', 'observe', 'grant'],
  workspace_cd: ['workspace', 'cd', 'local state', 'grant/CAS'],
  fs_list: ['fs', 'list', 'observe', 'cursor'],
  fs_stat: ['fs', 'stat', 'observe', 'optional SHA-256'],
  fs_read: ['fs', 'read', 'observe', 'line/byte offset; text or base64'],
  fs_read_many: ['fs', 'read_many', 'observe', 'per-file line/byte offset'],
  fs_find: ['fs', 'find', 'observe', 'cursor'],
  fs_grep: ['fs', 'grep', 'observe', 'cursor; search timeout'],
  fs_write: ['fs_mutate', 'write', 'write', 'hash precondition'],
  fs_edit: ['fs_mutate', 'edit', 'write', 'hash precondition; dry-run'],
  fs_manage: ['fs_mutate', { mkdir: 'mkdir', copy: 'copy', move: 'move', rename: 'rename', remove: 'remove' }, 'write/delete'],
  fs_archive: ['fs', { list: 'archive_list', create: ['fs_mutate', 'archive_create'], extract: ['fs_mutate', 'archive_extract'] }, 'observe/write', 'list cursor'],
  exec_foreground: ['exec', 'foreground', 'command', 'synchronous; process-tree cancellation'],
  exec_background: ['exec', 'background', 'command', 'explicit task; stop by task ID'],
  background_list: ['task', 'list', 'observe', 'cursor'],
  background_get: ['task', 'get', 'observe'],
  background_output: ['task', 'output', 'observe', 'cursor'],
  background_input: ['task', 'input', 'task input'],
  background_stop: ['task', 'stop', 'task cancellation', 'managed tree'],
  operation_get: ['history', 'get', 'observe', 'grant-scoped DO history'],
  operation_output: ['history', 'output', 'observe', 'grant-scoped DO history; line/byte offset'],
  batch_output: ['history', 'batch_output', 'observe', 'parent grant; byte offset'],
  batch: ['batch', 'run', 'mixed', 'same-name envelope; same device and existing whitelist'],
  desktop_status: ['desktop', 'status', 'observe'],
  desktop_list: ['desktop', 'list', 'observe'],
  desktop_snapshot: ['desktop', 'snapshot', 'observe', 'snapshot-qualified refs'],
  desktop_find: ['desktop', 'find', 'observe', 'snapshot-qualified refs'],
  desktop_get: ['desktop', 'get', 'observe', 'grant/session refs'],
  desktop_wait: ['desktop', 'wait', 'observe', 'bounded conditional wait'],
  screen_capture: ['desktop', 'screenshot', 'observe', 'MCP image; no repeated base64'],
  desktop_session: ['desktop', { list: 'session_list', info: 'session_info', start: ['desktop_control', 'session_start'], end: ['desktop_control', 'session_end'] }, 'observe/local state', 'grant-scoped; end cleans up'],
  desktop_click: ['desktop_control', 'click', 'GUI action', 'grant/session refs; headed policy'],
  desktop_input: ['desktop_control', 'input', 'GUI action', 'grant/session refs; headed policy'],
  desktop_control: ['desktop_control', 'control', 'GUI action', 'same-name envelope; grant/session refs'],
  desktop_press: ['desktop_control', 'press', 'physical input', 'requires headed policy'],
  desktop_pointer: ['desktop_control', 'pointer', 'physical input', 'requires headed policy'],
  desktop_app: ['desktop_control', 'app', 'GUI action', 'launch/close; explicit activation'],
  desktop_window: ['desktop_control', 'window', 'GUI action', 'focus requires headed policy'],
  net_ports: ['network', 'ports', 'observe', 'cursor'],
  net_probe: ['network', 'probe', 'network I/O', 'DNS/TCP/TLS timeout'],
  http_request: ['http', 'request', 'network I/O', 'bounded body, redirects and timeout'],
  system_snapshot: ['system', 'snapshot', 'observe'],
  system_processes: ['system', 'processes', 'observe', 'cursor'],
  transfer_upload: ['transfer', 'upload', 'write', '128 KiB inline'],
  transfer_download: ['transfer', 'download', 'observe', 'byte offset; 128 KiB inline'],
  transfer_status: ['transfer', 'status', 'observe'],
  transfer_cancel: ['transfer', 'cancel', 'transfer cancellation'],
};

export function legacyToolMap(tools) {
  assert.deepEqual(Object.keys(routes).sort(), [...TOOL_NAMES].sort(), 'canonical routes');
  assert.deepEqual(tools.map(tool => tool.name).sort(), [...TOOL_NAMES].sort(), 'public baseline inventory');
  const actions = new Set();
  return tools.map(({ name, inputSchema }) => {
    const [domain, mapped, effect, notes] = routes[name];
    const variants = typeof mapped === 'string' ? [[null, mapped]] : Object.entries(mapped);
    const mappedActions = variants.map(([legacyAction, route]) => {
      const [tool, action] = Array.isArray(route) ? route : [domain, route];
      const key = tool + '.' + action;
      assert.ok(!actions.has(key), 'duplicate action: ' + key);
      actions.add(key);
      return { tool, action, ...(legacyAction && { legacyAction }) };
    });
    const schema = toolInputSchemas[name];
    if (typeof mapped !== 'string') {
      const values = schema.options
        ? schema.options.map(option => option.shape.action.value)
        : schema.shape.action.options;
      assert.deepEqual(Object.keys(mapped).sort(), [...values].sort(), name + ' legacy variants');
    }
    return {
      canonical: name,
      legacyAlias: name,
      sameName: mappedActions.some(({ tool }) => tool === name),
      actions: mappedActions,
      deviceIdRequired: name !== 'device_list',
      authorization: 'deskbeacon:agent',
      effect,
      notes,
      inputSchema,
    };
  });
}
