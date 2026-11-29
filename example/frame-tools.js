// The embedder gets only the functions the application chooses to export.
export function exposeFrameTools({parentOrigin, tools}) {
	if (window.parent === window || !parentOrigin || parentOrigin === 'null') return () => {};
	if (new URL(parentOrigin).origin !== parentOrigin) throw new TypeError('Expected an exact parent origin');
	const methods = new Map(tools.map(tool => [tool.name, tool]));
	const catalog = tools.map(({name, description, inputSchema}) => ({name, description, inputSchema}));
	let active;
	function connect(event) {
		if (event.source !== parent || event.origin !== parentOrigin || event.data?.type !== 'webmcp:connect' || event.data.version !== 1 || event.ports.length !== 1) return;
		active?.close();
		const port = active = event.ports[0];
		port.onmessage = async ({data}) => {
			if (data?.type === 'stop') { port.close(); return; }
			if (data?.type !== 'call' || typeof data.id !== 'string') return;
			try {
				const fn = methods.get(data.name);
				if (!fn) throw new Error();
				const result = await fn.execute(data.arguments ?? {});
				const text = typeof result === 'string' ? result : JSON.stringify(result);
				if (typeof text !== 'string' || text.length > 1024 * 1024) throw new Error();
				port.postMessage({type: 'result', id: data.id, text});
			} catch { port.postMessage({type:'result', id:data.id, error:'Action failed or arguments were invalid'}); }
		};
		port.postMessage({type:'catalog', tools:catalog});
	}
	function stop() {
		window.removeEventListener('message', connect);
		window.removeEventListener('pagehide', stop);
		active?.close();
	}
	window.addEventListener('message', connect);
	window.addEventListener('pagehide', stop, {once:true});
	parent.postMessage({type:'webmcp:available',version:1}, parentOrigin);
	return stop;
}
