import { NotFoundException } from '@nestjs/common';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { S3StorageService } from './s3-storage.service.js';

describe('S3StorageService (SigV4 MinIO/S3 driver)', () => {
  const objects = new Map<string, { body: Buffer; lastModified: string }>();
  const authHeaders: string[] = [];
  let server: Server;
  let endpoint = '';
  let service: S3StorageService;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const auth = req.headers.authorization;
      if (auth) authHeaders.push(auth);
      const key = (req.url || '').replace(/^\/orvia-documents\//, '');

      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          objects.set(key, {
            body: Buffer.concat(chunks),
            lastModified: new Date().toUTCString(),
          });
          res.writeHead(200);
          res.end();
        });
        return;
      }

      if (req.method === 'HEAD') {
        const found = objects.get(key);
        if (!found) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'content-length': String(found.body.length),
          'last-modified': found.lastModified,
          'content-type': 'application/pdf',
        });
        res.end();
        return;
      }

      if (req.method === 'GET') {
        const found = objects.get(key);
        if (!found) {
          res.writeHead(404);
          res.end();
          return;
        }
        const range = req.headers.range;
        if (range && range.startsWith('bytes=')) {
          const [rawStart, rawEnd] = range.slice(6).split('-');
          const start = Number.parseInt(rawStart || '0', 10);
          const end = rawEnd ? Number.parseInt(rawEnd, 10) : found.body.length - 1;
          const slice = found.body.subarray(start, end + 1);
          res.writeHead(206, {
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${found.body.length}`,
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, { 'content-length': String(found.body.length) });
        res.end(found.body);
        return;
      }

      if (req.method === 'DELETE') {
        objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    endpoint = `http://127.0.0.1:${addr.port}`;
    service = new S3StorageService({
      endpoint,
      bucket: 'orvia-documents',
      accessKey: 'test-access',
      secretKey: 'test-secret-key',
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('saves, stats, streams with range requests, checks existence, and deletes via SigV4', async () => {
    const key = 'spaces/s1/docs/d1/v1.pdf';
    await service.save(key, Buffer.from('0123456789ABCDEF'));

    expect(authHeaders.some((h) => h.startsWith('AWS4-HMAC-SHA256 Credential=test-access/'))).toBe(
      true,
    );
    expect(await service.exists(key)).toBe(true);

    const meta = await service.getMetadata(key);
    expect(meta.size).toBe(16);
    expect(meta.contentType).toBe('application/pdf');

    const stream = await service.read(key, { start: 2, end: 5 });
    const received: Buffer[] = [];
    for await (const chunk of stream) {
      received.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    expect(Buffer.concat(received).toString('utf8')).toBe('2345');

    await service.save('spaces/s1/docs/d1/v2.txt', Readable.from(['stream-ok']));
    expect(await service.exists('spaces/s1/docs/d1/v2.txt')).toBe(true);

    await service.delete(key);
    expect(await service.exists(key)).toBe(false);
    await expect(service.getMetadata(key)).rejects.toThrow(NotFoundException);
    await expect(service.read(key)).rejects.toThrow(NotFoundException);
  });

  it('rejects path traversal keys cleanly', async () => {
    await expect(service.save('../escape.pdf', Buffer.from('x'))).rejects.toThrow();
  });
});
