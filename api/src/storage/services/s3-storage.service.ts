import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHash, createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import {
  ReadStreamOptions,
  StorageFileMetadata,
  StorageService,
} from '../storage.service.js';
import { sanitizeStorageKey } from '../utils/storage-key.util.js';

export interface S3StorageOptions {
  endpoint: string;
  bucket: string;
  region?: string;
  accessKey: string;
  secretKey: string;
  forcePathStyle?: boolean;
  requestTimeoutMs?: number;
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(payload: Buffer): string {
  return createHash('sha256').update(payload).digest('hex');
}

function encodeS3PathSegments(rawPath: string): string {
  return rawPath
    .split('/')
    .map((seg) =>
      encodeURIComponent(seg).replace(
        /[!'()*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join('/');
}

async function toBuffer(
  data: Buffer | Uint8Array | string | Readable,
): Promise<Buffer> {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (typeof data === 'string') return Buffer.from(data, 'utf8');

  const chunks: Buffer[] = [];
  for await (const chunk of data) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * S3StorageService (§5.2, #101)
 *
 * Production AWS SigV4 S3/MinIO object storage driver matching the shared
 * `orvia-documents` bucket consumed asynchronously by the Python RAG worker.
 */
@Injectable()
export class S3StorageService implements StorageService {
  private readonly logger = new Logger(S3StorageService.name);
  private readonly endpointUrl: URL;
  private readonly bucket: string;
  private readonly region: string;
  private readonly accessKey: string;
  private readonly secretKey: string;
  private readonly forcePathStyle: boolean;
  private readonly requestTimeoutMs: number;

  constructor(options: S3StorageOptions) {
    const cleanedEndpoint = options.endpoint?.trim();
    const cleanedBucket = options.bucket?.trim().replace(/^\/+|\/+$/g, '');
    if (!cleanedEndpoint) {
      throw new Error('S3StorageService requires S3_ENDPOINT (or MINIO_ENDPOINT)');
    }
    if (!cleanedBucket) {
      throw new Error('S3StorageService requires S3_BUCKET (or MINIO_BUCKET)');
    }
    if (!options.accessKey?.trim() || !options.secretKey?.trim()) {
      throw new Error(
        'S3StorageService requires S3_ACCESS_KEY and S3_SECRET_KEY (or MINIO_ROOT_*)',
      );
    }
    this.endpointUrl = new URL(cleanedEndpoint);
    this.bucket = cleanedBucket;
    this.region = options.region?.trim() || 'us-east-1';
    this.accessKey = options.accessKey.trim();
    this.secretKey = options.secretKey.trim();
    this.forcePathStyle = options.forcePathStyle ?? true;
    this.requestTimeoutMs = Math.max(1000, options.requestTimeoutMs ?? 30000);
  }

  private buildObjectUrl(cleanKey: string): URL {
    const base = new URL(this.endpointUrl.toString());
    const basePath = base.pathname.replace(/\/+$/g, '');
    if (this.forcePathStyle) {
      base.pathname = `${basePath}/${encodeS3PathSegments(this.bucket)}/${encodeS3PathSegments(cleanKey)}`;
    } else {
      base.hostname = `${this.bucket}.${base.hostname}`;
      base.pathname = `${basePath}/${encodeS3PathSegments(cleanKey)}`;
    }
    return base;
  }

  private buildBucketUrl(): URL {
    const base = new URL(this.endpointUrl.toString());
    const basePath = base.pathname.replace(/\/+$/g, '');
    if (this.forcePathStyle) {
      base.pathname = `${basePath}/${encodeS3PathSegments(this.bucket)}`;
    } else {
      base.hostname = `${this.bucket}.${base.hostname}`;
      base.pathname = basePath || '/';
    }
    return base;
  }

  private buildSignedHeaders(params: {
    method: string;
    url: URL;
    payload: Buffer;
    extraHeaders?: Record<string, string>;
  }): Record<string, string> {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(params.payload);

    const signable: Record<string, string> = {
      host: params.url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };

    const outputHeaders: Record<string, string> = {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };

    for (const [rawKey, rawVal] of Object.entries(params.extraHeaders ?? {})) {
      const lower = rawKey.toLowerCase();
      if (lower === 'range' || lower === 'content-type') {
        signable[lower] = rawVal.trim();
      }
      outputHeaders[rawKey] = rawVal;
    }

    const sortedKeys = Object.keys(signable).sort();
    const canonicalHeaders = sortedKeys
      .map((k) => `${k}:${signable[k]}\n`)
      .join('');
    const signedHeaders = sortedKeys.join(';');
    const canonicalUri = params.url.pathname || '/';
    const canonicalQuery = params.url.search
      ? params.url.search.slice(1)
      : '';

    const canonicalRequest = [
      params.method.toUpperCase(),
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(Buffer.from(canonicalRequest, 'utf8')),
    ].join('\n');

    const kDate = hmacSha256(`AWS4${this.secretKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = createHmac('sha256', kSigning)
      .update(stringToSign, 'utf8')
      .digest('hex');

    outputHeaders.Authorization =
      `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;
    return outputHeaders;
  }

  private async ensureBucketExists(): Promise<void> {
    const url = this.buildBucketUrl();
    const empty = Buffer.alloc(0);
    const headers = this.buildSignedHeaders({
      method: 'PUT',
      url,
      payload: empty,
    });
    const res = await fetch(url, {
      method: 'PUT',
      headers,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!res.ok && res.status !== 409) {
      const body = await res.text().catch(() => '');
      throw new Error(
        `Failed to create S3 bucket "${this.bucket}" (${res.status}): ${body.slice(0, 200)}`,
      );
    }
  }

  async save(
    key: string,
    data: Buffer | Uint8Array | string | Readable,
  ): Promise<void> {
    const cleanKey = sanitizeStorageKey(key);
    const payload = await toBuffer(data);
    const url = this.buildObjectUrl(cleanKey);

    const doPut = async () => {
      const headers = this.buildSignedHeaders({
        method: 'PUT',
        url,
        payload,
        extraHeaders: { 'Content-Type': 'application/octet-stream' },
      });
      return fetch(url, {
        method: 'PUT',
        headers,
        body: new Uint8Array(payload),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    };

    let res = await doPut();
    if (res.status === 404) {
      const text = await res.text().catch(() => '');
      if (text.includes('NoSuchBucket')) {
        this.logger.warn(
          `Bucket "${this.bucket}" missing during save; creating it before retrying PUT.`,
        );
        await this.ensureBucketExists();
        res = await doPut();
      } else {
        throw new Error(`S3 PUT failed for "${cleanKey}" (${res.status}): ${text.slice(0, 200)}`);
      }
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`S3 PUT failed for "${cleanKey}" (${res.status}): ${text.slice(0, 200)}`);
    }
  }

  async read(key: string, options?: ReadStreamOptions): Promise<Readable> {
    const cleanKey = sanitizeStorageKey(key);
    const url = this.buildObjectUrl(cleanKey);
    const extraHeaders: Record<string, string> = {};
    if (options?.start !== undefined || options?.end !== undefined) {
      if (options.start !== undefined && options.start < 0) {
        throw new BadRequestException('Invalid byte range start');
      }
      const start = options.start ?? 0;
      const end = options.end !== undefined ? String(options.end) : '';
      extraHeaders.Range = `bytes=${start}-${end}`;
    }

    const headers = this.buildSignedHeaders({
      method: 'GET',
      url,
      payload: Buffer.alloc(0),
      extraHeaders,
    });
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (res.status === 404) {
      throw new NotFoundException(`File not found in storage: ${key}`);
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      throw new Error(`S3 GET failed for "${cleanKey}" (${res.status}): ${text.slice(0, 200)}`);
    }
    return Readable.fromWeb(res.body as unknown as NodeWebReadableStream);
  }

  async exists(key: string): Promise<boolean> {
    const cleanKey = sanitizeStorageKey(key);
    const url = this.buildObjectUrl(cleanKey);
    const headers = this.buildSignedHeaders({
      method: 'HEAD',
      url,
      payload: Buffer.alloc(0),
    });
    const res = await fetch(url, {
      method: 'HEAD',
      headers,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (res.status === 404) return false;
    if (res.ok) return true;
    throw new Error(`S3 HEAD failed for "${cleanKey}" (${res.status})`);
  }

  async delete(key: string): Promise<void> {
    const cleanKey = sanitizeStorageKey(key);
    const url = this.buildObjectUrl(cleanKey);
    const headers = this.buildSignedHeaders({
      method: 'DELETE',
      url,
      payload: Buffer.alloc(0),
    });
    const res = await fetch(url, {
      method: 'DELETE',
      headers,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (res.status === 404 || res.ok) return;
    const text = await res.text().catch(() => '');
    throw new Error(`S3 DELETE failed for "${cleanKey}" (${res.status}): ${text.slice(0, 200)}`);
  }

  async getMetadata(key: string): Promise<StorageFileMetadata> {
    const cleanKey = sanitizeStorageKey(key);
    const url = this.buildObjectUrl(cleanKey);
    const headers = this.buildSignedHeaders({
      method: 'HEAD',
      url,
      payload: Buffer.alloc(0),
    });
    const res = await fetch(url, {
      method: 'HEAD',
      headers,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (res.status === 404) {
      throw new NotFoundException(`File not found in storage: ${key}`);
    }
    if (!res.ok) {
      throw new Error(`S3 HEAD metadata failed for "${cleanKey}" (${res.status})`);
    }
    const contentLength = Number.parseInt(res.headers.get('content-length') || '0', 10);
    const lastModRaw = res.headers.get('last-modified');
    const contentType = res.headers.get('content-type') || undefined;
    return {
      size: Number.isFinite(contentLength) ? contentLength : 0,
      lastModified: lastModRaw ? new Date(lastModRaw) : undefined,
      contentType,
    };
  }
}
