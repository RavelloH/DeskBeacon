import { z } from 'zod';
import { BATCH_TOOL_NAMES, PROTOCOL_VERSION, TOOL_NAMES, batchBindingType, v2BatchFields, v2CallFields, toolInputSchemas,
  type BatchToolName, type ToolName } from '@deskbeacon/protocol';
import type { Tool } from '@modelcontextprotocol/server';
import { AGENT_SCOPE } from './oauth-scopes.js';
import { domains, readOnly, type Action, type Args } from './mcp-actions.js';
import { operationDescriptions } from './mcp-operation-descriptions.js';
import { REMOTE_DESCRIPTION, remoteHelp, remoteTool } from './remote-transfer-contract.js';

type Domain = keyof typeof domains;
const domainNames = Object.keys(domains) as Domain[];
const legacyNames = new Set<string>(TOOL_NAMES.filter(name=>!name.startsWith('browser_')));
const batchNames = new Set<string>(BATCH_TOOL_NAMES);
const deviceId = z.string().trim().min(1).max(128);
const actionName = z.string().min(1).max(64);
const argsSchema = z.record(z.string(), z.unknown());
const envelope = z.strictObject({ action: actionName, deviceId: deviceId.optional(), args: argsSchema.optional() });
const helpSchema = z.strictObject({ tool: actionName.optional(), action: actionName.optional() });
const batchCall = z.strictObject({
  id: z.string().min(1).max(64),
  tool: actionName,
  action: actionName,
  args: argsSchema.optional(),
  ...v2CallFields,
});
const batchSchema = toolInputSchemas.batch;
const batchArgs = z.strictObject({
  description: batchSchema.shape.description,
  stages: z.array(z.strictObject({
    parallel: z.boolean().optional(),
    failFast: z.boolean().optional(),
    calls: z.array(batchCall).min(1).max(6),
  })).min(1).max(6),
  maxResultBytes: batchSchema.shape.maxResultBytes.optional(),
  ...v2BatchFields,
});

function isDomain(name: string): name is Domain {
  return Object.hasOwn(domains, name);
}

function lookup(name: string, action: string): Action | undefined {
  if (!isDomain(name)) return undefined;
  const actions: Record<string, Action> = domains[name].actions;
  return Object.hasOwn(actions, action) ? actions[action] : undefined;
}

function problem(code: string, message: string) {
  return { isError: true as const, code, message };
}

function invalid(name: string, action: string, message: string) {
  return problem('INVALID_INPUT', message + ' Call help with tool="' + name + '" and action="' + action + '".');
}

type ToolError = ReturnType<typeof problem>;
type Dispatch = { operation: ToolName; input: unknown };

function validateAction(name: string, action: string, definition: Action, id: string | undefined, args: Args): Dispatch | ToolError {
  if (Object.hasOwn(args, 'deviceId') || (definition.fixedAction && Object.hasOwn(args, 'action'))) {
    return invalid(name, action, 'Reserved field in args.');
  }
  if (needsDestination(definition) && !Object.hasOwn(args, 'destination')) {
    return invalid(name, action, 'destination is required.');
  }
  const input = {
    ...args,
    ...(id !== undefined && { deviceId: id }),
    ...(definition.fixedAction && { action: definition.fixedAction }),
  };
  const parsed = toolInputSchemas[definition.operation].safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue => issue.path.join('.') + ': ' + issue.message).join('; ');
    return invalid(name, action, issues.slice(0, 600));
  }
  return { operation: definition.operation, input: parsed.data };
}

function normalizeBatch(id: string | undefined, args: Args): Dispatch | ToolError {
  const parsed = batchArgs.safeParse(args);
  if (!parsed.success) return invalid('batch', 'run', 'Invalid batch arguments.');
  const stages = [];
  for (const stage of parsed.data.stages) {
    const calls = [];
    for (const call of stage.calls) {
      const route = lookup(call.tool, call.action);
      if (!route || !batchNames.has(route.operation)) {
        return invalid('batch', 'run', 'A call selects an action outside the batch allowlist.');
      }
      const args = { ...call.args };
      for (const binding of call.bindings ?? []) {
        if (batchBindingType(route.operation as BatchToolName, binding.field) !== binding.type || Object.hasOwn(args, binding.field))
          return invalid('batch', 'run', 'Invalid input field for a batch reference.');
        // Validate every literal field now. The resolved value is validated
        // against the action schema again immediately before execution.
        args[binding.field] = binding.type === 'number' ? 1 : 'file';
      }
      const converted = validateAction(call.tool, call.action, route, id, args);
      if ('isError' in converted) return converted;
      const { deviceId: _, ...input } = converted.input as Args;
      for (const binding of call.bindings ?? []) delete input[binding.field];
      calls.push({ id: call.id, tool: route.operation, input,
        bindings: call.bindings, when: call.when, select: call.select });
    }
    stages.push({ ...stage, calls });
  }
  const canonical = batchSchema.safeParse({ ...parsed.data, deviceId: id, stages });
  if (!canonical.success) return invalid('batch', 'run', canonical.error.issues.map(issue => issue.message).join(' ').slice(0, 400));
  return { operation: 'batch', input: canonical.data };
}

export function resolveMcpCall(name: string, input: Args): Dispatch | ToolError {
  const hasAction = Object.hasOwn(input, 'action');
  const hasArgs = Object.hasOwn(input, 'args');
  const legacyDesktop = name === 'desktop_control' && !hasArgs &&
    !(typeof input.action === 'string' && lookup('desktop_control', input.action));
  const legacyBatch = name === 'batch' && !hasAction && !hasArgs;
  if (legacyNames.has(name) && (!isDomain(name) || legacyDesktop || legacyBatch)) {
    return { operation: name as ToolName, input };
  }
  if (!isDomain(name)) return problem('UNKNOWN_TOOL', 'Tool does not exist. Call help to list available tools.');
  const parsed = envelope.safeParse(input);
  if (!parsed.success) return problem('INVALID_INPUT', 'Expected action, optional args, and deviceId for device actions.');
  const { action, deviceId: id, args = {} } = parsed.data;
  const definition = lookup(name, action);
  if (!definition) return problem('UNKNOWN_ACTION', 'Action does not exist. Call help with tool="' + name + '".');
  const deviceRequired = definition.operation !== 'device_list';
  if (deviceRequired && !id) return invalid(name, action, 'deviceId is required.');
  if (!deviceRequired && id) return invalid(name, action, 'This action does not take a deviceId.');
  if (name === 'batch') return normalizeBatch(id, args);
  return validateAction(name, action, definition, id, args);
}

const helpDescription = 'Discover tools, actions, exact arguments, and examples.';
export function listMcpTools(withRemote = false): Tool[] {
  return [
    { name: 'help', description: helpDescription, inputSchema: z.toJSONSchema(helpSchema) as Tool['inputSchema'], annotations: readOnly },
    ...domainNames.map(name => {
      const { description, annotations, actions } = domains[name];
      const hasServerAction = Object.values(actions).some(action => action.operation === 'device_list');
      const inputSchema: Tool['inputSchema'] = {
        type: 'object',
        properties: {
          action: { type: 'string', enum: Object.keys(actions) },
          deviceId: { type: 'string' },
          args: { type: 'object' },
        },
        required: hasServerAction ? ['action'] : ['action', 'deviceId'],
        additionalProperties: false,
      };
      return { name, description, inputSchema, annotations };
    }),
    ...(withRemote ? [remoteTool()] : []),
  ];
}

const versions = { schemaVersion: '2', toolCatalogVersion: '2' };

function needsDestination({ operation, fixedAction }: Action) {
  return operation === 'fs_manage' && ['copy', 'move', 'rename'].includes(fixedAction ?? '');
}

function describeArgs(definition: Action) {
  const { operation, fixedAction } = definition;
  if (operation === 'batch') return z.toJSONSchema(batchArgs, { io: 'input' });
  const source = operation === 'fs_archive'
    ? toolInputSchemas.fs_archive.options.find(schema => schema.shape.action.value === fixedAction)!
    : operation === 'browser_session'&&fixedAction
      ? toolInputSchemas.browser_session.options.find(schema=>schema.shape.action.value===fixedAction)!
    : toolInputSchemas[operation];
  const json = z.toJSONSchema(source, { io: 'input' });
  const exclude = (key: string) => key === 'deviceId' || (key === 'action' && fixedAction);
  const clean = (schema: typeof json): typeof json => {
    const { properties, required, oneOf, anyOf, ...other } = schema;
    return {
      ...other,
      ...(properties && { properties: Object.fromEntries(Object.entries(properties).filter(([key]) => !exclude(key))) }),
      ...(required && { required: required.filter(key => !exclude(key)) }),
      ...(oneOf && { oneOf: oneOf.map(branch => clean(branch as typeof json)) }),
      ...(anyOf && { anyOf: anyOf.map(branch => clean(branch as typeof json)) }),
    };
  };
  const args = clean(json);
  if (needsDestination(definition)) args.required = [...(args.required ?? []), 'destination'];
  return args;
}

function availability(tool: Domain, action: string, deviceRequired: boolean): string {
  if (tool === 'desktop' && action === 'screenshot') {
    return 'Requires a screen backend. App and window targeting require the device desktop backend.';
  }
  if (tool === 'desktop' || tool === 'desktop_control') {
    return 'Requires a desktop-capable device and interactive OS session. Input depends on the platform and the device policy.';
  }
  if(tool==='browser')return 'Requires a supported Device Runtime. Call browser status for installed modes and approval requirements.';
  return deviceRequired ? 'Requires device support for this operation. OS capabilities may vary.' : 'Runs on the server.';
}

export function getMcpHelp(input: unknown, withRemote = false): Args {
  const parsed = helpSchema.safeParse(input);
  if (!parsed.success) return problem('INVALID_INPUT', 'Expected optional tool and action names.');
  const { tool, action } = parsed.data;
  if (!tool) {
    if (action) return problem('INVALID_INPUT', 'Specify tool when looking up an action.');
    return {
      ...versions,
      tools: listMcpTools(withRemote).map(({ name, description }) => ({ name, description })),
      next: 'Call help with tool, then with tool and action.',
    };
  }
  if (tool === 'help' && !action) {
    return { ...versions, tool, description: helpDescription, inputSchema: z.toJSONSchema(helpSchema) };
  }
  if (tool === 'remote_transfer') {
    if (!withRemote) return problem('REMOTE_TRANSFER_NOT_CONFIGURED', 'Remote transfer storage is not configured.');
    const help = remoteHelp(action);
    return help
      ? { ...versions, tool, description: REMOTE_DESCRIPTION, ...help }
      : problem('UNKNOWN_ACTION', 'Action does not exist. Call help with tool only.');
  }
  if (!isDomain(tool)) return problem('UNKNOWN_TOOL', 'Tool does not exist. Call help without arguments.');
  const { description, actions } = domains[tool];
  if (!action) return {
    ...versions, tool, description,
    actions: Object.entries(actions).map(([action, definition]) => ({
      action, summary: operationDescriptions[definition.operation], effect: definition.effect,
    })),
  };
  const definition = lookup(tool, action);
  if (!definition) return problem('UNKNOWN_ACTION', 'Action does not exist. Call help with tool only.');
  const deviceRequired = definition.operation !== 'device_list';
  return {
    ...versions,
    tool,
    action,
    description: operationDescriptions[definition.operation],
    authorization: AGENT_SCOPE,
    effect: definition.effect,
    deviceIdRequired: deviceRequired,
    ...(deviceRequired && { deviceProtocolVersion: PROTOCOL_VERSION }),
    availability: availability(tool, action, deviceRequired),
    argsSchema: describeArgs(definition),
    example: { action, ...(deviceRequired && { deviceId: 'device-id' }), args: definition.example },
    result: definition.operation === 'screen_capture'||definition.operation==='browser_screenshot' ? 'One MCP image and structured capture metadata.' :
      'The operation returns structured data or an error. Honor cursors and truncation when present.',
    recovery: deviceRequired
      ? 'On DEVICE_OFFLINE check device.list. On INVALID_INPUT use this schema. Check operation history or observed state before retrying a side effect.'
      : 'On INVALID_INPUT use this schema.',
  };
}
