import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {matches, signature} from './auth.js';
import {WebSocketServer} from 'ws';
import {address, host, port, credential} from './control.js';

const MAX = 1024 * 1024;
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
function originOf(input) {
	const u = new URL(input);
	if (u.origin !== input || !(u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname)))) throw new Error('Use an exact HTTPS origin or a local HTTP origin');
	return u.origin;
}
function toolMap(items) {
	if (!Array.isArray(items) || items.length > 256) throw new Error('Invalid tool list');
	const tools = new Map();
	for (const item of items) {
		if (!object(item) || typeof item.name !== 'string' || !item.name.length || item.name.length > 128 || /[\x00-\x1f\x7f]/.test(item.name) || tools.has(item.name) || typeof item.description !== 'string' || item.description.length > 4096) throw new Error('Invalid tool');
		const info = {name:item.name, description:item.description, inputSchema:item.inputSchema ?? {type:'object'}};
		if (!object(info.inputSchema)) throw new Error('Invalid schema');
		for (const key of ['title','outputSchema','annotations']) if (item[key] !== undefined) info[key] = item[key];
		tools.set(info.name, info);
	}
	return tools;
}
function toolResult(text, failed) {
	return {content:[{type:'text',text}], ...(failed ? {isError:true} : {})};
}
const CHANNEL_MAX = 128 * 1024;
const CHANNEL_IDLE_MS = 15000;
const MANAGER_ORIGINS = new Set([
	'chrome-extension://iikmkjmpaadaobahmlepeloendndfphd', // Stable Tampermonkey on Edge
	'chrome-extension://dhdgffkkebhmkfjojejmpbldmpobfkfo', // Stable Tampermonkey on Chrome
]);
const bundledScript = new URL('../userscript/webmcp.user.js', import.meta.url);

function channelError(status, message) { return Object.assign(new Error(message), {status}); }
function rateLimit(max, interval) {
	let until = 0, count = 0;
	return () => {
		const now = Date.now();
		if (now >= until) { until = now + interval; count = 0; }
		if (count >= max) throw channelError(429, 'Rate limit exceeded');
		count++;
	};
}
function fields(msg, keys) {
	if (Object.keys(msg).length !== keys.length || !keys.every(k => Object.hasOwn(msg,k))) throw channelError(400, 'Invalid operation fields');
}
function channelCatalog(items) {
	const tools = toolMap(items);
	// The control path serializes these values again on every listing. Bound nesting
	// before publication; a single malformed catalog must not break other tabs' lists.
	function check(value, depth) {
		if (depth > 32) throw new Error('Tool metadata too deep');
		if (value && typeof value === 'object') for (const child of Object.values(value)) check(child, depth+1);
	}
	for (const tool of tools.values()) {
		if (!/^[A-Za-z0-9_.-]+$/.test(tool.name) || (tool.title !== undefined && typeof tool.title !== 'string') ||
			(tool.annotations !== undefined && !object(tool.annotations)) || (tool.outputSchema !== undefined && !object(tool.outputSchema))) throw new Error('Invalid tool metadata');
		check(tool, 0);
	}
	return tools;
}
async function channelBody(req) {
	if (Number(req.headers['content-length']) > CHANNEL_MAX) throw channelError(413, 'Request too large');
	const chunks = []; let size = 0;
	for await (const chunk of req.iterator({destroyOnReturn:false})) {
		size += chunk.length;
		if (size > CHANNEL_MAX) throw channelError(413, 'Request too large');
		chunks.push(chunk);
	}
	try {
		const msg = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks)));
		if (object(msg)) return msg;
	} catch { /* Do not echo request fragments (which may contain a bearer token). */ }
	throw channelError(400, 'Expected a JSON object');
}
export async function serve({userscriptIdleMs = CHANNEL_IDLE_MS} = {}) {
	const key = await credential();
	const nonces = new Map();
	const tickets = new Map(), pages = new Map();
	const sockets = new WebSocketServer({noServer:true, maxPayload:MAX, perMessageDeflate:false});
	const sessions = new Map(); // Private bearers never double as public page IDs.
	const admitRequest = rateLimit(256, 1000), admitOpen = rateLimit(32, 10000);
	let channelRequests = 0;
	function disconnect(page, reason) {
		pages.delete(page.id);
		for (const pending of page.pending.values()) pending.done(new Error(reason));
	}
	function closeSession(session, page, reason) {
		clearTimeout(page.timer);
		sessions.delete(session);
		disconnect(page, reason);
	}
	function expireSessions() {
		for (const [session,page] of sessions) if (Date.now() >= page.expires) closeSession(session,page,'Page session expired');
	}
	function channel(msg) {
		expireSessions();
		if (msg.op === 'open') {
			fields(msg,['op','origin','tools']);
			admitOpen();
			if (sessions.size >= 16) throw channelError(429,'Too many userscript sessions');
			// Each listed tool repeats its origin, so the body limit alone is not a bound on list size.
			if (typeof msg.origin !== 'string' || msg.origin.length > 512) throw channelError(400,'Invalid origin');
			const origin = originOf(msg.origin), tools = channelCatalog(msg.tools);
			const session = randomBytes(32).toString('hex'), id = randomBytes(8).toString('hex');
			const page = {id, origin, tools, pending:new Map(), admit:rateLimit(16,1000), expires:Date.now()+userscriptIdleMs};
			page.timer = setTimeout(() => closeSession(session,page,'Page session expired'), userscriptIdleMs).unref();
			sessions.set(session,page); pages.set(id,page);
			return {session};
		}
		if (!['poll','result','close'].includes(msg.op)) throw channelError(400,'Invalid userscript operation');
		const page = sessions.get(msg.session);
		if (!page) throw channelError(403,'Invalid session');
		if (msg.op === 'close') {
			fields(msg,['op','session']);
			closeSession(msg.session,page,'Page disconnected');
			return {ok:true};
		}
		page.admit();
		let reply;
		if (msg.op === 'poll') {
			fields(msg,['op','session']);
			reply = {call:null};
			for (const pending of page.pending.values()) if (pending.call) {
				reply.call = pending.call; pending.call = null; break;
			}
		} else {
			const failed = Object.hasOwn(msg,'error'), key = failed ? 'error' : 'text';
			fields(msg,['op','session','id',key]);
			if (typeof msg.id !== 'string' || typeof msg[key] !== 'string') throw channelError(400,'Invalid tool result');
			const pending = page.pending.get(msg.id);
			if (!pending || pending.call) throw channelError(404,'No such delivered call');
			pending.done(null,toolResult(msg[key],failed));
			reply = {ok:true};
		}
		page.expires = Date.now()+userscriptIdleMs; page.timer.refresh();
		return reply;
	}
	async function dispatch(op, params) {
		expireSessions();
		if (!object(params)) throw new Error('Invalid parameters');
		if (op === 'pair') {
			const origin = originOf(params.origin);
			for (const [k,t] of tickets) if (t.expires <= Date.now() || t.origin === origin) tickets.delete(k);
			if (tickets.size >= 64) throw new Error('Too many pending pairing requests');
			const token = randomBytes(24).toString('hex');
			tickets.set(token, {origin, expires:Date.now()+120000});
			return {origin,token,server:`ws://${address}/page`};
		}
		if (op === 'list') return {tools:[...pages.values()].flatMap(p => [...p.tools.values()].map(t => ({...t,name:`${p.id}:${t.name}`,origin:p.origin})))};
		if (op !== 'call' || typeof params.name !== 'string' || !object(params.arguments ?? {})) throw new Error('Invalid bridge operation');
		const sep = params.name.indexOf(':');
		const page = pages.get(params.name.slice(0,sep)), name = params.name.slice(sep+1);
		if (!page?.tools.has(name)) throw new Error('No such tool on a connected page');
		if (page.pending.size >= 32) throw new Error('Too many outstanding calls');
		const id = randomBytes(16).toString('hex');
		const call = {id,name,arguments:params.arguments ?? {}};
		const wire = JSON.stringify(page.ws ? {type:'call',...call} : {call});
		if (!page.ws && Buffer.byteLength(wire) > CHANNEL_MAX) throw new Error('Call too large for userscript channel');
		return new Promise((resolve,reject) => {
			const done = (err,result) => {clearTimeout(timer); page.pending.delete(id); if (err) reject(err); else resolve(result);};
			const timer = setTimeout(() => done(new Error('Page tool timed out')),60000);
			page.pending.set(id, {done, call:page.ws ? null : call});
			if (page.ws) page.ws.send(wire, err => {if (err) done(err);});
		});
	}
	const server = createServer(async (req,res) => {
		const reject = () => {res.writeHead(403); res.end();};
		if (req.headers.host !== address || req.headersDistinct.host?.length !== 1) return reject();
		const origin = req.headers.origin, site = req.headers['sec-fetch-site'];
		if (req.url === '/userscript/channel') {
			const manager = MANAGER_ORIGINS.has(origin);
			if (req.method !== 'POST' || req.headers['x-webmcp-client'] !== 'userscript-v1') return reject();
			if (origin !== undefined && !manager) return reject();
			if (site !== undefined && site !== 'none' && !(manager && site === 'cross-site')) return reject();
			res.setHeader('Cache-Control','no-store'); res.setHeader('Content-Type','application/json');
			try {
				if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) throw channelError(415,'Expected application/json');
				admitRequest();
				if (channelRequests >= 32) throw channelError(429,'Too many channel requests');
				channelRequests++;
				const deadline = setTimeout(() => req.destroy(),5000);
				res.once('close',() => {channelRequests--; clearTimeout(deadline);});
				const msg = await channelBody(req);
				if (!res.destroyed) res.end(JSON.stringify(channel(msg)));
			} catch (err) {
				if (!res.destroyed) {
					if (!req.complete) res.setHeader('Connection','close');
					res.statusCode = err.status ?? 400; res.end(JSON.stringify({error:err.message}));
				}
			}
			return;
		}
		if (origin !== undefined || site === 'cross-site') return reject();
		if (req.method === 'GET' && req.url === '/install/webmcp.user.js') {
			try {
				const body = await readFile(bundledScript);
				res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8','Cache-Control':'no-store',
					'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin'});
				res.end(body);
			} catch { res.writeHead(404); res.end(); }
			return;
		}
		const challenge = /^\/identify\/([0-9a-f]{48})$/.exec(req.url);
		if (req.method === 'GET' && challenge) {
			for (const [n,until] of nonces) if (until < Date.now()) nonces.delete(n);
			if (nonces.size >= 512) return reject();
			nonces.set(challenge[1],Date.now()+10000);
			res.writeHead(204,{'Cache-Control':'no-store','x-webmcp-proof':signature(key,'identify',challenge[1],'')}); res.end(); return;
		}
		const nonce = req.headers['x-webmcp-nonce'];
		if (req.url !== '/control' || req.method !== 'POST' || req.headers['content-type'] !== 'application/json' || !(nonces.get(nonce) >= Date.now())) return reject();
		nonces.delete(nonce);
		try {
			const chunks=[]; let size=0;
			for await (const chunk of req) {size+=chunk.length; if (size>MAX) throw new Error('Request too large'); chunks.push(chunk);}
			const body = Buffer.concat(chunks);
			if (!matches(signature(key,'control',nonce,body),req.headers['x-webmcp-proof'])) return reject();
			const {op,params} = JSON.parse(body);
			const result = await dispatch(op,params);
			res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}); res.end(JSON.stringify(result));
		} catch (err) {res.writeHead(400,{'Content-Type':'application/json'}); res.end(JSON.stringify({error:err.message}));}
	});
	server.on('upgrade',(req,socket,head) => {
		let origin;
		try {origin=originOf(req.headers.origin);} catch {socket.destroy(); return;}
		if (req.url !== '/page' || req.headers.host !== address || sockets.clients.size >= 64 || ![...tickets.values()].some(t=>t.origin === origin && t.expires>Date.now())) {socket.destroy(); return;}
		sockets.handleUpgrade(req,socket,head,ws => {
			const id = randomBytes(8).toString('hex');
			const page={ws,id,origin,tools:new Map(),pending:new Map()};
			const deadline=setTimeout(()=>ws.terminate(),5000);
			ws.on('error',()=>ws.terminate());
			ws.on('close',()=>{clearTimeout(deadline); disconnect(page,'Page disconnected');});
			ws.on('message',(raw,binary)=>{
				try {
					if (binary) throw new Error();
					const msg=JSON.parse(raw);
					if (!pages.has(id)) {
						const t=tickets.get(msg.token);
						if (msg.type!=='pair' || t?.origin!==origin || t.expires<=Date.now()) throw new Error();
						tickets.delete(msg.token); clearTimeout(deadline); pages.set(id,page); ws.send('{"type":"paired"}');
					} else if (msg.type==='tools') page.tools=toolMap(msg.tools);
					else if (msg.type==='result') {
						const failed=typeof msg.error==='string', text=failed?msg.error:msg.text;
						if (typeof text!=='string') throw new Error();
						page.pending.get(msg.id)?.done(null,toolResult(text,failed));
					} else throw new Error();
				} catch {ws.close(1008,'Invalid page message');}
			});
		});
	});
	server.once('close',() => {for (const [session,page] of sessions) closeSession(session,page,'Bridge closed');});
	await new Promise((resolve,reject)=>{server.once('error',reject); server.listen(port,host,resolve);});
	return server;
}
