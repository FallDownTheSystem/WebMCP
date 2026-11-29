import {createHmac, timingSafeEqual} from 'node:crypto';

export function signature(key, direction, nonce, body) {
	return createHmac('sha256', key).update(`${direction}\n${nonce}\n`).update(body).digest('hex');
}
export function matches(expected, actual) {
	if (typeof actual !== 'string' || !/^[a-f0-9]{64}$/.test(actual)) return false;
	return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
}
