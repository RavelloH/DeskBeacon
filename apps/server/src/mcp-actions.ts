import type { ToolName } from '@deskbeacon/protocol';
import type { ToolAnnotations } from '@modelcontextprotocol/server';

export type Args = Record<string, unknown>;
export type Effect = 'observe' | 'local state' | 'command' | 'network' | 'mixed';
export type Action = {
  operation: ToolName;
  example: Args;
  effect: Effect;
  fixedAction?: string;
};

export const readOnly: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const mutating: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

function route(operation: ToolName, effect: Effect, example: Args = {}, fixedAction?: string): Action {
  return { operation, example, effect, ...(fixedAction && { fixedAction }) };
}

const path = 'example.txt';
const operationId = 'operation-id';
const backgroundTaskId = 'task-id';
const refId = '@sExample:e1';

export const domains = {
  device: {
    description: 'Find devices and inspect their capabilities.',
    annotations: readOnly,
    actions: { list: route('device_list', 'observe'), info: route('device_info', 'observe') },
  },
  workspace: {
    description: 'Inspect or change a grant-scoped working directory.',
    annotations: mutating,
    actions: {
      open: route('workspace_open', 'local state', { path: '.' }),
      info: route('workspace_info', 'observe', { workspaceId: 'workspace-id' }),
      cd: route('workspace_cd', 'local state', { workspaceId: 'workspace-id', path: '.' }),
    },
  },
  fs: {
    description: 'Read, search, and inspect files or archives.',
    annotations: readOnly,
    actions: {
      list: route('fs_list', 'observe', { path: '.' }),
      stat: route('fs_stat', 'observe', { paths: [path], hash: true }),
      read: route('fs_read', 'observe', { path, maxLines: 50 }),
      read_many: route('fs_read_many', 'observe', { files: [{ path, maxLines: 50 }] }),
      find: route('fs_find', 'observe', { path: '.', pattern: '*.txt' }),
      grep: route('fs_grep', 'observe', { path: '.', pattern: 'example', literal: true }),
      archive_list: route('fs_archive', 'observe', { archivePath: 'example.zip' }, 'list'),
    },
  },
  fs_mutate: {
    description: 'Write, edit, manage, or archive files on a device.',
    annotations: mutating,
    actions: {
      write: route('fs_write', 'local state', { path, mode: 'create', content: 'Example text' }),
      edit: route('fs_edit', 'local state', { path, mode: 'replace', oldText: 'Example', newText: 'Revised', dryRun: true }),
      mkdir: route('fs_manage', 'local state', { path: 'example-dir' }, 'mkdir'),
      copy: route('fs_manage', 'local state', { path, destination: 'example-copy.txt' }, 'copy'),
      move: route('fs_manage', 'local state', { path, destination: 'example-dir/example.txt' }, 'move'),
      rename: route('fs_manage', 'local state', { path, destination: 'renamed.txt' }, 'rename'),
      remove: route('fs_manage', 'local state', { path }, 'remove'),
      archive_create: route('fs_archive', 'local state', {
        description: 'Create an example archive', sourcePaths: [path], outputPath: 'example.zip', format: 'zip',
      }, 'create'),
      archive_extract: route('fs_archive', 'local state', {
        description: 'Extract an example archive', archivePath: 'example.zip', targetDirectory: 'extracted',
      }, 'extract'),
    },
  },
  exec: {
    description: 'Run a bounded foreground command or explicitly start a background task.',
    annotations: mutating,
    actions: {
      foreground: route('exec_foreground', 'command', {
        description: 'Check Node version', command: { mode: 'program', program: 'node', args: ['--version'] }, timeoutMs: 5000,
      }),
      background: route('exec_background', 'command', {
        description: 'Start the sample app', command: { mode: 'program', program: 'node', args: ['server.js'] },
      }),
    },
  },
  task: {
    description: 'Inspect, send input to, or stop a managed background task.',
    annotations: mutating,
    actions: {
      list: route('background_list', 'observe'),
      get: route('background_get', 'observe', { backgroundTaskId }),
      output: route('background_output', 'observe', { backgroundTaskId, maxBytes: 4096 }),
      input: route('background_input', 'local state', { backgroundTaskId, data: 'example\n' }),
      stop: route('background_stop', 'local state', { backgroundTaskId }),
    },
  },
  history: {
    description: 'Read grant-scoped operation history and paginated output.',
    annotations: readOnly,
    actions: {
      get: route('operation_get', 'observe', { operationId }),
      output: route('operation_output', 'observe', { operationId, maxBytes: 4096 }),
      batch_output: route('batch_output', 'observe', { parentOperationId: operationId, callId: 'read', maxBytes: 4096 }),
    },
  },
  batch: {
    description: 'Run allowlisted actions in stages on one device.',
    annotations: mutating,
    actions: {
      run: route('batch', 'mixed', {
        description: 'Inspect example files',
        version: 2,
        stages: [
          { calls: [{ id: 'stat', tool: 'fs', action: 'stat', args: { paths: [path] },
            select: [{ name: 'kind', path: ['data', 'entries', 0, 'kind'] }] }] },
          { calls: [{ id: 'read', tool: 'fs', action: 'read', args: { maxLines: 8 },
            bindings: [{ field: 'path', type: 'string', from: { callId: 'stat', path: ['data', 'entries', 0, 'path'] } }],
            when: { from: { callId: 'stat', path: ['data', 'entries', 0, 'kind'] }, equals: 'file' } }] },
        ],
      }),
    },
  },
  desktop: {
    description: 'Observe desktop windows, accessibility, screenshots, and sessions.',
    annotations: readOnly,
    actions: {
      status: route('desktop_status', 'observe'),
      list: route('desktop_list', 'observe', { kind: 'windows' }),
      snapshot: route('desktop_snapshot', 'observe', { windowId: 'window-id' }),
      find: route('desktop_find', 'observe', { windowId: 'window-id', role: 'button', name: 'OK' }),
      get: route('desktop_get', 'observe', { refId, property: 'value' }),
      wait: route('desktop_wait', 'observe', { condition: 'window', windowTitle: 'Example', timeoutMs: 3000 }),
      screenshot: route('screen_capture', 'observe', { target: 'window', windowId: 'window-id', maxWidth: 960 }),
      session_list: route('desktop_session', 'observe', {}, 'list'),
      session_info: route('desktop_session', 'observe', { sessionId: 'session-id' }, 'info'),
    },
  },
  desktop_control: {
    description: 'Operate desktop controls, windows, apps, and owned sessions.',
    annotations: mutating,
    actions: {
      click: route('desktop_click', 'local state', { refId }),
      input: route('desktop_input', 'local state', { refId, action: 'set_value', text: 'Example text' }),
      control: route('desktop_control', 'local state', { refId, action: 'check' }),
      press: route('desktop_press', 'local state', { windowId: 'window-id', key: 'Tab', interactionMode: 'headed' }),
      pointer: route('desktop_pointer', 'local state', { refId, action: 'hover', interactionMode: 'headed' }),
      app: route('desktop_app', 'local state', { action: 'launch', app: 'notepad', activate: false }),
      window: route('desktop_window', 'local state', { action: 'focus', windowId: 'window-id', interactionMode: 'headed' }),
      session_start: route('desktop_session', 'local state', { name: 'Example session' }, 'start'),
      session_end: route('desktop_session', 'local state', { sessionId: 'session-id' }, 'end'),
    },
  },
  browser: {
    description: 'Use an authorized browser session on a device.',
    annotations: mutating,
    actions: {
      status: route('browser_status','observe'),
      launch: route('browser_session','local state',{mode:'headless',profile:'ephemeral'},'launch'),
      attach: route('browser_session','local state',{channel:'msedge'},'attach'),
      sessions: route('browser_session','observe',{},'list'),
      tabs: route('browser_tabs','mixed',{sessionId:'session-id',action:'list'}),
      navigate: route('browser_navigate','network',{sessionId:'session-id',tabId:'tab-id',action:'goto',url:'https://example.com/'}),
      snapshot: route('browser_snapshot','observe',{sessionId:'session-id',tabId:'tab-id'}),
      find: route('browser_find','observe',{sessionId:'session-id',tabId:'tab-id',text:'Continue'}),
      read: route('browser_read','observe',{sessionId:'session-id',tabId:'tab-id',ref:'br-00000000-0000-4000-8000-000000000000'}),
      interact: route('browser_interact','local state',{sessionId:'session-id',tabId:'tab-id',action:'click',ref:'br-00000000-0000-4000-8000-000000000000'}),
      evaluate: route('browser_evaluate','mixed',{sessionId:'session-id',tabId:'tab-id',expression:'() => document.title'}),
      wait: route('browser_wait','observe',{sessionId:'session-id',tabId:'tab-id',condition:'text',text:'Complete'}),
      dialog: route('browser_dialog','local state',{sessionId:'session-id',tabId:'tab-id',accept:false}),
      screenshot: route('browser_screenshot','observe',{sessionId:'session-id',tabId:'tab-id'}),
      files: route('browser_files','mixed',{sessionId:'session-id',tabId:'tab-id',action:'list_downloads'}),
      detach: route('browser_session','local state',{sessionId:'session-id'},'detach'),
      close: route('browser_session','local state',{sessionId:'session-id'},'close'),
    },
  },
  network: {
    description: 'Inspect local ports or test DNS, TCP, and TLS connectivity.',
    annotations: { ...mutating, destructiveHint: false },
    actions: {
      ports: route('net_ports', 'observe', { port: 3000 }),
      probe: route('net_probe', 'network', { mode: 'tcp', host: '127.0.0.1', port: 3000 }),
    },
  },
  http: {
    description: 'Make a bounded HTTP request from a device.',
    annotations: mutating,
    actions: {
      request: route('http_request', 'network', { method: 'GET', url: 'http://127.0.0.1:3000/health' }),
    },
  },
  system: {
    description: 'Read device resources and process information.',
    annotations: readOnly,
    actions: {
      snapshot: route('system_snapshot', 'observe'),
      processes: route('system_processes', 'observe', { name: 'node', limit: 20 }),
    },
  },
  transfer: {
    description: 'Upload or download small inline data and manage transfers.',
    annotations: mutating,
    actions: {
      upload: route('transfer_upload', 'local state', { description: 'Upload example bytes', targetPath: path, dataBase64: 'SGVsbG8=' }),
      download: route('transfer_download', 'observe', { description: 'Read example bytes', sourcePath: path, maxBytes: 4096 }),
      status: route('transfer_status', 'observe', { transferId: 'transfer-id' }),
      cancel: route('transfer_cancel', 'local state', { transferId: 'transfer-id' }),
    },
  },
} as const;
