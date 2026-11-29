import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {runCli} from '../src/cli.js';
import {createMcpServer} from '../src/server.js';

const origin = 'https://calendar.example';
const tool = {name: 'calendar-day', description: 'Get a day', inputSchema: {type: 'object'}};
const catalog = {tools: [tool]};
const pairing = {origin, token: 'example-token', server: 'example-server'};
const content = {content: [{type: 'text', text: 'Monday'}]};

async function invoke(args, dispatch, input = []) {
    let out = '', err = '';
    const status = await runCli(args, {dispatch, stdin: Readable.from(input),
        stdout: {write: s => { out += s; }}, stderr: {write: s => { err += s; }}});
    return {status, out: out ? JSON.parse(out) : null, err: err ? JSON.parse(err) : null};
}

test('CLI and MCP wrappers use identical operations and preserve results', async () => {
    const calls = [];
    const dispatch = async (op, params) => {
        calls.push([op, params]);
        return {list: catalog, pair: pairing, call: content}[op];
    };
    const server = createMcpServer(dispatch);
    const client = new Client({name: 'test', version: '1'}, {capabilities: {}});
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    try {
        await client.connect(a);
        const wrappers = (await client.listTools()).tools;
        assert.deepEqual(wrappers.map(t => t.name), ['webmcp_pair', 'webmcp_list_tools', 'webmcp_call_tool']);
        assert.deepEqual(calls, []); // MCP discovery is a snapshot of stable wrappers.
        for (const [argv, name, args, expected, op, params] of [
            [['pair', origin], 'webmcp_pair', {origin}, pairing, 'pair', {origin}],
            [['tools', 'list'], 'webmcp_list_tools', {}, catalog, 'list', {}],
            [['tools', 'call', tool.name, '{"day":1}'], 'webmcp_call_tool', {name: tool.name, arguments: {day: 1}}, content, 'call', {name: tool.name, arguments: {day: 1}}],
            [['tools', 'call', tool.name], 'webmcp_call_tool', {name: tool.name}, content, 'call', {name: tool.name, arguments: {}}]
        ]) {
            assert.deepEqual(await invoke(argv, dispatch), {status: 0, out: expected, err: null});
            const reply = await client.callTool({name, arguments: args});
            assert.deepEqual(op === 'call' ? reply : JSON.parse(reply.content[0].text), expected);
            assert.deepEqual(calls.splice(0), [[op, params], [op, params]]);
        }
        await assert.rejects(client.callTool({name: 'webmcp_call_tool', arguments: {name: 'a', arguments: []}}), /JSON object/);
        await assert.rejects(client.callTool({name: 'webmcp_pair', arguments: {}}), /origin/);
        await assert.rejects(client.callTool({name: 'webmcp_list_tools', arguments: {debug: true}}), /Unexpected argument/);
        await assert.rejects(client.callTool({name: '_webmcp_define-mcp-tool'}), /Unknown MCP tool/);
        assert.deepEqual(calls, []);
    } finally { await client.close(); }
});

test('CLI accepts JSON from stdin, including split UTF-8 characters', async () => {
    const bytes = Buffer.from('{"label":"é"}');
    const split = bytes.indexOf(0xc3) + 1;
    const reply = await invoke(['tools', 'call', tool.name, '-'], async (op, params) => params,
        [bytes.subarray(0, split), bytes.subarray(split)]);
    assert.deepEqual(reply, {status: 0, out: {name: tool.name, arguments: {label: 'é'}}, err: null});
});

test('CLI rejects invalid usage before dispatching', async () => {
    let count = 0;
    const dispatch = () => { count++; };
    for (const argv of [[], ['pair'], ['pair', ''], ['tools', 'list', 'extra'], ['tools', 'call'],
        ['tools', 'call', 'n', '{}', 'extra'], ['prompts', 'list'], ['sampling', 'create'],
        ...['[]', 'false', 'null', '1', '{invalid', '"text"', '-'].map(v => ['tools', 'call', 'n', v])]) {
        const reply = await invoke(argv, dispatch);
        assert.equal(reply.status, 2);
        assert.equal(reply.out, null);
        assert.equal(reply.err.error.code, 'usage');
    }
    assert.equal(count, 0);
});

test('CLI distinguishes control failures from page tool errors', async () => {
    const pageError = {isError: true, content: [{type: 'text', text: 'Day not found'}]};
    assert.deepEqual(await invoke(['tools', 'call', 'n'], () => pageError), {status: 1, out: pageError, err: null});
    assert.deepEqual(await invoke(['tools', 'list'], () => { throw new Error('Not authorized'); }),
        {status: 1, out: null, err: {error: {code: 'operation', message: 'Not authorized'}}});
});
