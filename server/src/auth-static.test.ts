import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { registerAuth } from './auth.ts';
import { config } from './config.ts';

// Fastify injection exercises real hooks/static routing without listen(), collectors or timers.
test('token page loads public pure canvas script while all data routes and lookalike paths remain protected', async t => {
  const previous = Object.getOwnPropertyDescriptor(config, 'authToken')!;
  const token = 'fixture-token-with-&-query';
  Object.defineProperty(config, 'authToken', { ...previous, value: token });
  const app = Fastify({ logger: false });
  t.after(async () => { Object.defineProperty(config, 'authToken', previous); await app.close(); });
  registerAuth(app);
  app.get('/health', async () => ({ ok: true }));
  for (const url of ['/api/snapshot', '/api/screen', '/stream', '/api/private.js']) {
    app.get(url, async () => ({ sessions: [{ title: 'private fixture' }] }));
  }
  await app.register(fastifyStatic, { root: fileURLToPath(new URL('../public/', import.meta.url)), prefix: '/' });
  assert.equal(app.server.listening, false);
  assert.equal((await app.inject('/')).statusCode, 401);
  const response = await app.inject(`/?token=${encodeURIComponent(token)}`);
  assert.equal(response.statusCode, 200);
  const scriptPath = response.body.match(/<script src="([^"]+)"><\/script>/)?.[1];
  assert.equal(scriptPath, './session-view.js');
  const scriptUrl = new URL(scriptPath!, `http://fixture/?token=${encodeURIComponent(token)}`);
  assert.equal(scriptUrl.search, '');
  const script = await app.inject(scriptUrl.pathname);
  assert.equal(script.statusCode, 200);
  assert.match(String(script.headers['content-type']), /javascript/);
  assert.equal(script.body, readFileSync(new URL('../public/session-view.js', import.meta.url), 'utf8'));
  assert.equal(script.body.includes(token), false);
  assert.equal((await app.inject('/session-view.js?v=1')).statusCode, 200);
  assert.equal((await app.inject({ method: 'HEAD', url: '/session-view.js' })).statusCode, 200);
  assert.equal((await app.inject('/health')).statusCode, 200);
  for (const path of ['/api/snapshot', '/api/screen', '/stream', '/api/private.js', '/index.html',
    '/session-view.js.map', '/session-view.js/secret', '/session-view.js/', '/other.js',
    '/api/session-view.js', '/SESSION-VIEW.JS', '/session-view%2ejs', '/%73ession-view.js']) {
    const denied = await app.inject(path);
    assert.equal(denied.statusCode, 401, path);
    assert.equal(denied.headers['www-authenticate'], 'Bearer realm="agent-dashboard"');
    assert.equal(denied.body.includes('private fixture'), false);
  }
  assert.equal((await app.inject('/api/snapshot?token=wrong')).statusCode, 401);
  assert.equal((await app.inject(`/api/snapshot?token=${encodeURIComponent(token)}`)).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/snapshot', headers: { authorization: `Bearer ${token}` } })).statusCode, 200);
  assert.equal(app.server.listening, false);
});
