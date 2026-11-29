import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {request} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';

let address, control, serve, temp;
before(async () => {
	temp = await mkdtemp(join(tmpdir(),'webmcp-channel-'));
	const probe = createServer().listen(0,'127.0.0.1'); await once(probe,'listening');
	process.env.WEBMCP_PORT = String(probe.address().port); process.env.WEBMCP_HOME = temp;
	await new Promise(resolve => probe.close(resolve));
	({address,control} = await import('../src/control.js'));
	({serve} = await import('../src/bridge.js'));
});
after(async () => rm(temp,{recursive:true,force:true}));
// A short hold keeps the tests that poll an idle page fast; the hold tests set their own.
async function start(t, options) {
	const server = await serve({pollHoldMs:20,...options});
	t.after(async () => {server.closeAllConnections(); await new Promise(resolve => server.close(resolve));});
	assert.equal(server.address().address,'127.0.0.1');
}
const origin = 'https://example.test', tools = [{name:'status',description:'Return status'}];
const open = {op:'open',origin,tools};
const headers = {'Content-Type':'application/json','X-WebMCP-Client':'userscript-v1'};
function post(msg, options = {}) {
	return fetch(`http://${address}/userscript/channel`, {method:'POST',headers,body:JSON.stringify(msg),...options});
}
async function ok(msg, options) {
	const res = await post(msg,options);
	assert.equal(res.status,200); assert.equal(res.headers.get('access-control-allow-origin'),null);
	return res.json();
}
async function nextCall(session) {
	for (let i=0;i<10;i++) {
		const {call} = await ok({op:'poll',session});
		if (call) return call;
		await delay(10);
	}
	assert.fail('Control call not delivered');
}

test('only extension-style loopback POSTs can open the channel', async t => {
	await start(t);
	for (const options of [
		{headers:{'Content-Type':'application/json'}}, {headers:{...headers,'X-WebMCP-Client':'wrong'}},
		{method:'OPTIONS'}, {method:'GET',body:undefined},
		...['', 'null', origin, `http://${address}`].map(Origin => ({headers:{...headers,Origin}})),
		...['','same-site','same-origin','cross-site'].map(site => ({headers:{...headers,'Sec-Fetch-Site':site}})),
	]) {
		const res = await post(open,options);
		assert.equal(res.status,403,JSON.stringify(options));
		assert.ok(![...res.headers.keys()].some(k => k.startsWith('access-control-')));
	}
	// fetch may replace Host with the URL authority; send the actual wire header.
	const wrongHost = request(`http://${address}/userscript/channel`,{method:'POST',headers:{...headers,Host:'attacker.test'}});
	const response = once(wrongHost,'response'); wrongHost.end(JSON.stringify(open));
	const [res] = await response; assert.equal(res.statusCode,403); res.resume();
	assert.deepEqual(await control('list'),{tools:[]});
	assert.equal((await post(open,{headers:{...headers,'Content-Type':'text/plain'}})).status,415);
	const {session} = await ok({...open,origin:'http://localhost:8080'}, {headers:{...headers,'Sec-Fetch-Site':'none'}});
	assert.match(session,/^[a-f0-9]{64}$/);
	assert.deepEqual(await ok({op:'poll',session}),{call:null});
});

test('only extension Origins get the channel cross-site exception', async t => {
	await start(t);
	for (const Origin of ['chrome-extension://dhdgffkkebhmkfjojejmpbldmpobfkfo','chrome-extension://jinjaccalgkegednnccohejagnlnfdag',
		'moz-extension://0b6e1d2c-7f3a-4e59-9c1d-2a8f4b6e3c71','safari-web-extension://4f2c9a71-6d3e-4b8a-9f10-7c5e2d8a1b34']) {
		const id = Origin.split('://')[1];
		const options = {headers:{...headers,Origin,'Sec-Fetch-Site':'cross-site'}};
		const {session} = await ok(open,options);
		assert.deepEqual(await ok({op:'poll',session},options),{call:null});
		await ok({op:'close',session},options);
		for (const invalid of [`https://${id}`,`${Origin}/`,`${Origin}.test`,`${Origin}:80`,'chrome://extensions','null',origin]) {
			assert.equal((await post(open,{headers:{...options.headers,Origin:invalid}})).status,403);
		}
		assert.equal((await post(open,{headers:{Origin,'Sec-Fetch-Site':'cross-site','Content-Type':'application/json'}})).status,403);
		const preflight = await post(open,{...options,method:'OPTIONS'});
		assert.equal(preflight.status,403); assert.equal(preflight.headers.get('access-control-allow-origin'),null);
		const identify = await fetch(`http://${address}/identify/${'a'.repeat(48)}`,{headers:{Origin}});
		assert.equal(identify.status,403);
	}
});

test('install serves only the exact bundled script on the loopback Host', async t => {
	await start(t);
	const url = `http://${address}/install/webmcp.user.js`;
	const expected = await readFile(new URL('../userscript/webmcp.user.js',import.meta.url));
	const res = await fetch(url);
	assert.equal(res.status,200); assert.equal(res.headers.get('content-type'),'text/javascript; charset=utf-8');
	assert.deepEqual(Buffer.from(await res.arrayBuffer()),expected);
	assert.ok(![...res.headers.keys()].some(k => k.startsWith('access-control-') || k.startsWith('x-webmcp-') || k === 'set-cookie'));
	for (const [target,options] of [[url,{method:'POST'}],[url,{method:'OPTIONS'}],[url,{headers:{Origin:origin}}],
		[`${url}?file=control.key`,{}],[`http://${address}/install/other.user.js`,{}],
		[`http://${address}/control`,{method:'POST',headers:{Origin:origin}}],[`http://${address}/page`,{}]]) {
		assert.equal((await fetch(target,options)).status,403);
	}
	const wrongHost = request(url,{headers:{Host:'attacker.test'}});
	const response = once(wrongHost,'response'); wrongHost.end();
	const [denied] = await response; assert.equal(denied.statusCode,403); denied.resume();
});

test('parallel same-origin opens are isolated and route through authenticated control', async t => {
	await start(t);
	const [{session:a},{session:b}] = await Promise.all([ok(open),ok(open)]);
	assert.notEqual(a,b);
	const list = await control('list');
	assert.equal(list.tools.length,2); assert.doesNotMatch(JSON.stringify(list), new RegExp(`${a}|${b}`));
	assert.ok(list.tools.every(tool => tool.origin === origin && tool.name.endsWith(':status')));
	assert.notEqual(list.tools[0].name,list.tools[1].name);
	const name = list.tools[0].name;
	// Completion order of concurrent opens is not part of the protocol.
	const pending = control('call',{name,arguments:{n:4}});
	let owner, other, call;
	for (let i=0;i<10 && !call;i++) {
		for (const session of [a,b]) {
			({call} = await ok({op:'poll',session}));
			if (call) {owner = session; other = session === a ? b : a; break;}
		}
		if (!call) await delay(10);
	}
	assert.ok(call); assert.deepEqual(call,{id:call.id,name:'status',arguments:{n:4}});
	assert.deepEqual(await ok({op:'poll',session:owner}),{call:null});
	const result = {op:'result',id:call.id,session:owner,text:'ok'};
	assert.equal((await post({...result,session:other})).status,404);
	assert.equal((await post({...result,error:'also an error'})).status,400);
	assert.deepEqual(await ok(result),{ok:true});
	assert.deepEqual(await pending,{content:[{type:'text',text:'ok'}]});
	assert.equal((await post(result)).status,404);
	const failed = control('call',{name});
	const {id} = await nextCall(owner);
	await ok({op:'result',session:owner,id,error:'unavailable'});
	assert.deepEqual(await failed,{content:[{type:'text',text:'unavailable'}],isError:true});
	for (const op of ['list','call']) assert.equal((await post({op,session:owner})).status,400);
	assert.equal((await post({op:'close',session:name.split(':')[0]})).status,403);
	assert.deepEqual(await ok({op:'close',session:owner}),{ok:true});
	assert.equal((await control('list')).tools.length,1);
});

test('close and inactivity fail outstanding calls without waiting for the call timeout', {timeout:5000}, async t => {
	await start(t,{userscriptIdleMs:400});
	for (const reason of ['disconnected','expired']) {
		const {session} = await ok(open);
		const {tools:[{name}]} = await control('list');
		const rejected = assert.rejects(control('call',{name}),new RegExp(reason));
		const {id} = await nextCall(session);
		if (reason === 'disconnected') await ok({op:'close',session});
		await rejected;
		assert.deepEqual(await control('list'),{tools:[]});
		await assert.rejects(control('call',{name}),/No such tool/);
		for (const msg of [{op:'poll',session},{op:'result',session,id,text:'late'},{op:'close',session}]) {
			assert.equal((await post(msg)).status,403);
		}
	}
});

test('malformed, oversized and deeply nested catalogs do not poison listings', async t => {
	await start(t);
	await ok(open);
	const before = await control('list');
	for (const origin of ['null','https://example.test/','https://name@example.test','http://example.test','file://','https://EXAMPLE.test']) {
		assert.equal((await post({...open,origin})).status,400);
	}
	for (const body of ['null','[{}]','{','{"op":"open","params":{}}']) assert.equal((await post(null,{body})).status,400);
	let nested = {}; for (let i=0;i<100;i++) nested = {items:nested};
	for (const items of [[...tools,...tools],Array(257).fill(tools[0]),[{...tools[0],name:'x:y'}],
		[{...tools[0],inputSchema:[]}],[{...tools[0],title:{}}],[{...tools[0],annotations:'unsafe'}],[{...tools[0],outputSchema:nested}]]) {
		assert.equal((await post({...open,tools:items})).status,400);
	}
	assert.equal((await post(open,{body:'x'.repeat(128*1024+1)})).status,413);
	const chunked = request(`http://${address}/userscript/channel`,{method:'POST',headers});
	const response = once(chunked,'response');
	chunked.write('x'.repeat(100*1024)); chunked.end('x'.repeat(40*1024));
	const [res] = await response; assert.equal(res.statusCode,413); res.resume();
	assert.deepEqual(await control('list'),before);
});

test('queued calls are size- and count-limited and all fail on close', {timeout:5000}, async t => {
	await start(t);
	const {session} = await ok(open);
	const {tools:[{name}]} = await control('list');
	await assert.rejects(control('call',{name,arguments:{value:'a'.repeat(128*1024)}}),/Call too large/);
	const calls = Array.from({length:33},() => control('call',{name}).catch(err => err.message));
	assert.equal(await Promise.race(calls),'Too many outstanding calls');
	await ok({op:'close',session});
	assert.equal((await Promise.all(calls)).filter(msg => msg === 'Page disconnected').length,32);
});

test('parallel opens cannot exceed capacity and hot polling is bounded', async t => {
	await start(t);
	const responses = await Promise.all(Array.from({length:20},() => post(open)));
	assert.equal(responses.filter(r => r.status === 200).length,16);
	assert.equal(responses.filter(r => r.status === 429).length,4);
	assert.equal((await control('list')).tools.length,16);
	const {session} = await responses.find(r => r.ok).json();
	const burst = await Promise.all(Array.from({length:17},() => post({op:'poll',session})));
	assert.equal(burst.filter(r => r.status === 429).length,1);
	await ok({op:'close',session});
	await ok(open);
});

test('an empty poll is held until a call arrives, and only the newest poll is held', {timeout:5000}, async t => {
	await start(t,{pollHoldMs:2000});
	const {session} = await ok(open);
	const {tools:[{name}]} = await control('list');
	const first = ok({op:'poll',session});
	await delay(50);
	const second = ok({op:'poll',session});
	assert.deepEqual(await first,{call:null});
	const started = Date.now();
	const pending = control('call',{name,arguments:{n:1}});
	const {call} = await second;
	assert.ok(Date.now()-started < 1000,'the held poll must answer when the call arrives');
	assert.deepEqual(call,{id:call.id,name:'status',arguments:{n:1}});
	await ok({op:'result',session,id:call.id,text:'done'});
	assert.deepEqual(await pending,{content:[{type:'text',text:'done'}]});
	const held = ok({op:'poll',session});
	await delay(50);
	await ok({op:'close',session});
	assert.deepEqual(await held,{call:null});
});

test('a page that only holds polls keeps its session', {timeout:5000}, async t => {
	await start(t,{userscriptIdleMs:400,pollHoldMs:10000});
	const {session} = await ok(open);
	const started = Date.now();
	for (let polls=0; Date.now()-started < 1200; polls++) {
		const asked = Date.now();
		assert.deepEqual(await ok({op:'poll',session}),{call:null});
		assert.ok(Date.now()-asked >= 150,'the hold is capped below the idle lease, not skipped');
	}
	assert.equal((await control('list')).tools.length,1);
});
