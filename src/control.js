import {matches, signature} from './auth.js';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

export const port = Number(process.env.WEBMCP_PORT || 4797);
export const host = '127.0.0.1';
export const address = `${host}:${port}`;
const directory = process.env.WEBMCP_HOME || join(homedir(), '.webmcp-local');
export async function credential() {
	await mkdir(directory, {recursive: true, mode: 0o700});
	const path = join(directory, 'control.key');
	try { await writeFile(path, randomBytes(32).toString('hex'), {flag: 'wx', mode: 0o600}); }
	catch (err) { if (err.code !== 'EEXIST') throw err; }
	for (let i = 0; i < 10; i++) {
		const key = await readFile(path, 'utf8');
		if (/^[a-f0-9]{64}$/.test(key)) return key;
		if (key) break;
		await delay(20);
	}
	throw new Error('Invalid local bridge credential');
}

export async function control(op, params = {}) {
	const key = await credential();
	const request = async () => {
		const nonce = randomBytes(24).toString('hex');
		const base = `http://${address}`;
		const proof = await fetch(`${base}/identify/${nonce}`, {redirect:'error', signal:AbortSignal.timeout(2000)});
		if (!matches(signature(key, 'identify', nonce, ''), proof.headers.get('x-webmcp-proof'))) throw new Error('Port belongs to another service');
		const body = JSON.stringify({op,params});
		return fetch(`${base}/control`, {method:'POST', redirect:'error', signal:AbortSignal.timeout(65000),
			headers:{'Content-Type':'application/json','x-webmcp-nonce':nonce,'x-webmcp-proof':signature(key,'control',nonce,body)},body});
	};
	let response;
	try { response = await request(); }
	catch (err) {
		if (err.cause?.code !== 'ECONNREFUSED' && err.code !== 'ConnectionRefused' && err.code !== 'ECONNREFUSED') throw err;
		const child = spawn(process.execPath, [fileURLToPath(new URL('./main.js', import.meta.url)), '--daemon'], {
			detached: true, windowsHide: true, stdio: 'ignore',
		});
		child.on('error', () => {});
		child.unref();
		for (let i = 0; i < 50; i++) {
			await delay(100);
			try { response = await request(); break; }
			catch (error) { if (error.cause?.code !== 'ECONNREFUSED' && !['ECONNREFUSED','ConnectionRefused'].includes(error.code)) throw error; }
		}
		if (!response) throw new Error('Local WebMCP bridge did not start');
	}
	const value = await response.json();
	if (!response.ok) throw new Error(value.error || 'Local bridge rejected request');
	return value;
}
