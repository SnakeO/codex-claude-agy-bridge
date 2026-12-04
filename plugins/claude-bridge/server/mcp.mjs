/**
 * A minimal MCP server over stdio: newline-delimited JSON-RPC 2.0, tools only.
 * Small enough to ship without dependencies, since Codex installs plugins without running npm.
 */

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_RUNNING_CALLS = 64;

/**
 * tools: [{ name, description, inputSchema, annotations?, handler(args, { meta, signal }) -> string }]
 * A handler's thrown error becomes an `isError` result, so the model sees the message.
 */
export function createMcpServer({ name, version, instructions, tools, input = process.stdin, output = process.stdout, onClose }) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  /** request id -> AbortController of a running tool call, for notifications/cancelled */
  const running = new Map();
  let closed = false;

  const send = (message) => output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const reply = (id, result) => send({ id, result });
  const fail = (id, code, message) => send({ id, error: { code, message } });

  async function callTool(id, params) {
    if (running.has(id)) return fail(id, -32600, 'A request with this id is already running.');
    if (running.size >= MAX_RUNNING_CALLS) return fail(id, -32000, 'Too many concurrent tool calls.');
    const tool = byName.get(params?.name);
    if (!tool) return fail(id, -32602, `Unknown tool: ${params?.name}`);
    for (const [field, value] of [['arguments', params.arguments], ['_meta', params._meta]]) {
      if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) {
        return fail(id, -32602, `${field} must be an object.`);
      }
    }
    const controller = new AbortController();
    running.set(id, controller);
    let result;
    try {
      const text = await tool.handler(params.arguments ?? {}, { meta: params._meta ?? {}, signal: controller.signal });
      result = { content: [{ type: 'text', text }] };
    } catch (err) {
      result = { content: [{ type: 'text', text: err?.message ?? String(err) }], isError: true };
    } finally {
      running.delete(id);
    }
    // A cancelled request gets no response
    if (!controller.signal.aborted && !closed) reply(id, result);
  }

  function handle(message) {
    if (!message || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return fail(null, -32600, 'Invalid Request');
    }
    const { id, method, params } = message;
    const isRequest = id !== undefined && id !== null;
    if (isRequest && typeof id !== 'string' && typeof id !== 'number') return fail(null, -32600, 'Invalid request id.');
    // tools/call notifications must never perform a side effect without a response id.
    if (!isRequest && !method.startsWith('notifications/')) return;
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        return reply(id, {
          protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name, version },
          ...(instructions && { instructions }),
        });
      }
      case 'ping':
        return reply(id, {});
      case 'tools/list':
        return reply(id, {
          tools: tools.map(({ name, description, inputSchema, annotations }) => ({
            name,
            description,
            inputSchema,
            ...(annotations && { annotations }),
          })),
        });
      case 'tools/call':
        return void callTool(id, params);
      case 'notifications/cancelled':
        return void running.get(params?.requestId)?.abort();
      default:
        // Other notifications (initialized, roots changed...) need nothing
        if (isRequest) fail(id, -32601, `Method not found: ${method}`);
    }
  }

  function handleLine(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return send({ id: null, error: { code: -32700, message: 'Parse error' } });
    }
    handle(message);
  }

  // Bound unfinished lines too; readline buffers until a newline without a size limit.
  let chunks = [];
  let bytes = 0;
  let dropping = false;
  function onData(chunk) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < buffer.length) {
      const newline = buffer.indexOf(10, offset);
      const end = newline === -1 ? buffer.length : newline;
      const part = buffer.subarray(offset, end);
      if (!dropping) {
        bytes += part.length;
        if (bytes > MAX_FRAME_BYTES) {
          dropping = true;
          chunks = [];
          fail(null, -32600, 'Request exceeds the 1 MiB frame limit.');
        } else chunks.push(part);
      }
      if (newline === -1) break;
      if (!dropping) handleLine(Buffer.concat(chunks, bytes).toString('utf8'));
      chunks = [];
      bytes = 0;
      dropping = false;
      offset = newline + 1;
    }
  }
  function close() {
    if (closed) return;
    closed = true;
    input.removeListener('data', onData);
    input.removeListener('end', close);
    input.removeListener('error', close);
    chunks = [];
    for (const controller of running.values()) controller.abort();
    onClose?.();
  }
  input.on('data', onData);
  input.once('end', close);
  input.once('error', close);

  return { close };
}
