import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError} from '@modelcontextprotocol/sdk/types.js';
import {control} from './control.js';
import manifest from '../package.json' with {type: 'json'};

const tools = [
    {
        name: 'webmcp_pair',
        description: 'Request a manual pairing token for a specific site origin. Give it only to the user pairing that site.',
        inputSchema: {type: 'object', required: ['origin'], properties: {origin: {type: 'string', minLength: 1}}, additionalProperties: false}
    },
    {
        name: 'webmcp_list_tools',
        description: 'List the page-authored WebMCP tools currently available from paired pages, including their names and input schemas.',
        inputSchema: {type: 'object', properties: {}, additionalProperties: false}
    },
    {
        name: 'webmcp_call_tool',
        description: 'Call a page-authored tool by its exact name from webmcp_list_tools, with arguments matching its input schema.',
        inputSchema: {type: 'object', required: ['name'], properties: {
            name: {type: 'string', minLength: 1}, arguments: {type: 'object'}
        }, additionalProperties: false}
    }
];

function invalid(message) { throw new McpError(ErrorCode.InvalidParams, message); }

export function createMcpServer(dispatch = control) {
    const server = new Server({name: 'WebMCP', version: manifest.version}, {capabilities: {tools: {}}});
    server.setRequestHandler(ListToolsRequestSchema, () => ({tools}));
    server.setRequestHandler(CallToolRequestSchema, async ({params: {name, arguments: args = {}}}) => {
        const tool = tools.find(t => t.name === name);
        if (!tool) invalid(`Unknown MCP tool: ${name}`);
        for (const key of Object.keys(args)) {
            if (!Object.hasOwn(tool.inputSchema.properties, key)) invalid(`Unexpected argument: ${key}`);
        }
        for (const key of tool.inputSchema.required ?? []) {
            if (typeof args[key] !== 'string' || !args[key].trim()) invalid(`Expected a nonempty string for ${key}`);
        }
        if ('arguments' in args && (!args.arguments || typeof args.arguments !== 'object' || Array.isArray(args.arguments))) {
            invalid('Tool arguments must be a JSON object');
        }

        try {
            if (name === 'webmcp_call_tool') return await dispatch('call', {name: args.name, arguments: args.arguments ?? {}});
            const data = name === 'webmcp_pair' ? await dispatch('pair', {origin: args.origin}) : await dispatch('list', {});
            return {content: [{type: 'text', text: JSON.stringify(data)}]};
        } catch (error) {
            return {isError: true, content: [{type: 'text', text: error.message}]};
        }
    });
    return server;
}

export async function runMcpServer() {
    await createMcpServer().connect(new StdioServerTransport());
}
