import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { publishCloudflarePages, getCloudflarePagesStatus } from '../src/site-publisher.js';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'publisher-'));
  const site = path.join(root, 'demo');
  await fs.mkdir(path.join(site, 'assets'), { recursive: true });
  await fs.writeFile(path.join(site, 'index.html'), '<h1>Hello</h1>');
  await fs.writeFile(path.join(site, 'assets', 'app.js'), 'console.log(1)');
  await fs.writeFile(path.join(site, 'site-data.json'), 'private');
  await fs.writeFile(path.join(site, 'manifest.json'), 'private');
  await fs.writeFile(path.join(site, '.secret'), 'private');
  return { root, site };
}
const cfg = { accountId: 'acct/1', apiToken: 'api-secret', projectName: 'my project' };
const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200 });

test('publishes with upload-token then JWT auth, md5 manifest, and selective missing upload', async () => {
  const { root } = await fixture(); const calls: Array<{ url: string; init: RequestInit }> = [];
  const contents: string[] = [];
  const fetchFn = async (url: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/upload-token')) { assert.equal(init.method, 'GET'); assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer api-secret'); return ok({ jwt: 'upload-jwt' }); }
    if (String(url).endsWith('/check-missing')) {
      const hashes = JSON.parse(String(init.body)).hashes; assert.equal(hashes.length, 2); assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer upload-jwt'); return ok([hashes[0]]);
    }
    if (String(url).endsWith('/assets/upload')) {
      const assets = JSON.parse(String(init.body)); contents.push(assets[0].key); assert.ok(['text/html', 'application/javascript'].includes(assets[0].metadata.contentType)); return ok({});
    }
    const form = calls[3].init.body as FormData; assert.equal((await form.get('manifest'))?.toString().includes('"/index.html"'), true); return ok({ id: 'dep-1', url: 'https://demo.pages.dev' });
  };
  const deployment = await publishCloudflarePages(root, 'demo', 'source-1', { config: cfg, fetchFn });
  assert.equal(deployment.id, 'dep-1'); assert.equal(calls.length, 4);
  assert.match(calls[0].url, new RegExp('accounts/acct%2F1/pages/projects/my%20project/upload-token$'));
  assert.equal(calls[1].url, 'https://api.cloudflare.com/client/v4/pages/assets/check-missing');
  assert.equal(calls[2].url, 'https://api.cloudflare.com/client/v4/pages/assets/upload');
  assert.match(calls[3].url, /\/deployments$/);
  assert.equal(contents.length, 1);
  await fs.rm(root, { recursive: true, force: true });
});

test('skips asset upload when check-missing is empty', async () => {
  const { root } = await fixture(); let uploads = 0; const fetchFn = async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).endsWith('/upload-token')) return ok({ jwt: 'jwt' });
    if (String(url).endsWith('/check-missing')) return ok([]);
    if (String(url).endsWith('/assets-upload')) uploads++;
    return ok({ id: 'dep' });
  };
  await publishCloudflarePages(root, 'demo', 's', { config: cfg, fetchFn }); assert.equal(uploads, 0); await fs.rm(root, { recursive: true, force: true });
});

test('normalizes malformed Cloudflare failures and rejects missing config', async () => {
  const { root } = await fixture();
  await assert.rejects(() => publishCloudflarePages(root, 'demo', 's', { config: cfg, fetchFn: async () => new Response('not-json', { status: 500 }) }), /Cloudflare request failed \(500\)/);
  await assert.rejects(() => publishCloudflarePages(root, 'demo', 's', { config: {} }), (error: unknown) => error instanceof Error && 'statusCode' in error && error.statusCode === 503);
  assert.deepEqual(getCloudflarePagesStatus({}), { configured: false, project: null });
  await fs.rm(root, { recursive: true, force: true });
});
