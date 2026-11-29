import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {WebSocket} from 'ws';

test('approved page lists and calls tools; other origins and expired sessions cannot act', async t => {
	const temp = await mkdtemp(join(tmpdir(),'webmcp-test-'));
	const probe = createServer().listen(0,'127.0.0.1'); await once(probe,'listening');
	process.env.WEBMCP_PORT = String(probe.address().port); process.env.WEBMCP_HOME = temp;
	await new Promise(resolve => probe.close(resolve));
	const {control,address} = await import('../src/control.js');
	const server = await (await import('../src/bridge.js')).serve();
	t.after(async () => {server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); await rm(temp,{recursive:true,force:true});});
	const origin = 'https://example.test';
	const {server:url,token} = await control('pair',{origin});
	await assert.rejects(control('pair',{origin:'http://example.test'}));
	assert.equal((await fetch(`http://${address}/control`,{method:'POST',headers:{Origin:origin}})).status,403);
	async function rejectedOrigin(origin) {const ws = new WebSocket(url,{origin}); await once(ws,'error');}
	await rejectedOrigin('https://other.test');
	const ws = new WebSocket(url,{origin}); await once(ws,'open');
	ws.send(JSON.stringify({type:'pair',token}));
	assert.equal(JSON.parse((await once(ws,'message'))[0]).type,'paired');
	await rejectedOrigin(origin);
	ws.send(JSON.stringify({type:'tools',tools:[{name:'status',description:'Return status'}]}));
	let tools;
	for(let i=0;i<10;i++){({tools}=await control('list')); if(tools.length)break;}
	assert.equal(tools.length,1); assert.equal(tools[0].origin,origin);
	const name=tools[0].name;
	ws.once('message',raw=>{const msg=JSON.parse(raw); assert.equal(msg.name,'status'); assert.deepEqual(msg.arguments,{count:1}); ws.send(JSON.stringify({type:'result',id:msg.id,text:'ok'}));});
	assert.deepEqual(await control('call',{name,arguments:{count:1}}),{content:[{type:'text',text:'ok'}]});
	ws.close(); await once(ws,'close');
	assert.deepEqual(await control('list'),{tools:[]}); await assert.rejects(control('call',{name}));
});
