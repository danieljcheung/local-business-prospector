import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export interface CloudflarePublisherConfig {
  accountId?: string;
  apiToken?: string;
  projectName?: string;
}
export interface PublishedDeployment {
  id: string;
  url?: string;
  project: string;
  published_at: string;
  source_generated_at: string;
}
export interface SitePublisherOptions {
  fetchFn?: typeof fetch;
  config?: CloudflarePublisherConfig;
}

function configFromEnv(env: NodeJS.ProcessEnv): CloudflarePublisherConfig {
  return { accountId: env.CLOUDFLARE_ACCOUNT_ID || env.CLOUDFLARE_R2_ACCOUNT_ID, apiToken: env.CLOUDFLARE_API_TOKEN, projectName: env.CLOUDFLARE_PAGES_PROJECT_NAME };
}
function assertConfig(config: CloudflarePublisherConfig): asserts config is Required<CloudflarePublisherConfig> {
  if (!config.accountId || !config.apiToken || !config.projectName) throw Object.assign(new Error('Cloudflare Pages publishing is not configured'), { statusCode: 503 });
}
async function jsonResponse(response: Response): Promise<any> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body?.errors?.[0]?.message || body?.message || `Cloudflare request failed (${response.status})`), { statusCode: 502 });
  return body?.result ?? body;
}
function contentTypeFor(name: string): string {
  const ext = path.extname(name).toLowerCase();
  const types: Record<string, string> = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2' };
  return types[ext] || 'application/octet-stream';
}


export async function publishCloudflarePages(outputDir: string, slug: string, sourceGeneratedAt: string, options: SitePublisherOptions = {}): Promise<PublishedDeployment> {
  const fetchFn = options.fetchFn || fetch;
  const config = options.config || configFromEnv(process.env);
  assertConfig(config);
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(config.accountId)}/pages/projects/${encodeURIComponent(config.projectName)}`;
  const files = new Map<string, Buffer>();
  async function walk(dir: string, prefix = ''): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'site-data.json' || entry.name === 'manifest.json') continue;
      const full = path.join(dir, entry.name); const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(full, rel); else if (entry.isFile()) files.set(rel, await fs.readFile(full));
    }
  }
  await walk(path.join(outputDir, slug));
  const hashes = new Map<string, string>();
  for (const [name, data] of files) hashes.set(name, crypto.createHash('md5').update(data).digest('hex'));
  const apiHeaders = { Authorization: `Bearer ${config.apiToken}` };
  const token = await jsonResponse(await fetchFn(`${base}/upload-token`, { method: 'GET', headers: apiHeaders }));
  const uploadToken = token?.jwt || token?.token || token;
  if (!uploadToken) throw Object.assign(new Error('Cloudflare returned no upload token'), { statusCode: 502 });
  const jwtHeaders = { Authorization: `Bearer ${String(uploadToken)}` };
  const assetBase = 'https://api.cloudflare.com/client/v4/pages/assets';
  const missingResult = await jsonResponse(await fetchFn(`${assetBase}/check-missing`, { method: 'POST', headers: { ...jwtHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ hashes: [...hashes.values()] }) }));
  const missing = new Set<string>(Array.isArray(missingResult) ? missingResult : (missingResult?.missing || []));
  if (missing.size) {
    const assets = [...files].filter(([name]) => missing.has(hashes.get(name)!)).map(([name, data]) => ({
      key: hashes.get(name)!,
      value: data.toString('base64'),
      metadata: { contentType: contentTypeFor(name) },
      base64: true
    }));
    await jsonResponse(await fetchFn(`${assetBase}/upload`, { method: 'POST', headers: { ...jwtHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(assets) }));
  }
  const manifest: Record<string, string> = {}; for (const [name, hash] of hashes) manifest[`/${name}`] = hash;
  const deploymentForm = new FormData();
  deploymentForm.append('manifest', JSON.stringify(manifest));
  const deployment = await jsonResponse(await fetchFn(`${base}/deployments`, { method: 'POST', headers: apiHeaders, body: deploymentForm }));
  const id = deployment?.id || deployment?.deployment_id;
  if (!id) throw Object.assign(new Error('Cloudflare returned no deployment id'), { statusCode: 502 });
  return { id, url: deployment?.url || deployment?.domain, project: config.projectName, published_at: new Date().toISOString(), source_generated_at: sourceGeneratedAt };
}

export function getCloudflarePagesStatus(env: NodeJS.ProcessEnv = process.env) {
  return { configured: Boolean((env.CLOUDFLARE_ACCOUNT_ID || env.CLOUDFLARE_R2_ACCOUNT_ID) && env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_PAGES_PROJECT_NAME), project: env.CLOUDFLARE_PAGES_PROJECT_NAME || null };
}
