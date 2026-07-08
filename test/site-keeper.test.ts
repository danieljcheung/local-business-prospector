import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { keepGeneratedSite, type R2Uploader, type KeepSiteProgressEvent } from '../src/site-keeper.js';
import { readSiteManifest, writeSiteManifest, type Manifest, type ManifestSiteEntry } from '../src/site-generator.js';

class FakeR2Uploader implements R2Uploader {
  calls: Array<{
    bucket: string;
    key: string;
    body: Buffer;
    contentType: 'application/zip';
    metadata: Record<string, string>;
  }> = [];

  async putZip(input: {
    bucket: string;
    key: string;
    body: Buffer;
    contentType: 'application/zip';
    metadata: Record<string, string>;
  }): Promise<{ etag?: string }> {
    this.calls.push(input);
    return { etag: 'fake-etag' };
  }
}

test('keepGeneratedSite uploads a ZIP and persists manifest metadata on success, and is idempotent', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'keep-test-success-'));
  const slug = 'austin-nail-spa';
  const placeId = 'place_nail_1';
  const siteDir = path.join(outputDir, slug);
  await fs.mkdir(siteDir, { recursive: true });

  const htmlContent = '<html><body>Nail Spa</body></html>';
  const siteDataContent = JSON.stringify({
    place_id: placeId,
    generated_at: '2026-07-08T00:00:00.000Z'
  });
  const cssContent = 'body { color: red; }';

  await fs.writeFile(path.join(siteDir, 'index.html'), htmlContent, 'utf8');
  await fs.writeFile(path.join(siteDir, 'site-data.json'), siteDataContent, 'utf8');
  
  const assetsDir = path.join(siteDir, 'assets');
  await fs.mkdir(assetsDir, { recursive: true });
  await fs.writeFile(path.join(assetsDir, 'style.css'), cssContent, 'utf8');

  const manifest: Manifest = {
    generated_at: '2026-07-08T00:00:00.000Z',
    output_dir: outputDir,
    sites: [{
      place_id: placeId,
      name: 'Austin Nail Spa',
      slug,
      site_dir: siteDir,
      site_index: 'index.html',
      status: 'success',
      warnings: [],
      generated_at: '2026-07-08T00:00:00.000Z',
      keep_status: 'not_kept'
    }]
  };
  await writeSiteManifest(path.join(outputDir, 'manifest.json'), manifest);

  const env: NodeJS.ProcessEnv = {
    CLOUDFLARE_R2_BUCKET: 'my-bucket',
    CLOUDFLARE_R2_ACCESS_KEY_ID: 'my-access-key',
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'my-secret-key',
    CLOUDFLARE_R2_ACCOUNT_ID: 'my-account-id',
    CLOUDFLARE_R2_PREFIX: 'custom-prefix',
    CLOUDFLARE_PAGES_PROJECT_NAME: 'my-pages-project',
    CLOUDFLARE_PAGES_CUSTOMER_BASE_URL: 'https://customer.domain'
  };

  const uploader = new FakeR2Uploader();
  const fixedNow = new Date('2026-07-08T12:00:00.000Z');
  const progressEvents: KeepSiteProgressEvent[] = [];

  const result = await keepGeneratedSite({
    outputDir,
    slug,
    placeId,
    env,
    now: fixedNow,
    uploader,
    onProgress: (ev) => progressEvents.push(ev)
  });

  // Verify return value
  assert.strictEqual(result.alreadyKept, false);
  assert.strictEqual(result.url, `/sites/${slug}/index.html`);
  assert.strictEqual(result.keep.id, '2026-07-08T12-00-00-000Z');
  assert.strictEqual(result.keep.source_generated_at, '2026-07-08T00:00:00.000Z');
  assert.strictEqual(result.keep.storage.provider, 'cloudflare-r2');
  assert.strictEqual(result.keep.storage.bucket, 'my-bucket');
  assert.strictEqual(result.keep.storage.key, 'custom-prefix/austin-nail-spa/2026-07-08T12-00-00-000Z/site.zip');
  assert.strictEqual(result.keep.storage.etag, 'fake-etag');
  assert.strictEqual(result.keep.storage.content_type, 'application/zip');
  assert.deepStrictEqual(result.keep.storage.contains.sort(), ['assets/style.css', 'index.html', 'site-data.json']);
  assert.strictEqual(result.keep.hosting.provider, 'cloudflare-pages');
  assert.strictEqual(result.keep.hosting.status, 'scaffolded');
  assert.strictEqual(result.keep.hosting.project_name, 'my-pages-project');
  assert.strictEqual(result.keep.hosting.planned_url, 'https://customer.domain/austin-nail-spa/');

  // Verify progress events
  assert.deepStrictEqual(progressEvents, [
    { stage: 'packaging', message: 'Packaging generated site ZIP' },
    { stage: 'uploading', message: 'Uploading kept site to Cloudflare R2' },
    { stage: 'recording', message: 'Recording kept site metadata' }
  ]);

  // Verify uploader call
  assert.strictEqual(uploader.calls.length, 1);
  const uploaderCall = uploader.calls[0];
  assert.strictEqual(uploaderCall.bucket, 'my-bucket');
  assert.strictEqual(uploaderCall.key, 'custom-prefix/austin-nail-spa/2026-07-08T12-00-00-000Z/site.zip');
  assert.strictEqual(uploaderCall.contentType, 'application/zip');
  assert.strictEqual(uploaderCall.metadata.slug, slug);
  assert.strictEqual(uploaderCall.metadata.place_id, placeId);
  assert.strictEqual(typeof uploaderCall.metadata.sha256, 'string');

  // Verify ZIP contents using JSZip
  const zip = await JSZip.loadAsync(uploaderCall.body);
  const zipIndex = zip.file('index.html');
  const zipSiteData = zip.file('site-data.json');
  const zipCss = zip.file('assets/style.css');

  assert.ok(zipIndex, 'ZIP should contain index.html');
  assert.ok(zipSiteData, 'ZIP should contain site-data.json');
  assert.ok(zipCss, 'ZIP should contain assets/style.css');

  assert.strictEqual(await zipIndex.async('string'), htmlContent);
  assert.strictEqual(await zipSiteData.async('string'), siteDataContent);
  assert.strictEqual(await zipCss.async('string'), cssContent);

  // Verify updated manifest on disk
  const updatedManifest = await readSiteManifest(path.join(outputDir, 'manifest.json'), outputDir);
  const updatedSite = updatedManifest.sites[0];
  assert.strictEqual(updatedSite.keep_status, 'kept');
  assert.deepStrictEqual(updatedSite.latest_kept_version, result.keep);
  assert.deepStrictEqual(updatedSite.kept_versions, [result.keep]);

  // Call keepGeneratedSite a second time (idempotency check)
  const resultSecond = await keepGeneratedSite({
    outputDir,
    slug,
    placeId,
    env,
    now: fixedNow,
    uploader
  });

  assert.strictEqual(resultSecond.alreadyKept, true);
  assert.deepStrictEqual(resultSecond.keep, result.keep);
  // Uploader call count should still be 1
  assert.strictEqual(uploader.calls.length, 1);

  // Manifest should not have been mutated again
  const finalManifest = await readSiteManifest(path.join(outputDir, 'manifest.json'), outputDir);
  assert.deepStrictEqual(finalManifest.sites[0].kept_versions, [result.keep]);

  // Clean up
  await fs.rm(outputDir, { recursive: true, force: true });
});

test('keepGeneratedSite failure cases', async () => {
  const baseOutputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'keep-test-failures-'));
  
  const setupSite = async (slug: string, placeId: string, customManifestFn?: (m: Manifest) => void) => {
    const outputDir = path.join(baseOutputDir, slug);
    await fs.mkdir(outputDir, { recursive: true });
    const siteDir = path.join(outputDir, slug);
    await fs.mkdir(siteDir, { recursive: true });

    await fs.writeFile(path.join(siteDir, 'index.html'), '<html></html>', 'utf8');
    await fs.writeFile(path.join(siteDir, 'site-data.json'), JSON.stringify({
      place_id: placeId,
      generated_at: '2026-07-08T00:00:00.000Z'
    }), 'utf8');

    const manifest: Manifest = {
      generated_at: '2026-07-08T00:00:00.000Z',
      output_dir: outputDir,
      sites: [{
        place_id: placeId,
        name: 'Failure Spa',
        slug,
        site_dir: siteDir,
        site_index: 'index.html',
        status: 'success',
        warnings: [],
        generated_at: '2026-07-08T00:00:00.000Z',
        keep_status: 'not_kept'
      }]
    };
    if (customManifestFn) {
      customManifestFn(manifest);
    }
    await writeSiteManifest(path.join(outputDir, 'manifest.json'), manifest);
    return { outputDir, siteDir };
  };

  const baseEnv: NodeJS.ProcessEnv = {
    CLOUDFLARE_R2_BUCKET: 'my-bucket',
    CLOUDFLARE_R2_ACCESS_KEY_ID: 'my-access-key',
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'my-secret-key',
    CLOUDFLARE_R2_ACCOUNT_ID: 'my-account-id',
  };

  // 1. Missing config
  {
    const slug = 'missing-config';
    const placeId = 'place_fail_1';
    const { outputDir } = await setupSite(slug, placeId);
    const uploader = new FakeR2Uploader();

    await assert.rejects(
      keepGeneratedSite({
        outputDir,
        slug,
        placeId,
        env: {}, // empty env
        uploader
      }),
      /Cloudflare R2 storage is not configured/
    );

    const manifest = await readSiteManifest(path.join(outputDir, 'manifest.json'), outputDir);
    assert.strictEqual(manifest.sites[0].keep_status, 'not_kept');
  }

  // 2. Invalid slug
  {
    const slug = 'invalid_slug'; // contains underscore
    const placeId = 'place_fail_2';
    const { outputDir } = await setupSite('valid-slug', placeId); // setup valid on disk first
    const uploader = new FakeR2Uploader();

    await assert.rejects(
      keepGeneratedSite({
        outputDir,
        slug, // invalid slug passed
        placeId,
        env: baseEnv,
        uploader
      }),
      /Invalid site slug/
    );

    const manifest = await readSiteManifest(path.join(outputDir, 'manifest.json'), outputDir);
    assert.strictEqual(manifest.sites[0].keep_status, 'not_kept');
  }

  // 3. Missing site-data.json
  {
    const slug = 'missing-site-data';
    const placeId = 'place_fail_3';
    const { outputDir, siteDir } = await setupSite(slug, placeId);
    await fs.rm(path.join(siteDir, 'site-data.json'));
    const uploader = new FakeR2Uploader();

    await assert.rejects(
      keepGeneratedSite({
        outputDir,
        slug,
        placeId,
        env: baseEnv,
        uploader
      }),
      /Generated site data not found/
    );

    const manifest = await readSiteManifest(path.join(outputDir, 'manifest.json'), outputDir);
    assert.strictEqual(manifest.sites[0].keep_status, 'not_kept');
  }

  // 4. Unsupported symlink
  {
    const slug = 'has-symlink';
    const placeId = 'place_fail_4';
    const { outputDir, siteDir } = await setupSite(slug, placeId);
    await fs.symlink(path.join(siteDir, 'index.html'), path.join(siteDir, 'symlink.html'));
    const uploader = new FakeR2Uploader();

    await assert.rejects(
      keepGeneratedSite({
        outputDir,
        slug,
        placeId,
        env: baseEnv,
        uploader
      }),
      /Generated site contains unsupported file type/
    );

    const manifest = await readSiteManifest(path.join(outputDir, 'manifest.json'), outputDir);
    assert.strictEqual(manifest.sites[0].keep_status, 'not_kept');
  }

  // 5. Max ZIP size exceeded
  {
    const slug = 'size-exceeded';
    const placeId = 'place_fail_5';
    const { outputDir } = await setupSite(slug, placeId);
    const uploader = new FakeR2Uploader();
    const env = {
      ...baseEnv,
      KEEP_SITE_MAX_ZIP_BYTES: '5' // tiny limit
    };

    await assert.rejects(
      keepGeneratedSite({
        outputDir,
        slug,
        placeId,
        env,
        uploader
      }),
      /Generated site ZIP exceeds KEEP_SITE_MAX_ZIP_BYTES/
    );

    const manifest = await readSiteManifest(path.join(outputDir, 'manifest.json'), outputDir);
    assert.strictEqual(manifest.sites[0].keep_status, 'not_kept');
  }

  // Clean up
  await fs.rm(baseOutputDir, { recursive: true, force: true });
});
