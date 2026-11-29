import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../userscript/webmcp.user.js', import.meta.url), 'utf8');
function frame({origin='https://example.test', secure=true}={}) {
	const scripts=[];
	vm.runInNewContext(source, {
		self:{origin},top:{},location:new URL('https://example.test'),window:{addEventListener(){}},
		document:{documentElement:{}},isSecureContext:secure,AbortController,crypto,
		GM_getResourceText:()=> '/* polyfill */',
		GM_addElement(parent,tag,{textContent}){scripts.push(textContent);return {remove(){}};},
		GM_xmlhttpRequest(){throw Error('Frame contacted the local daemon');}
	});
	return scripts;
}

test('frames provide the page API without a pairing menu or a local channel',()=>{
	assert.doesNotMatch(source,/^\/\/\s*@noframes\b/m);
	assert.match(frame()[0],/polyfill/);
	assert.doesNotMatch(source,/GM_registerMenuCommand|\bprompt\(/);
});
test('insecure and opaque documents do not start the bridge',()=>{
	assert.deepEqual(frame({origin:'null'}),[]);
	assert.deepEqual(frame({secure:false}),[]);
});
