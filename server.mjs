// Polyfill global fetch/Headers/Request/Response for older Node runtimes
// (some hosting environments only provide Node 16, which lacks these globals).
//
// NOTE: this MUST happen before express / the MCP SDK are imported, because a
// transitive dependency (@hono/node-server) reads globalThis.Headers at module
// load time. Static "import" declarations are hoisted and evaluated before any
// of this file's own top-level statements, so a plain import-then-assign here
// would run too late. Using dynamic import() with top-level await forces the
// polyfill to apply first.
if (typeof globalThis.fetch === 'undefined') {
  const undici = await import('undici');
  globalThis.fetch = undici.fetch;
  globalThis.Headers = undici.Headers;
  globalThis.Request = undici.Request;
  globalThis.Response = undici.Response;
}

// Polyfill the global Web Crypto API (globalThis.crypto) for the same reason:
// the MCP SDK's StreamableHTTPServerTransport calls crypto.randomUUID() at the
// top level of its module, and Node 16 does not expose a global "crypto"
// object (that only became a stable global in Node 19+). Node's built-in
// node:crypto module has provided a spec-compliant "webcrypto" export since
// Node 15, so we just alias it onto globalThis.
if (typeof globalThis.crypto === 'undefined') {
  const nodeCrypto = await import('node:crypto');
  globalThis.crypto = nodeCrypto.webcrypto;
}

// Polyfill the Web Streams API (ReadableStream/WritableStream/TransformStream)
// for the same reason again: Express 5 and its dependencies expect these as
// globals, which only became stable in Node 18+. Node's built-in
// node:stream/web module has provided them since Node 16.5 (experimental)/17.
if (typeof globalThis.ReadableStream === 'undefined') {
  const streamWeb = await import('node:stream/web');
  globalThis.ReadableStream = streamWeb.ReadableStream;
  globalThis.WritableStream = streamWeb.WritableStream;
  globalThis.TransformStream = streamWeb.TransformStream;
}

// A couple more globals that only became stable in Node 17/18+ and that
// various dependencies may touch at import time. Polyfilled defensively so
// we don't have to redeploy again for each one individually.
if (typeof globalThis.structuredClone === 'undefined') {
  const v8 = await import('node:v8');
  globalThis.structuredClone = (value) => v8.deserialize(v8.serialize(value));
}
if (typeof globalThis.MessageChannel === 'undefined') {
  const workerThreads = await import('node:worker_threads');
  globalThis.MessageChannel = workerThreads.MessageChannel;
  globalThis.MessagePort = workerThreads.MessagePort;
}

const { default: express } = await import('express');
const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = await import('zod');

const PORT = process.env.PORT || 3000;
const WEBHOOK_BASE = process.env.BITRIX_WEBHOOK_URL; // e.g. https://portal.bitrix24.ru/rest/28/xxxxxxxx/
const PATH_SECRET = process.env.MCP_PATH_SECRET; // random string, part of the URL path

if (!WEBHOOK_BASE) {
  console.error('FATAL: BITRIX_WEBHOOK_URL env var is not set.');
  process.exit(1);
}
if (!PATH_SECRET) {
  console.error('FATAL: MCP_PATH_SECRET env var is not set.');
  process.exit(1);
}

const ALLOWED_METHOD_PREFIXES = ['crm.', 'task.', 'tasks.', 'user.current', 'profile'];

function isMethodAllowed(method) {
  return ALLOWED_METHOD_PREFIXES.some((p) => method === p || method.startsWith(p));
}

async function bitrixCall(method, params = {}) {
  if (!isMethodAllowed(method)) {
    throw new Error(
      `Method "${method}" is not allowed. Only CRM and Task methods are permitted (crm.*, task.*, tasks.*).`
    );
  }
  const url = `${WEBHOOK_BASE}${method}.json`;
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params || {})
    });
  } catch (networkErr) {
    throw new Error(`Could not reach Bitrix24 (${url}): ${networkErr.message}`);
  }

  const rawText = await resp.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error(
      `Bitrix24 returned a non-JSON response (HTTP ${resp.status}): ${rawText.slice(0, 300)}`
    );
  }

  if (!resp.ok || data.error) {
    throw new Error(
      `Bitrix24 error (HTTP ${resp.status}): ${data.error || 'unknown'} - ${data.error_description || ''}`
    );
  }
  return data;
}

function toolResult(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function errorResult(err) {
  return {
    content: [{ type: 'text', text: `Error: ${err.message || String(err)}` }],
    isError: true
  };
}

const CRM_ENTITIES = ['lead', 'deal', 'contact', 'company'];

function getServer() {
  const server = new McpServer(
    { name: 'bitrix24-bridge', version: '1.0.0' },
    { capabilities: {} }
  );

  server.registerTool(
    'bitrix24_call',
    {
      title: 'Bitrix24: raw REST call',
      description:
        'Call any Bitrix24 REST API method directly (advanced/escape hatch). Only crm.*, task.*, tasks.*, user.current and profile methods are allowed. ' +
        'Examples of method: "crm.lead.list", "crm.deal.add", "crm.contact.update", "tasks.task.list", "task.item.add". ' +
        'params is passed as-is as the JSON body of the REST call (filter, select, fields, order, start, id, etc. per Bitrix24 REST docs).',
      inputSchema: {
        method: z.string().describe('Bitrix24 REST method name, e.g. "crm.lead.list"'),
        params: z.record(z.any()).optional().describe('Parameters object for the method call')
      }
    },
    async ({ method, params }) => {
      try {
        const data = await bitrixCall(method, params || {});
        return toolResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'bitrix24_list_crm',
    {
      title: 'Bitrix24: list CRM records',
      description: `List CRM records for an entity (${CRM_ENTITIES.join(', ')}) with optional filter/select/order/pagination.`,
      inputSchema: {
        entity: z.enum(CRM_ENTITIES).describe('CRM entity type'),
        filter: z.record(z.any()).optional().describe('Bitrix24 filter object, e.g. {"STAGE_ID": "NEW"}'),
        select: z.array(z.string()).optional().describe('Fields to return, e.g. ["ID","TITLE","STAGE_ID"]'),
        order: z.record(z.string()).optional().describe('Sort order, e.g. {"ID": "DESC"}'),
        start: z.number().optional().describe('Pagination offset (multiples of 50)')
      }
    },
    async ({ entity, filter, select, order, start }) => {
      try {
        const data = await bitrixCall(`crm.${entity}.list`, { filter, select, order, start });
        return toolResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'bitrix24_get_crm',
    {
      title: 'Bitrix24: get one CRM record',
      description: `Get a single CRM record by ID for an entity (${CRM_ENTITIES.join(', ')}).`,
      inputSchema: {
        entity: z.enum(CRM_ENTITIES).describe('CRM entity type'),
        id: z.union([z.string(), z.number()]).describe('Record ID')
      }
    },
    async ({ entity, id }) => {
      try {
        const data = await bitrixCall(`crm.${entity}.get`, { id });
        return toolResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'bitrix24_add_crm',
    {
      title: 'Bitrix24: create a CRM record',
      description: `Create a new CRM record for an entity (${CRM_ENTITIES.join(', ')}). "fields" follows Bitrix24 field names, e.g. {"TITLE": "New lead", "NAME": "Ivan"}.`,
      inputSchema: {
        entity: z.enum(CRM_ENTITIES).describe('CRM entity type'),
        fields: z.record(z.any()).describe('Fields for the new record')
      }
    },
    async ({ entity, fields }) => {
      try {
        const data = await bitrixCall(`crm.${entity}.add`, { fields });
        return toolResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'bitrix24_update_crm',
    {
      title: 'Bitrix24: update a CRM record',
      description: `Update an existing CRM record by ID for an entity (${CRM_ENTITIES.join(', ')}).`,
      inputSchema: {
        entity: z.enum(CRM_ENTITIES).describe('CRM entity type'),
        id: z.union([z.string(), z.number()]).describe('Record ID'),
        fields: z.record(z.any()).describe('Fields to update')
      }
    },
    async ({ entity, id, fields }) => {
      try {
        const data = await bitrixCall(`crm.${entity}.update`, { id, fields });
        return toolResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'bitrix24_list_tasks',
    {
      title: 'Bitrix24: list tasks',
      description: 'List tasks with optional filter/select/order/pagination (tasks.task.list).',
      inputSchema: {
        filter: z.record(z.any()).optional().describe('Filter object, e.g. {"RESPONSIBLE_ID": 28, "STATUS": 2}'),
        select: z.array(z.string()).optional().describe('Fields to return'),
        order: z.record(z.string()).optional().describe('Sort order, e.g. {"ID": "DESC"}'),
        start: z.number().optional().describe('Pagination offset')
      }
    },
    async ({ filter, select, order, start }) => {
      try {
        const data = await bitrixCall('tasks.task.list', {
          filter,
          select,
          order,
          start
        });
        return toolResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'bitrix24_add_task',
    {
      title: 'Bitrix24: create a task',
      description: 'Create a new task (tasks.task.add). "fields" e.g. {"TITLE": "Call client", "RESPONSIBLE_ID": 28, "DEADLINE": "2026-08-20T18:00:00+03:00"}.',
      inputSchema: {
        fields: z.record(z.any()).describe('Task fields')
      }
    },
    async ({ fields }) => {
      try {
        const data = await bitrixCall('tasks.task.add', { fields });
        return toolResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'bitrix24_update_task',
    {
      title: 'Bitrix24: update a task',
      description: 'Update an existing task by ID (tasks.task.update).',
      inputSchema: {
        id: z.union([z.string(), z.number()]).describe('Task ID'),
        fields: z.record(z.any()).describe('Fields to update')
      }
    },
    async ({ id, fields }) => {
      try {
        const data = await bitrixCall('tasks.task.update', { taskId: id, fields });
        return toolResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'bitrix24_complete_task',
    {
      title: 'Bitrix24: mark a task complete',
      description: 'Mark a task as completed by ID (tasks.task.complete).',
      inputSchema: {
        id: z.union([z.string(), z.number()]).describe('Task ID')
      }
    },
    async ({ id }) => {
      try {
        const data = await bitrixCall('tasks.task.complete', { taskId: id });
        return toolResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return server;
}

const app = express();
app.use(express.json());

app.get('/', (req, res) => {
  res.status(200).send('Bitrix24 MCP bridge is running.');
});

// The path secret acts as a simple bearer credential since Claude's custom
// connector UI has no field for custom headers. Keep this URL private.
const mcpPath = `/mcp/${PATH_SECRET}`;

app.post(mcpPath, async (req, res) => {
  const server = getServer();
  try {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    res.on('close', () => {
      transport.close();
      server.close();
    });
  } catch (err) {
    console.error('Error handling MCP request:', err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null
      });
    }
  }
});

app.get(mcpPath, (req, res) => {
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed.' },
    id: null
  });
});

app.delete(mcpPath, (req, res) => {
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed.' },
    id: null
  });
});

// Anything under /mcp/ with a wrong secret gets a generic 404 (no hint that /mcp exists).
app.all('/mcp/*splat', (req, res) => {
  res.status(404).send('Not found');
});

app.listen(PORT, () => {
  console.log(`Bitrix24 MCP bridge listening on port ${PORT}`);
});
