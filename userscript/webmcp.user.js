// ==UserScript==
// @name         WebMCP — page tools for the local CLI
// @namespace    https://github.com/FallDownTheSystem/WebMCP
// @version      0.5.3
// @description  Automatically connect published page and embedded app tools to the local CLI and MCP server.
// @match        https://*/*
// @match        http://localhost/*
// @match        http://127.0.0.1/*
// @run-at       document-start
// @sandbox      DOM
// @inject-into  content
// @grant        GM_addElement
// @grant        GM_getResourceText
// @grant        GM_getValue
// @grant        GM_setValue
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
				`(() => {\nconst native = 'modelContext' in document || 'modelContext' in navigator || 'ModelContext' in window || 'Tool' in window || 'ToolActivatedEvent' in window || 'ToolCancelEvent' in window;\n` +
				`const whenReady = (${lazyPolyfill.toString()})(native ? null : function () {\n${polyfill}\n});\n` +
				(topLevel ? `(${pageTools.toString()})(${JSON.stringify(ticket)}, whenReady);\n` : '') + '})();'});
			element?.remove();
			if (topLevel) {
				const channel = new MessageChannel();
				attach(channel.port1, '', origin);
				window.postMessage(ticket, origin, [channel.port2]);
			}
		} catch { /* Cooperating embeds can still publish their own tools without a page API. */ }
	}

	// Runs in the page world. The polyfill announces itself to every frame in the tab as soon as it installs,
	// and some sites treat any cross-frame string message as their own (a forum editor pasted each one as an
	// embed). So it installs only when the page itself first reads document.modelContext. The getter is not
	// enumerable, so a script that only lists the document's properties does not install it.
	function lazyPolyfill(install) {
		const waiting = [];
		let ready = !install;
		if (install) {
			const activate = () => {
				if (ready) return;
				ready = true;
				delete document.modelContext;
				install();
				for (const callback of waiting.splice(0)) try { callback(); } catch {}
			};
			Object.defineProperty(document, 'modelContext', {configurable:true, enumerable:false, get() { activate(); return document.modelContext; }});
		}
		return callback => { if (ready) callback(); else waiting.push(callback); };
	}

	// Runs in the page world. Keep the actual WebMCP handle so each call reaches its registration.
	function pageTools(ticket, whenReady) {
		function receive(e) {
			if (e.source !== window || e.origin !== location.origin || e.data !== ticket || e.ports.length !== 1) return;
			window.removeEventListener('message', receive);
			const port = e.ports[0];
			whenReady(() => serve(port));
		}
		function serve(port) {
			const ctx = document.modelContext;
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

	class ApprovalError extends Error {}

	// The page and its frames cannot reach the bridge, so the userscript is the one place a gate can hold.
	// Approval covers a tab or a frame origin, not a single call, so a task runs without a prompt per step.
	function approvals() {
		const allowed = new Map(), denied = new Set(), asking = new Map(), WAIT = 50000, ARM = 600;
		const hostOf = name => { try { return new URL(name).host; } catch { return name; } };
		const saved = () => { try { const list = GM_getValue('approved', []); return Array.isArray(list) ? list : []; } catch { return []; } };
		const store = list => { try { GM_setValue('approved', [...new Set(list)]); } catch {} };
		// Design canvases give each board its own subdomain, so a lasting frame approval covers its siblings too.
		function family(frameOrigin) {
			try {
				const url = new URL(frameOrigin), labels = url.hostname.split('.');
				return labels.length > 2 && !/^[\d.]+$/.test(url.hostname) ? `${url.protocol}//*.${labels.slice(1).join('.')}${url.port ? ':' + url.port : ''}` : frameOrigin;
			} catch { return frameOrigin; }
		}
		const tab = {key:origin, lasting:origin, title:'Let your agent use this page?', what:hostOf(origin), always:'Always allow remembers this site.'};
		function frame(frameOrigin) {
			const lasting = `${origin} ${family(frameOrigin)}`;
			return {key:`${origin} ${frameOrigin}`, lasting, title:'Let your agent use a frame on this page?',
				what:`${hostOf(frameOrigin)} in ${hostOf(origin)}`,
				always:`Always allow remembers ${family(frameOrigin) === frameOrigin ? 'this frame' : family(frameOrigin).replace(/^[a-z]+:\/\//, '')} on this site.`};
		}
		let chip;
		function connected() {
			if (chip?.isConnected) return;
			chip = surface('status');
			chip.body.innerHTML = '<button type="button" class="toggle"><span class="dot"></span></button><span class="label">Agent access</span><button type="button" class="revoke">Revoke</button>';
			const toggle = chip.body.querySelector('.toggle');
			// The folded state is a preference about the notice, so it carries over to every tab and site.
			const fold = folded => {
				chip.body.toggleAttribute('data-folded', folded);
				toggle.setAttribute('aria-expanded', String(!folded));
				toggle.setAttribute('aria-label', folded ? 'Agent access: show details' : 'Hide details');
			};
			try { fold(GM_getValue('chipFolded', false) === true); } catch { fold(false); }
			toggle.addEventListener('click', () => {
				const folded = !chip.body.hasAttribute('data-folded');
				fold(folded);
				try { GM_setValue('chipFolded', folded); } catch {}
			});
			chip.body.querySelector('.revoke').addEventListener('click', () => {
				const revoked = new Set(allowed.values());
				allowed.clear();
				store(saved().filter(key => !revoked.has(key)));
				chip.close();
			});
			chip.open({top:'auto', bottom:'16px'});
		}
		function check(scope, tool) {
			if (allowed.has(scope.key) || saved().includes(scope.lasting)) { allowed.set(scope.key, scope.lasting); connected(); return Promise.resolve(); }
			if (denied.has(scope.key)) return Promise.reject(new ApprovalError(`The user denied your agent access to ${scope.what}. Reloading the tab asks again.`));
			if (!asking.has(scope.key)) asking.set(scope.key, ask(scope, tool).finally(() => asking.delete(scope.key)));
			return asking.get(scope.key);
		}
		function ask(scope, tool) {
			return new Promise((resolve, reject) => {
				const prompt = surface('alertdialog');
				let settled = false, shownAt = Infinity;
				const titleMark = 'Approve agent access · ';
				const marked = document.hidden && !document.title.startsWith(titleMark);
				if (marked) document.title = titleMark + document.title;
				function finish(error) {
					if (settled) return;
					settled = true; clearTimeout(timer); prompt.close();
					if (marked && document.title.startsWith(titleMark)) document.title = document.title.slice(titleMark.length);
					if (error) reject(error); else { connected(); resolve(); }
				}
				const timer = setTimeout(() => finish(new ApprovalError(`No answer yet to the approval prompt in the tab titled "${document.title.replace(titleMark, '')}". Ask the user to answer it there, then call the tool again.`)), WAIT);
				prompt.body.innerHTML = `<h2 id="t"></h2><p class="what"></p><p class="tool">It asked to run <code></code>.</p><p class="note"></p>
					<div class="actions"><button type="button" data-choice="deny">Deny</button><button type="button" data-choice="always"></button><button type="button" data-choice="tab" class="primary">Allow in this tab</button></div>`;
				prompt.body.querySelector('h2').textContent = scope.title;
				prompt.body.querySelector('.what').textContent = scope.what;
				prompt.body.querySelector('code').textContent = tool;
				prompt.body.querySelector('[data-choice=always]').textContent = 'Always allow';
				prompt.body.querySelector('.note').textContent = scope.always;
				const buttons = [...prompt.body.querySelectorAll('button')];
				for (const button of buttons) {
					button.disabled = true;
					button.addEventListener('click', e => {
						// A page script cannot make a trusted click, and the checks below catch a prompt hidden under a lure.
						if (!e.isTrusted || performance.now() - shownAt < ARM || !prompt.visible(e)) return;
						const choice = button.dataset.choice;
						if (choice === 'deny') { denied.add(scope.key); return finish(new ApprovalError(`The user denied your agent access to ${scope.what}. Reloading the tab asks again.`)); }
						allowed.set(scope.key, scope.lasting);
						if (choice === 'always') store([...saved(), scope.lasting]);
						finish();
					});
				}
				prompt.onlost = () => finish(new ApprovalError(`The approval prompt in ${scope.what} was closed by the page, so the call was refused.`));
				prompt.open({top:'16px', bottom:'auto'});
				shownAt = performance.now();
				setTimeout(() => { for (const button of buttons) button.disabled = false; }, ARM);
			});
		}
		// The host element sits in the page, so its inline !important styles outrank the page's stylesheets,
		// and any change the page makes to it closes the prompt instead of leaving it half visible.
		function surface(role) {
			const element = document.createElement('webmcp-approval');
			const root = element.attachShadow({mode:'closed'});
			// Sites with a strict style-src policy block a <style> element, even in a shadow root, but not a constructed sheet.
			const sheet = new CSSStyleSheet();
			sheet.replaceSync(`
				.card { box-sizing: border-box; display: flex; flex-direction: column; gap: 8px; padding: 16px; border-radius: 12px;
					font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: CanvasText; background: Canvas;
					border: 1px solid color-mix(in srgb, CanvasText 16%, transparent); box-shadow: 0 10px 30px rgb(0 0 0 / .22); }
				.card[data-role=status] { flex-direction: row; align-items: center; gap: 4px; padding: 4px; border-radius: 999px; }
				.card[data-folded] .label, .card[data-folded] .revoke { display: none; }
				.label { margin-right: 6px; }
				h2 { margin: 0; font-size: 15px; font-weight: 600; }
				p { margin: 0; }
				.what { font: 13px/1.4 ui-monospace, "Cascadia Mono", Consolas, monospace; overflow-wrap: anywhere; }
				.tool { color: color-mix(in srgb, CanvasText 70%, transparent); }
				code { font: 13px ui-monospace, "Cascadia Mono", Consolas, monospace; overflow-wrap: anywhere; }
				.note { font-size: 13px; color: color-mix(in srgb, CanvasText 60%, transparent); }
				.actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px; }
				.actions button { white-space: nowrap; }
				button { font: inherit; font-weight: 500; padding: 6px 12px; border-radius: 8px; cursor: pointer; color: CanvasText;
					background: transparent; border: 1px solid color-mix(in srgb, CanvasText 22%, transparent); }
				button:hover:enabled { background: color-mix(in srgb, CanvasText 8%, transparent); }
				button:focus-visible { outline: 2px solid light-dark(#c2410c, #f0883e); outline-offset: 2px; }
				button:disabled { opacity: .5; cursor: default; }
				.primary { color: light-dark(#fff, #1f1300); background: light-dark(#c2410c, #f0883e); border-color: transparent; }
				.primary:hover:enabled { background: light-dark(#9a3412, #f4a261); }
				.dot { width: 8px; height: 8px; border-radius: 50%; background: light-dark(#15803d, #3fb950); }
				[data-role=status] button { padding: 3px 10px; border-radius: 999px; }
				[data-role=status] .toggle { display: grid; place-items: center; width: 24px; height: 24px; padding: 0; border: 0; }
			`);
			root.adoptedStyleSheets = [sheet];
			root.innerHTML = '<div class="card"></div>';
			const body = root.querySelector('.card');
			body.dataset.role = role;
			if (role === 'alertdialog') { body.setAttribute('role', 'alertdialog'); body.setAttribute('aria-labelledby', 't'); }
			else body.setAttribute('role', 'status');
			let watcher, closing = false, locked = '';
			const api = {body, onlost:null, get isConnected() { return element.isConnected; }};
			api.open = place => {
				const lock = {display:'block', position:'fixed', inset:'auto', top:place.top, bottom:place.bottom, right:'16px', left:'auto',
					margin:'0', padding:'0', border:'0', background:'transparent', width:role === 'status' ? 'auto' : 'min(400px, calc(100vw - 32px))',
					height:'auto', 'max-height':'none', overflow:'visible', opacity:'1', visibility:'visible', transform:'none', filter:'none',
					'clip-path':'none', mask:'none', 'mix-blend-mode':'normal', zoom:'1', 'pointer-events':'auto', 'content-visibility':'visible',
					'color-scheme':'light dark', 'z-index':'2147483647'};
				for (const [name, value] of Object.entries(lock)) element.style.setProperty(name, value, 'important');
				element.popover = 'manual';
				locked = element.getAttribute('style');
				document.documentElement.append(element);
				// The top layer draws above every page element, whatever its z-index.
				try { element.showPopover(); } catch {}
				watcher = new MutationObserver(() => { if (!closing) lost(); });
				watcher.observe(element, {attributes:true});
				watcher.observe(document.documentElement, {childList:true});
				element.addEventListener('toggle', e => { if (e.newState === 'closed' && !closing) lost(); });
			};
			function lost() {
				if (element.isConnected && element.matches(':popover-open') && element.parentNode === document.documentElement && element.attributes.length === 2 && element.getAttribute('style') === locked) return;
				api.close(); api.onlost?.();
			}
			api.close = () => { closing = true; watcher?.disconnect(); try { element.hidePopover(); } catch {} element.remove(); };
			api.visible = e => {
				const style = getComputedStyle(element);
				if (style.opacity !== '1' || style.visibility !== 'visible' || style.display === 'none' || !element.matches(':popover-open')) return false;
				// A keyboard press has no pointer position. A pointer click must land on the prompt itself.
				return e.detail === 0 || document.elementFromPoint(e.clientX, e.clientY) === element;
			};
			return api;
		}
		return {check, tab, frame};
	}

	function host() {
		const peers = new Set(), frames = new Map(), gate = approvals();
		let seq=0, activeSession, signature='', generation=0, scheduled=false, sweep;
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
				// A removed iframe sends nothing, so look for one only while a frame publishes tools.
				const remote=[...peers].some(p=>!p.local && p.tools.size);
				if(remote && !sweep) sweep=setInterval(prune,1000);
				else if(!remote && sweep) {clearInterval(sweep); sweep=undefined;}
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
						const asked=Date.now(), {call}=await rpc({op:'poll',session});
						if(!current()) break;
						// The bridge holds an empty poll until a call arrives. A quick empty answer comes from an older bridge.
						if(!call) {if(Date.now()-asked<1000) await delay(250); continue;}
						prune();
						const route=routes.get(call.name);
						// Keep polling while a slow tool runs: the poll also keeps this document's lease alive.
						void (async()=>{
							let reply;
							try {
								if(!route || !peers.has(route.peer) || !route.peer.tools.has(call.name)) throw Error();
								await gate.check(route.peer.scope,call.name);
								if(!peers.has(route.peer)) throw Error();
								const text=await route.peer.call(route.raw,call.arguments); reply={text};
							} catch(err) {reply={error:err instanceof ApprovalError ? err.message : 'Action failed or its document is unavailable'};}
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
			const pending=new Map(); const peer={port,local:!prefix,scope:prefix ? gate.frame(owner) : gate.tab,tools:new Map(),call(name,args){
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
		function prune(){for(const f of frames.keys())if(!f.isConnected)remove(f);}
		function scan(){prune();for(const f of document.querySelectorAll('iframe'))probe(f);}
		// No observer on the document: it made every DOM change on the page run this script, and many sites rebuild
		// much of the page when their tab is shown again. An iframe loads each time it is inserted or navigated,
		// and a sandbox change takes effect only then, so its load is also the first moment its document can take a port.
		document.addEventListener('load',e=>{if(e.target.localName==='iframe'){prune();probe(e.target,true);}},{capture:true,signal:lifetime.signal});
		window.addEventListener('message',e=>{if(e.data?.type!=='webmcp:available'||e.data.version!==1)return;for(const f of document.querySelectorAll('iframe'))if(f.contentWindow===e.source&&owner(f)===e.origin){probe(f,true);break;}},{signal:lifetime.signal});
		lifetime.signal.addEventListener('abort',()=>{++generation;close(activeSession);clearInterval(sweep);sweep=undefined;for(const f of frames.keys())remove(f);},{once:true});scan();return attach;
	}
	start();
})();
