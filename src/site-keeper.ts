import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { readSiteManifest, writeSiteManifest } from './site-generator.js';
import type { ManifestSiteEntry, KeptSiteVersion } from './site-generator.js';

export interface KeepSiteConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;
  maxZipBytes: number;
  pagesProjectName: string | null;
  pagesCustomerBaseUrl: string | null;
}

export function getKeepSiteConfig(env: NodeJS.ProcessEnv): KeepSiteConfig {
  const bucket = env.CLOUDFLARE_R2_BUCKET;
  const accessKeyId = env.CLOUDFLARE_R2_ACCESS_KEY_ID;
  const secretAccessKey = env.CLOUDFLARE_R2_SECRET_ACCESS_KEY;
  const endpointUrl = env.CLOUDFLARE_R2_ENDPOINT;
  const accountId = env.CLOUDFLARE_R2_ACCOUNT_ID;

  if (
    !bucket || !bucket.trim() ||
    !accessKeyId || !accessKeyId.trim() ||
    !secretAccessKey || !secretAccessKey.trim() ||
    (!endpointUrl?.trim() && !accountId?.trim())
  ) {
    throw new Error('Cloudflare R2 storage is not configured');
  }

  const endpoint = endpointUrl?.trim()
    ? endpointUrl.trim()
    : `https://${accountId!.trim()}.r2.cloudflarestorage.com`;

  const region = env.CLOUDFLARE_R2_REGION?.trim() || 'auto';
  const prefix = env.CLOUDFLARE_R2_PREFIX?.trim() || 'kept-sites';

  let maxZipBytes = 26214400;
  if (env.KEEP_SITE_MAX_ZIP_BYTES?.trim()) {
    const parsed = parseInt(env.KEEP_SITE_MAX_ZIP_BYTES, 10);
    if (!isNaN(parsed)) {
      maxZipBytes = parsed;
    }
  }

  const pagesProjectName = env.CLOUDFLARE_PAGES_PROJECT_NAME?.trim() || null;
  const pagesCustomerBaseUrl = env.CLOUDFLARE_PAGES_CUSTOMER_BASE_URL?.trim() || null;

  return {
    endpoint,
    region,
    bucket: bucket.trim(),
    accessKeyId: accessKeyId.trim(),
    secretAccessKey: secretAccessKey.trim(),
    prefix,
    maxZipBytes,
    pagesProjectName,
    pagesCustomerBaseUrl,
  };
}

export interface KeepSiteProgressEvent {
  stage: 'packaging' | 'uploading' | 'recording';
  message: string;
}

export interface KeepGeneratedSiteInput {
  outputDir: string;
  slug: string;
  placeId: string;
  env: NodeJS.ProcessEnv;
  now?: Date;
  uploader?: R2Uploader;
  onProgress?: (event: KeepSiteProgressEvent) => void;
}

export interface KeepSiteResult {
  site: ManifestSiteEntry;
  url: string;
  keep: KeptSiteVersion;
  alreadyKept: boolean;
}

export interface R2Uploader {
  putZip(input: {
    bucket: string;
    key: string;
    body: Buffer;
    contentType: 'application/zip';
    metadata: Record<string, string>;
  }): Promise<{ etag?: string }>;
}

export function createCloudflareR2Uploader(config: KeepSiteConfig): R2Uploader {
  const client = new S3Client({
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey
    }
  });

  return {
    async putZip({ bucket, key, body, contentType, metadata }) {
      const command = new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        Metadata: metadata
      });
      const response = await client.send(command);
      return { etag: response.ETag };
    }
  };
}

interface ZipFileInfo {
  relativePath: string;
  absolutePath: string;
}

async function walkDirectory(dir: string, baseDir: string, files: ZipFileInfo[] = []): Promise<ZipFileInfo[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isSymbolicLink()) {
      throw new Error('Generated site contains unsupported file type');
    }

    if (entry.isDirectory()) {
      await walkDirectory(fullPath, baseDir, files);
    } else if (entry.isFile()) {
      const relPath = path.relative(baseDir, fullPath);
      const posixRelPath = relPath.split(path.sep).join('/');
      files.push({
        relativePath: posixRelPath,
        absolutePath: fullPath
      });
    } else {
      throw new Error('Generated site contains unsupported file type');
    }
  }
  return files;
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

export async function keepGeneratedSite(input: KeepGeneratedSiteInput): Promise<KeepSiteResult> {
  const { outputDir, slug, placeId, env, now = new Date(), uploader, onProgress } = input;

  if (!slug || slug.length > 80 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new Error('Invalid site slug');
  }

  if (typeof placeId !== 'string' || !placeId.trim()) {
    throw new Error('Missing required placeId');
  }

  const config = getKeepSiteConfig(env);

  const manifestPath = path.join(outputDir, 'manifest.json');
  const manifest = await readSiteManifest(manifestPath, outputDir);

  const site = manifest.sites.find(s => s.slug === slug && s.place_id === placeId);
  if (!site) {
    throw new Error('Generated site not found');
  }

  const siteDir = path.resolve(outputDir, slug);
  const resolvedBase = path.resolve(outputDir);
  const rel = path.relative(resolvedBase, siteDir);
  const isSafe = siteDir === resolvedBase || (rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel));
  if (!isSafe) {
    throw new Error('Forbidden');
  }

  const siteDataPath = path.join(siteDir, 'site-data.json');
  let siteData: unknown;
  try {
    const dataStr = await fs.readFile(siteDataPath, 'utf8');
    siteData = JSON.parse(dataStr);
  } catch {
    throw new Error('Generated site data not found');
  }

  let sourceGeneratedAt = site.generated_at;
  if (!sourceGeneratedAt && siteData && typeof siteData === 'object') {
    if ('generated_at' in siteData && typeof siteData.generated_at === 'string') {
      sourceGeneratedAt = siteData.generated_at;
    }
  }
  if (!sourceGeneratedAt) {
    sourceGeneratedAt = manifest.generated_at || new Date(0).toISOString();
  }

  if (site.latest_kept_version?.source_generated_at === sourceGeneratedAt) {
    return {
      site,
      url: `/sites/${slug}/index.html`,
      keep: site.latest_kept_version,
      alreadyKept: true
    };
  }

  onProgress?.({ stage: 'packaging', message: 'Packaging generated site ZIP' });

  const files: ZipFileInfo[] = [];
  await walkDirectory(siteDir, siteDir, files);

  const relativePaths = new Set(files.map(f => f.relativePath));
  if (!relativePaths.has('index.html') || !relativePaths.has('site-data.json')) {
    throw new Error('Generated site bundle is incomplete');
  }

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const zip = new JSZip();
  for (const file of files) {
    const content = await fs.readFile(file.absolutePath);
    zip.file(file.relativePath, content);
  }

  const zipBuffer = await zip.generateAsync({ type: 'nodebuffer' });
  if (zipBuffer.length > config.maxZipBytes) {
    throw new Error('Generated site ZIP exceeds KEEP_SITE_MAX_ZIP_BYTES');
  }

  const sha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');
  const keptAt = now.toISOString();
  const versionId = keptAt.replace(/[:.]/g, '-');

  const trimmedPrefix = config.prefix.replace(/^\/+|\/+$/g, '');
  const key = trimmedPrefix.length > 0
    ? `${trimmedPrefix}/${slug}/${versionId}/site.zip`
    : `${slug}/${versionId}/site.zip`;

  onProgress?.({ stage: 'uploading', message: 'Uploading kept site to Cloudflare R2' });

  const activeUploader = uploader || createCloudflareR2Uploader(config);
  const uploadResult = await activeUploader.putZip({
    bucket: config.bucket,
    key,
    body: zipBuffer,
    contentType: 'application/zip',
    metadata: {
      sha256,
      slug,
      place_id: placeId
    }
  });

  let plannedUrl: string | null = null;
  if (config.pagesCustomerBaseUrl) {
    const base = ensureTrailingSlash(config.pagesCustomerBaseUrl);
    plannedUrl = new URL(`${slug}/`, base).toString();
  }

  const relativePathsArray = files.map(f => f.relativePath);

  const keepVersion: KeptSiteVersion = {
    id: versionId,
    kept_at: keptAt,
    source_generated_at: sourceGeneratedAt,
    storage: {
      provider: 'cloudflare-r2',
      bucket: config.bucket,
      key,
      etag: uploadResult.etag,
      size_bytes: zipBuffer.length,
      sha256,
      content_type: 'application/zip',
      contains: relativePathsArray,
      uploaded_at: keptAt
    },
    hosting: {
      provider: 'cloudflare-pages',
      status: 'scaffolded',
      project_name: config.pagesProjectName,
      planned_url: plannedUrl,
      publish_source: 'generated-site-public-files',
      customer_safe_publish_required: true
    }
  };

  onProgress?.({ stage: 'recording', message: 'Recording kept site metadata' });

  if (!site.kept_versions) {
    site.kept_versions = [];
  }
  site.kept_versions.push(keepVersion);
  site.latest_kept_version = keepVersion;
  site.keep_status = 'kept';
  if (!site.generated_at) {
    site.generated_at = sourceGeneratedAt;
  }

  await writeSiteManifest(manifestPath, manifest);

  return {
    site,
    url: `/sites/${slug}/index.html`,
    keep: keepVersion,
    alreadyKept: false
  };
}
