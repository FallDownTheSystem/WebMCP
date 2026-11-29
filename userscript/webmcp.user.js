// ==UserScript==
// @name         WebMCP — page tools for the local CLI
// @namespace    https://github.com/FallDownTheSystem/WebMCP
// @version      0.4.0
// @description  Automatically connect published page and embedded app tools to the local CLI and MCP server.
// @match        https://*/*
// @match        http://localhost/*
// @match        http://127.0.0.1/*
// @run-at       document-start
// @sandbox      DOM
// @inject-into  content
// @grant        GM_addElement
// @grant        GM_getResourceText
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @resource     polyfill https://cdn.jsdelivr.net/npm/@w3c/webmcp-polyfill@0.2.0/dist/polyfill.js#sha256=93b4db481cf395e39f9eb15797f98dc4eba6344ae7b216a1628aa08a54db6dea
// ==/UserScript==

(() => {
	'use strict';
	if (!isSecureContext || self.origin === 'null' || self.origin !== location.origin) return;
	const origin = location.origin, endpoint = 'http://127.0.0.1:4797/userscript/channel';
	const valid = name => typeof name === 'string' && /^[\w.-]{1,128}$/.test(name);
	const MAX = 1024 * 1024;
	let lifetime = new AbortController();
	window.addEventListener('pagehide', () => lifetime.abort());
	window.addEventListener('pageshow', e => { if (e.persisted && lifetime.signal.aborted) { lifetime = new AbortController(); start(); } });
	function start() {
		if (lifetime.signal.aborted) return;
		if (!document.documentElement) {
			const observer = new MutationObserver(() => { if (document.documentElement) { observer.disconnect(); start(); } });
			observer.observe(document, {childList:true});
			return;
		}
		const topLevel = self === top;
		const ticket = crypto.randomUUID();
		let attach;
		if (topLevel) attach = host();
		// Page-side code has no local session credential or manager request function.
		try {
			const polyfill = GM_getResourceText('polyfill');
			const element = GM_addElement(document.documentElement, 'script', {textContent:
				`if (!('modelContext' in document || 'modelContext' in navigator || 'ModelContext' in window || 'Tool' in window || 'ToolActivatedEvent' in window || 'ToolCancelEvent' in window)) {\n${polyfill}\n}\n` +
				(topLevel ? `;(${pageTools.toString()})(${JSON.stringify(ticket)});` : '')});
			element?.remove();
			if (topLevel) {
				const channel = new MessageChannel();
				attach(channel.port1, '', origin);
				window.postMessage(ticket, origin, [channel.port2]);
			}
		} catch { /* Cooperating embeds can still publish their own tools without a page API. */ }
	}

	// Runs in the page world. Keep the actual WebMCP handle so each call reaches its registration.
	function pageTools(ticket) {
		function receive(e) {
			if (e.source !== window || e.origin !== location.origin || e.data !== ticket || e.ports.length !== 1) return;
			window.removeEventListener('message', receive);
			const ctx = document.modelContext, port = e.ports[0];
			if (!ctx?.getTools || !ctx?.executeTool) { port.close(); return; }
			let handles = new Map(), revision = 0, serial = 0;
			const sources = new WeakMap(), life = new AbortController();
			async function refresh() {
				const version = ++revision;
				try {
					const origins = new Set();
					for (const frame of document.querySelectorAll('iframe[src]')) {
						try { const url = new URL(frame.src); if (url.origin !== 'null' && url.origin !== location.origin) origins.add(url.origin); } catch {}
					}
					const tools = await ctx.getTools(origins.size ? {fromOrigins:[...origins]} : {});
					if (revision !== version || life.signal.aborted) return;
					const next = new Map(), catalog = [];
					for (const tool of tools) {
						if (!tool.source || typeof tool.name !== 'string' || tool.origin === 'null') continue;
						let name = tool.name;
						if (tool.source !== window) {
							if (!sources.has(tool.source)) sources.set(tool.source, ++serial);
							name = `nativeframe${sources.get(tool.source)}.${name}`;
						} else if (/^(?:frame|nativeframe)\d+\./.test(name)) continue;
						if (next.has(name) || !/^[\w.-]{1,128}$/.test(name)) continue;
						next.set(name, tool);
						catalog.push({name,description:tool.description,inputSchema:tool.inputSchema});
						if (catalog.length === 256) break;
					}
					handles=next; port.postMessage({type:'catalog',tools:catalog});
				} catch { if (revision===version) { handles.clear(); port.postMessage({type:'catalog',tools:[]}); } }
			}
			ctx.addEventListener('toolchange', refresh, {signal:life.signal});
			window.addEventListener('pagehide', () => { life.abort(); port.close(); }, {once:true});
			const proxies = new Map(), requests = new Map();
			function syncProxies(tools) {
				if (typeof ctx.registerTool !== 'function') return;
				const wanted = new Set(tools.map(t => t.name));
				for (const [name, controller] of proxies) if (!wanted.has(name)) {controller.abort();proxies.delete(name);}
				for (const t of tools) {
					if (proxies.has(t.name) || !/^frame\d+\.[\w.-]+$/.test(t.name)) continue;
					const controller = new AbortController(); proxies.set(t.name, controller);
					const signal = AbortSignal.any([controller.signal,life.signal]);
					const execute = args => new Promise((resolve,reject)=>{
						if (requests.size>=32 || signal.aborted) return reject(Error('Frame unavailable'));
						const id=crypto.randomUUID(),timer=setTimeout(()=>{requests.delete(id);reject(Error('Frame timed out'));},55000);
						requests.set(id,{resolve,reject,timer});port.postMessage({type:'proxy-call',id,name:t.name,arguments:args});
					});
					Promise.resolve().then(()=>ctx.registerTool({...t,execute},{signal})).catch(()=>{if(proxies.get(t.name)===controller)proxies.delete(t.name);});
				}
			}
			port.onmessage = async ({data}) => {
				if(data?.type==='proxies' && Array.isArray(data.tools)) {syncProxies(data.tools);return;}
				if(data?.type==='proxy-result') {const job=requests.get(data.id);if(job){requests.delete(data.id);clearTimeout(job.timer);if(data.error)job.reject(Error('Frame unavailable'));else job.resolve(data.text);}return;}
				if (data?.type !== 'call' || !handles.has(data.name)) return;
				try {
					const text = await ctx.executeTool(handles.get(data.name), data.arguments, {signal:AbortSignal.any([life.signal,AbortSignal.timeout(55000)])});
					port.postMessage({type:'result',id:data.id,text});
				} catch { port.postMessage({type:'result',id:data.id,error:'Tool failed or is no longer available'}); }
			};
			refresh();
		}
		window.addEventListener('message',receive); setTimeout(()=>window.removeEventListener('message',receive),5000);
	}

	function host() {
		const peers = new Set(), frames = new Map();
		let seq=0, activeSession, signature='', generation=0, scheduled=false;
		const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
		function rpc(payload) {
			return new Promise((resolve,reject)=>{
				GM_xmlhttpRequest({method:'POST',url:endpoint,anonymous:true,redirect:'error',timeout:35000,
					headers:{'Content-Type':'application/json','X-WebMCP-Client':'userscript-v1'},data:JSON.stringify(payload),
					onload:r=>{ try { if(r.status!==200 || r.responseText.length>MAX || (r.finalUrl && r.finalUrl!==endpoint)) throw Error(); resolve(JSON.parse(r.responseText)); } catch {reject(Error('Bridge unavailable'));} },
					onerror:reject,ontimeout:reject,onabort:reject});
			});
		}
		function close(session) { if(session) rpc({op:'close',session}).catch(()=>{}); }
		function update() {
			if (scheduled || lifetime.signal.aborted) return;
			scheduled=true; queueMicrotask(()=>{
				scheduled=false;
				const routes=new Map(),tools=[];
				for(const peer of peers) for(const [name,tool] of peer.tools) {
					if(routes.size===256 || routes.has(name)) continue;
					routes.set(name,{peer,raw:tool.raw}); tools.push(tool.info);
				}
				const next=JSON.stringify(tools);
				if(next===signature) return;
				for(const peer of peers) if(peer.local) peer.port.postMessage({type:'proxies',tools:tools.filter(t=>/^frame\d+\./.test(t.name))});
				signature=next; const version=++generation;
				close(activeSession); activeSession=undefined;
				if(tools.length && next.length<MAX) run(version,tools,routes);
			});
		}
		async function run(version,tools,routes) {
			const current=()=>generation===version && !lifetime.signal.aborted;
			let wait=300;
			while(current()) {
				let session;
				try {
					({session}=await rpc({op:'open',origin,tools}));
					if(typeof session!=='string' || !session) throw Error();
					if(!current()) break;
					activeSession=session; wait=300;
					while(current()) {
						const {call}=await rpc({op:'poll',session});
						if(!current()) break;
						if(!call) {await delay(250);continue;}
						const route=routes.get(call.name);
						// Keep polling while a slow tool runs: the poll also keeps this document's lease alive.
						void (async()=>{
							let reply;
							try {
								if(!route || !peers.has(route.peer) || !route.peer.tools.has(call.name)) throw Error();
								const text=await route.peer.call(route.raw,call.arguments); reply={text};
							} catch {reply={error:'Action failed or its document is unavailable'};}
							if(current() && activeSession===session) await rpc({op:'result',session,id:call.id,...reply});
						})().catch(()=>{});
						await delay(150);
					}
				} catch { /* The daemon may start after this tab, or restart while it is open. */ }
				finally { close(session); if(activeSession===session) activeSession=undefined; }
				if(current()){ await delay(wait); wait=Math.min(wait*2,5000); }
			}
		}
		function attach(port,prefix,owner) {
			const pending=new Map(); const peer={port,local:!prefix,tools:new Map(),call(name,args){
				if(pending.size>=32) return Promise.reject(Error('Document busy'));
				return new Promise((resolve,reject)=>{
					const id=crypto.randomUUID(), timer=setTimeout(()=>{pending.delete(id);reject(Error());},55000);
					pending.set(id,{resolve,reject,timer}); port.postMessage({type:'call',id,name,arguments:args});
				});
			}};peers.add(peer);
			port.onmessage=async ({data})=>{
				if (peer.local && data?.type==='proxy-call' && typeof data.id==='string') {
					const child=[...peers].find(p=>!p.local && p.tools.has(data.name));
					try {if(!child)throw Error();const text=await child.call(child.tools.get(data.name).raw,data.arguments);port.postMessage({type:'proxy-result',id:data.id,text});}
					catch {port.postMessage({type:'proxy-result',id:data.id,error:'Frame unavailable'});}return;
				}
				if(data?.type==='catalog' && Array.isArray(data.tools)) {
					peer.tools.clear();
					for(const t of data.tools.slice(0,256)) {
						if(!t || !valid(t.name) || !valid(prefix+t.name) || (!prefix && /^frame\d+\./.test(t.name)) || typeof t.description!=='string') continue;
						const name=prefix+t.name, info={name,description:((prefix?`[${owner}] `:'')+t.description).slice(0,4096),inputSchema:t.inputSchema??{type:'object'}};
						try { if(JSON.stringify(info).length>=MAX) continue; } catch {continue;}
						peer.tools.set(name,{raw:t.name,info});
					}update();
				} else if(data?.type==='result' && pending.has(data.id)) {
					const job=pending.get(data.id);pending.delete(data.id);clearTimeout(job.timer);
					if(typeof data.text==='string' && data.text.length<MAX) job.resolve(data.text);else job.reject(Error());
				}
			};
			return ()=>{peers.delete(peer);port.postMessage({type:'stop'});port.close();for(const job of pending.values()){clearTimeout(job.timer);job.reject(Error());}pending.clear();update();};
		}
		function owner(f) {try { return f.hasAttribute('srcdoc') || !f.getAttribute('src') || f.src==='about:blank' ? origin : new URL(f.src).origin; }catch{return null;} }
		function remove(f){frames.get(f)?.stop();frames.delete(f);}
		function probe(f,force=false){
			const target=owner(f); if(!target || target==='null' || !f.contentWindow || (f.hasAttribute('sandbox')&&!f.sandbox.contains('allow-same-origin'))){remove(f);return;}
			if(!force && frames.get(f)?.target===target) return;
			remove(f);const ch=new MessageChannel();const stop=attach(ch.port1,`frame${++seq}.`,target);frames.set(f,{stop,target});
			try{f.contentWindow.postMessage({type:'webmcp:connect',version:1},target,[ch.port2]);}catch{remove(f);}
		}
		function scan(){for(const f of frames.keys())if(!f.isConnected)remove(f);for(const f of document.querySelectorAll('iframe'))probe(f);}
		const observer=new MutationObserver(records=>{if(records.some(r=>r.type==='attributes'||[...r.addedNodes,...r.removedNodes].some(n=>n.localName==='iframe'||n.querySelector?.('iframe'))))scan();});
		observer.observe(document,{subtree:true,childList:true,attributes:true,attributeFilter:['src','srcdoc','sandbox']});
		document.addEventListener('load',e=>{if(e.target.localName==='iframe')probe(e.target,true);},{capture:true,signal:lifetime.signal});
		window.addEventListener('message',e=>{if(e.data?.type!=='webmcp:available'||e.data.version!==1)return;for(const f of document.querySelectorAll('iframe'))if(f.contentWindow===e.source&&owner(f)===e.origin){probe(f,true);break;}},{signal:lifetime.signal});
		lifetime.signal.addEventListener('abort',()=>{++generation;close(activeSession);observer.disconnect();for(const f of frames.keys())remove(f);},{once:true});scan();return attach;
	}
	start();
})();
