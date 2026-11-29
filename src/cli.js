import {control} from './control.js';

export const CLI_USAGE = `webmcp pair ORIGIN
webmcp tools list
webmcp tools call NAME [JSON|-]
webmcp --mcp      Start the stdio MCP interface
webmcp --daemon   Run the local bridge in the foreground
webmcp --help     Show this help

Use the exact name from 'tools list'. Omit JSON for {}, or pass - to read a JSON object from stdin.`;

class UsageError extends Error {}

async function readArguments(value, stdin) {
    if (value === undefined) return {};
    if (value === '-') {
        const chunks = [];
        let size = 0;
        for await (const chunk of stdin) {
            const bytes = Buffer.from(chunk);
            size += bytes.length;
            if (size > 1024 * 1024) throw new UsageError('JSON input on stdin exceeds 1 MiB');
            chunks.push(bytes);
        }
        value = Buffer.concat(chunks).toString('utf8');
    }
    let args;
    try { args = JSON.parse(value); }
    catch { throw new UsageError('Tool arguments must be valid JSON'); }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new UsageError('Tool arguments must be a JSON object');
    }
    return args;
}

// Called with just argv by the executable. Injectable IO/control keeps tests
// independent of a user's daemon, paired sites and token store.
export async function runCli(args, {dispatch = control, stdin = process.stdin,
    stdout = process.stdout, stderr = process.stderr} = {}) {
    try {
        const [command, action, name, json] = args;
        let result;
        if (command === 'pair' && args.length === 2 && action.trim()) {
            result = await dispatch('pair', {origin: action});
        } else if (command === 'tools' && action === 'list' && args.length === 2) {
            result = await dispatch('list', {});
        } else if (command === 'tools' && action === 'call' && name?.trim() && args.length <= 4) {
            result = await dispatch('call', {name, arguments: await readArguments(json, stdin)});
        } else {
            throw new UsageError(CLI_USAGE);
        }
        stdout.write(`${JSON.stringify(result)}\n`);
        return result?.isError === true ? 1 : 0;
    } catch (error) {
        const usage = error instanceof UsageError;
        stderr.write(`${JSON.stringify({error: {code: usage ? 'usage' : 'operation', message: error.message}})}\n`);
        return usage ? 2 : 1;
    }
}
