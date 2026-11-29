// Standalone: node scripts/test-browser.mjs (not part of the default unit suite).
// Requires installed Edge and puppeteer-core (local, or PUPPETEER_CORE_PATH to an ESM entry file).
// If the userscript declares a polyfill @resource, WEBMCP_POLYFILL must point to its pinned local file.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
const main = join(repo, 'src/main.js');
const host = '127.0.0.1';
const worldName = 'webmcp-test-manager';

async function listen(server) {
    server.listen(0, host);
    await once(server, 'listening');
    return `http://${host}:${server.address().port}`;
}
async function close(server) {
    if (!server?.listening) return;
    const done = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await done;
}

function childPage(parentOrigin, unrelated) {
    return `<!doctype html><label><input type="checkbox" id="low">Low stock only</label>
        <output id="count"></output><ul></ul><script type="module">
        import {exposeFrameTools} from '/frame-tools.js';
        const count = document.querySelector('#count'), lowOnly = document.querySelector('#low');
        function render() {
            const items = [8,1,7,4,2,5].filter(n => !lowOnly.checked || n <= 2);
            document.querySelector('ul').replaceChildren(...items.map(n => {
                const row = document.createElement('li'); row.textContent = n + ' in stock'; return row;
            }));
            return count.textContent = String(items.length);
        }
        lowOnly.addEventListener('change', render); render();
        const read = {name: ${JSON.stringify(unrelated ? 'unrelated_sentinel' : 'stockroom_count')},
            description: 'Count visible stock items', inputSchema: {type:'object',properties:{}},
            execute: () => count.textContent};
        const filter = {name:'set_low_stock', description:'Show only low-stock items',
            inputSchema:{type:'object',properties:{low:{type:'boolean'}},required:['low']},
            execute: ({low}) => { if (typeof low !== 'boolean') throw Error('Expected a boolean');
                lowOnly.checked = low; return render(); }};
        exposeFrameTools({parentOrigin:${JSON.stringify(parentOrigin)}, tools:${unrelated ? '[read]' : '[read,filter]'}});
        document.body.dataset.ready = 'yes';
    </script>`;
}

async function fixture(servers, adapter) {
    async function serve(handler) {
        const server = createServer(handler);
        servers.push(server);
        return listen(server);
    }
    const app = await serve((req, res) => {
        if (req.url === '/frame-tools.js') return res.writeHead(200, {'Content-Type':'text/javascript'}).end(adapter);
        if (!['/stockroom','/unrelated','/moved'].includes(req.url)) return res.writeHead(404).end();
        // One sibling refuses this parent. The redirected sibling accepts it, but
        // its final origin differs from its iframe src and must never receive a port.
        res.writeHead(200, {'Content-Type':'text/html'}).end(childPage(req.url === '/unrelated' ? app : top, req.url !== '/stockroom'));
    });
    const top = await serve((req, res) => {
        if (req.url === '/redirect') return res.writeHead(302, {Location:`${app}/moved`}).end();
        if (req.url !== '/') return res.writeHead(404).end();
        res.writeHead(200, {'Content-Type':'text/html'}).end(`<!doctype html><title>Stockroom host</title>
            <iframe src="${app}/stockroom"></iframe><iframe src="${app}/unrelated"></iframe><iframe src="/redirect"></iframe>`);
    });
    return {app, top};
}

// Runs only in the isolated userscript world. The page has no Node or GM capability.
function manager(resource) {
    globalThis.GM_addElement = (parent, tag, attributes) => {
        const el = Object.assign(document.createElement(tag), attributes);
        parent.append(el);
        return el;
    };
    globalThis.GM_getResourceText = name => name === 'polyfill' ? resource : undefined;
    const values = new Map();
    globalThis.GM_getValue = (key, fallback) => values.has(key) ? structuredClone(values.get(key)) : fallback;
    globalThis.GM_setValue = (key, value) => { values.set(key, structuredClone(value)); };
    let serial = 0;
    const requests = new Map();
    globalThis.finishGM = (id, event, response) => {
        const details = requests.get(id);
        requests.delete(id);
        details?.[event]?.(response);
    };
    globalThis.GM_xmlhttpRequest = details => {
        const {url, method, headers, data, timeout, responseType} = details;
        const id = ++serial;
        requests.set(id, details);
        globalThis.sendGM(JSON.stringify({id, url, method, headers, data, timeout, responseType}));
    };
}

async function install(page, origins, daemon, source, resource, issues) {
    const cdp = await page.createCDPSession();
    await cdp.send('Page.enable');
    cdp.on('Runtime.exceptionThrown', ({exceptionDetails:e}) => issues.push(e.exception?.description || e.text));
    await cdp.send('Runtime.enable');
    await cdp.send('Runtime.addBinding', {name:'sendGM', executionContextName:worldName});
    let sent = 0;
    cdp.on('Runtime.bindingCalled', async ({name, payload, executionContextId}) => {
        if (name !== 'sendGM') return;
        const req = JSON.parse(payload);
        let event = 'onload', value;
        try {
            assert.equal(req.url, `${daemon}/userscript/channel`, 'GM request outside the test channel');
            ++sent;
            const r = await fetch(req.url, {method:req.method, headers:req.headers, body:req.data,
                redirect:'error', signal:AbortSignal.timeout(req.timeout || 65000)});
            const text = await r.text();
            value = {status:r.status, statusText:r.statusText, responseText:text,
                response:req.responseType === 'json' ? JSON.parse(text || 'null') : text};
        } catch (err) {
            issues.push(`GM request: ${err.message}`);
            event = err.name === 'TimeoutError' ? 'ontimeout' : 'onerror';
            value = {status:0};
        }
        try {
            const result = await cdp.send('Runtime.evaluate', {contextId:executionContextId,
                expression:`finishGM(${JSON.stringify(req.id)},${JSON.stringify(event)},${JSON.stringify(value)})`});
            if (result.exceptionDetails) issues.push(result.exceptionDetails.text);
        } catch (err) { if (!page.isClosed()) issues.push(err.message); }
    });
    const matchFrame = /^\/\/\s*@noframes\b/m.test(source) ? 'self === top && ' : '';
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {worldName,
        source:`if (${matchFrame}${JSON.stringify(origins)}.includes(location.origin)) {\n(${manager})(${JSON.stringify(resource)});\n${source}\n}`});
    return () => sent;
}

// The prompt lives in a closed shadow root, which only the protocol's piercing DOM view can reach.
// The click goes through the input pipeline, so the userscript sees a trusted event like a person's.
async function answerPrompt(page, choice) {
    const cdp = await page.createCDPSession();
    try {
        for (const end = Date.now() + 8000; Date.now() < end; await delay(100)) {
            const {root} = await cdp.send('DOM.getDocument', {depth:-1, pierce:true});
            const find = node => {
                const attrs = node.attributes ?? [];
                for (let i = 0; i < attrs.length; i += 2) if (attrs[i] === 'data-choice' && attrs[i + 1] === choice) return node;
                for (const next of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) { const hit = find(next); if (hit) return hit; }
                return null;
            };
            const button = find(root);
            if (!button) continue;
            const {model} = await cdp.send('DOM.getBoxModel', {backendNodeId:button.backendNodeId});
            const [x1, y1, , , x3, y3] = model.content;
            await page.mouse.click((x1 + x3) / 2, (y1 + y3) / 2);
            return;
        }
        throw new Error(`No approval prompt with a ${choice} button appeared`);
    } finally { await cdp.detach(); }
}

async function run() {
    const {launch} = await import(process.env.PUPPETEER_CORE_PATH ? pathToFileURL(process.env.PUPPETEER_CORE_PATH).href : 'puppeteer-core');
    const executablePath = process.env.EDGE_PATH || join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe');
    const adapter = await readFile(join(repo, 'example/frame-tools.js'), 'utf8');
    const code = await readFile(join(repo, 'userscript/webmcp.user.js'), 'utf8');
    assert.match(code, /\bGM_xmlhttpRequest\b/, 'Expected the new GM transport userscript');
    assert.match(code, /\b4797\b/, 'Default userscript port changed; update the injection override');
    let resource;
    const pin = code.match(/^\/\/\s*@resource\s+polyfill\s+\S+#sha256=([a-f\d]{64})\s*$/m);
    if (pin) {
        assert.ok(process.env.WEBMCP_POLYFILL, 'Set WEBMCP_POLYFILL to the local pinned @resource; this test never downloads it');
        const bytes = await readFile(process.env.WEBMCP_POLYFILL);
        assert.equal(createHash('sha256').update(bytes).digest('hex'), pin[1]);
        resource = bytes.toString('utf8');
    }
    const dir = await mkdtemp(join(process.env.WEBMCP_TEST_TMP || tmpdir(), 'webmcp-browser-'));
    const servers = [], issues = [];
    let bridge, client, browser;
    try {
        const {top, app} = await fixture(servers, adapter);
        // Reserve an unused port. If another process wins the bind race, serve() must
        // fail before any client is started; never fall back to a running daemon.
        const reservation = createServer();
        const daemon = await listen(reservation);
        const port = new URL(daemon).port;
        await close(reservation);
        assert.notEqual(port, '4797');
        const env = {WEBMCP_PORT:port, WEBMCP_HOME:join(dir, 'daemon')};
        Object.assign(process.env, env);
        const {serve} = await import('../src/bridge.js');
        bridge = await serve();
        assert.equal(bridge.address().port, Number(port));
        client = new Client({name:'stockroom-test', version:'1'});
        await client.connect(new StdioClientTransport({command:process.execPath, args:[main,'--mcp'], cwd:repo, env}));
        async function mcp(name, args) {
            const r = await client.callTool({name, arguments:args}, undefined, {timeout:12000});
            assert.ok(!r.isError, `${name}: ${r.content?.[0]?.text}`);
            assert.equal(r.content[0]?.type, 'text');
            return r.content[0].text;
        }
        const list = async () => JSON.parse(await mcp('webmcp_list_tools', {})).tools.map(t => t.name).sort();
        assert.deepEqual(await list(), [], 'isolated daemon must start empty');
        browser = await launch({executablePath, headless:true, pipe:true, userDataDir:join(dir, 'edge'),
            args:['--no-first-run','--disable-sync','--disable-background-networking','--no-proxy-server',
                '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
        const page = await browser.newPage();
        page.on('dialog', d => {issues.push(`Unexpected ${d.type()} dialog`); void d.dismiss();});
        page.on('pageerror', e => issues.push(e.message));
        // Instrument user input and window messages without emulating frame discovery or execution.
        await page.evaluateOnNewDocument(() => {
            window.testClicks = 0;
            window.testWindowReplies = 0;
            window.testConnects = 0;
            window.testPolyfillMessages = 0;
            addEventListener('message', e => {if (typeof e.data === 'string' && e.data.startsWith('webmcp-polyfill:')) ++window.testPolyfillMessages;});
            addEventListener('message', e => {if (e.data?.type === 'webmcp:connect' && e.data.version === 1 && e.ports.length === 1) ++window.testConnects;});
            addEventListener('click', () => ++window.testClicks, true);
            addEventListener('message', e => {if (['catalog','call','result'].includes(e.data?.type)) ++window.testWindowReplies;});
        });
        const sent = await install(page, [top,app], daemon, code.replace(/\b4797\b/g, port), resource, issues);
        await page.goto(top, {waitUntil:'load', timeout:15000});
        const children = page.frames().filter(f => f !== page.mainFrame());
        assert.equal(children.length, 3);
        for (const f of children) await f.waitForSelector('body[data-ready=yes]', {timeout:5000});
        assert.deepEqual(await page.$$eval('iframe', els => els.map(el => el.getAttribute('allow'))), [null,null,null]);
        const stock = children.find(f => f.url() === `${app}/stockroom`);
        const count = () => stock.$eval('#count', el => el.checkVisibility() && el.innerText);
        assert.equal(await count(), '6');
        let names = [];
        const suffixes = ['.stockroom_count', '.set_low_stock'];
        for (const end = Date.now() + 20000; Date.now() < end; await delay(100)) {
            assert.deepEqual(issues, []);
            names = await list();
            if (suffixes.every(s => names.some(n => n.endsWith(s)))) break;
        }
        assert.ok(sent() > 0, 'no GM request reached the test daemon');
        const [read, set] = suffixes.map(s => names.find(n => n.endsWith(s)));
        assert.ok(read && set, `Expected both stockroom tools; last catalog: ${JSON.stringify(names)}`);
        assert.deepEqual(names, [read,set].sort(), 'no unrelated tools may be published');
        const call = (name, args = {}) => mcp('webmcp_call_tool', {name, arguments:args});
        // The first call waits on the prompt. A click inside its arming delay must not count:
        // if it did, the prompt would be gone and the second answer would find no button.
        const first = call(read);
        await answerPrompt(page, 'tab');
        await delay(700);
        await answerPrompt(page, 'tab');
        assert.equal(await first, '6');
        await call(set, {low:true});
        await stock.waitForFunction(() => document.querySelector('#count').innerText === '2', {timeout:5000});
        assert.equal(await count(), '2');
        assert.equal(await call(read), '2');
        assert.deepEqual(await stock.evaluate(() => [document.querySelector('#low').checked, document.querySelectorAll('li').length]), [true, 2]);
        for (const f of children) {
            const connected = await f.evaluate(() => testConnects > 0);
            assert.equal(connected, f.url() !== `${app}/moved`, `Unexpected connect delivery at ${f.url()}`);
        }
        const cli = await promisify(execFile)(process.execPath, [main,'tools','list'], {env:{...process.env,...env}, timeout:10000});
        assert.deepEqual(JSON.parse(cli.stdout).tools.map(t => t.name).sort(), names);
        for (const f of page.frames()) {
            // The early click hit a disabled button, which fires no click event at all.
            const clicks = f === page.mainFrame() ? 1 : 0;
            assert.deepEqual(await f.evaluate(() => [testClicks, testWindowReplies, typeof GM_xmlhttpRequest]), [clicks,0,'undefined']);
            // No document here reads document.modelContext, so the polyfill must stay uninstalled and silent.
            assert.equal(await f.evaluate(() => testPolyfillMessages), 0, `Polyfill messages reached ${f.url()}`);
        }
        // No observer watches the document, so removal and insertion are found through the sweep and the load event.
        const listed = async want => {
            for (const end = Date.now() + 5000; Date.now() < end; await delay(100)) if ((await list()).length === want) return;
            assert.fail(`Expected ${want} tools; last catalog: ${JSON.stringify(await list())}`);
        };
        await page.evaluate(app => document.querySelector(`iframe[src="${app}/stockroom"]`).remove(), app);
        await listed(0);
        await page.evaluate(app => document.body.append(Object.assign(document.createElement('iframe'), {src:`${app}/stockroom`})), app);
        await listed(2);
        assert.deepEqual(issues, []);
        console.log('PASS: isolated Edge, stdio MCP and CLI; one approval for the frame, stockroom 6 → 2, sibling excluded.');
    } finally {
        try { await browser?.close(); }
        finally {
            try { await client?.close(); }
            finally {
                try { await Promise.all([bridge,...servers].map(close)); }
                finally { await rm(dir, {recursive:true, force:true, maxRetries:8, retryDelay:250}); }
            }
        }
    }
}

if (process.env.NODE_TEST_CONTEXT) {
    const {test} = await import('node:test');
    test.skip('Edge integration is opt-in: node scripts/test-browser.mjs', () => {});
} else {
    await run();
}
