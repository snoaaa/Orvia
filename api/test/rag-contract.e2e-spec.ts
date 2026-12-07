import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ragConfig } from '../src/config/rag.config.js';
import {
  HttpRagClient,
  RAG_SERVICE,
  RagClientModule,
  SUPPORTED_CONTRACT_VERSION,
  type RagService,
} from '../src/rag-client/index.js';
import {
  getContractSchemaValidators,
  makeValidQueryRequest,
  registerRagServiceContractTests,
  startSchemaValidatedRagHttpStub,
} from '../src/rag-client/rag-contract.shared-suite.js';

const RAG_DIR = fileURLToPath(new URL('../../rag', import.meta.url));
const WINDOWS_PY = resolve(RAG_DIR, '.venv', 'Scripts', 'python.exe');
const POSIX_PY = resolve(RAG_DIR, '.venv', 'bin', 'python');

function findPythonBin(): string | null {
  if (existsSync(WINDOWS_PY)) return WINDOWS_PY;
  if (existsSync(POSIX_PY)) return POSIX_PY;
  return null;
}

async function allocateEphemeralPort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to allocate TCP port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePort(port));
    });
  });
}

function killProcessTree(proc: ChildProcess | null): void {
  if (!proc || proc.pid === undefined || proc.killed) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  proc.kill('SIGTERM');
}

describe('RAG Boundary Contract Tests (e2e) (#218)', () => {
  const envBackup = {
    RAG_PROVIDER: process.env.RAG_PROVIDER,
    RAG_URL: process.env.RAG_URL,
    RAG_SERVICE_TOKEN: process.env.RAG_SERVICE_TOKEN,
    RAG_CIRCUIT_BREAKER_ENABLED: process.env.RAG_CIRCUIT_BREAKER_ENABLED,
  };

  let mockModuleService: RagService | null = null;
  let mockInstance: RagService | null = null;
  let stubHandle: Awaited<ReturnType<typeof startSchemaValidatedRagHttpStub>> | null = null;
  let realClientService: RagService | null = null;

  beforeAll(async () => {
    process.env.RAG_PROVIDER = 'mock';
    delete process.env.RAG_URL;
    delete process.env.RAG_SERVICE_TOKEN;
    const mockMod = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, load: [ragConfig] }), RagClientModule],
    }).compile();
    mockModuleService = mockMod.get<RagService>(RAG_SERVICE);
    mockInstance = mockModuleService;

    stubHandle = await startSchemaValidatedRagHttpStub('e2e-contract-token-218');
    process.env.RAG_PROVIDER = 'real';
    process.env.RAG_URL = stubHandle.baseUrl;
    process.env.RAG_SERVICE_TOKEN = 'e2e-contract-token-218';
    process.env.RAG_CIRCUIT_BREAKER_ENABLED = 'false';

    const realMod = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, load: [ragConfig] }), RagClientModule],
    }).compile();
    realClientService = realMod.get<RagService>(RAG_SERVICE);
  });

  afterAll(async () => {
    await stubHandle?.close();
    process.env.RAG_PROVIDER = envBackup.RAG_PROVIDER;
    process.env.RAG_URL = envBackup.RAG_URL;
    process.env.RAG_SERVICE_TOKEN = envBackup.RAG_SERVICE_TOKEN;
    process.env.RAG_CIRCUIT_BREAKER_ENABLED = envBackup.RAG_CIRCUIT_BREAKER_ENABLED;
  });

  registerRagServiceContractTests('NestJS DI MockRagService (e2e)', () => ({
    getService: () => mockModuleService!,
    simulateNextProviderError: (fault) => {
      (mockInstance as { setNextFault?: (f: unknown) => void })?.setNextFault?.(fault);
    },
    reset: () => {
      (mockInstance as { setNextFault?: (f: unknown) => void })?.setNextFault?.(null);
    },
  }));

  registerRagServiceContractTests('NestJS DI HttpRagClient (e2e)', () => ({
    getService: () => realClientService!,
    simulateNextProviderError: (fault) => {
      stubHandle?.armNextFault(fault);
    },
  }));

  describe('Live Python orvia_rag FastAPI contract parity (when available)', () => {
    const externalUrl = process.env.RAG_REAL_E2E_URL?.trim() || null;
    const externalToken = process.env.RAG_REAL_E2E_TOKEN?.trim() || 'dev-rag-service-token';
    const pythonBin = externalUrl ? null : findPythonBin();

    let spawnedPython: ChildProcess | null = null;
    let targetBaseUrl: string | null = externalUrl;
    const activeToken = externalUrl ? externalToken : 'live-py-contract-token-218';

    beforeAll(async () => {
      if (externalUrl || !pythonBin) return;
      const port = await allocateEphemeralPort();
      targetBaseUrl = `http://127.0.0.1:${port}`;
      spawnedPython = spawn(
        pythonBin,
        ['-m', 'uvicorn', 'orvia_rag.main:app', '--host', '127.0.0.1', '--port', String(port), '--log-level', 'error'],
        {
          cwd: RAG_DIR,
          env: {
            ...process.env,
            PYTHONPATH: resolve(RAG_DIR, 'src'),
            RAG_APP_ENV: 'test',
            RAG_HOST: '127.0.0.1',
            RAG_PORT: String(port),
            RAG_SERVICE_TOKEN: activeToken,
            RAG_RELATIONAL_STORE_URL: '',
          },
          stdio: 'ignore',
        },
      );

      for (let i = 0; i < 40; i += 1) {
        try {
          const res = await fetch(`${targetBaseUrl}/internal/v1/health`, {
            headers: { Authorization: `Bearer ${activeToken}` },
          });
          if (res.status === 200) return;
        } catch {
          // Wait for FastAPI startup.
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error(`Python orvia_rag server did not start on ${targetBaseUrl}`);
    });

    afterAll(() => {
      killProcessTree(spawnedPython);
    });

    it('matches Python FastAPI /internal/v1 health, schema, auth, and validation errors 1:1 with HttpRagClient', async () => {
      if (!targetBaseUrl) {
        // Neither RAG_REAL_E2E_URL nor local ../rag/.venv available in this runner.
        return;
      }

      const client = new HttpRagClient({
        get: (key: string) =>
          key === 'rag'
            ? {
                url: targetBaseUrl,
                serviceToken: activeToken,
                contractVersion: SUPPORTED_CONTRACT_VERSION,
                provider: 'real',
                client: {
                  provider: 'real',
                  timeouts: { queryMs: 3000, ingestMs: 3000, healthMs: 2000, metricsMs: 2000 },
                  retries: { maxRetries: 0, baseBackoffMs: 1, maxBackoffMs: 5 },
                  circuitBreaker: { enabled: false, failureThreshold: 5, openDurationMs: 1000, halfOpenMaxProbes: 1 },
                },
              }
            : undefined,
      } as never);

      const health = await client.checkHealth('req-py-health-218');
      expect(health.status).toBe('ok');
      expect(health.contract_version).toBe('1.0');
      expect(health.request_id).toBe('req-py-health-218');

      const metrics = await client.getMetrics('req-py-metrics-218');
      expect(metrics.contract_version).toBe('1.0');
      expect(metrics.request_id).toBe('req-py-metrics-218');

      // Schema endpoint matches committed internal-v1.contract.schema.json defs
      const schemaRes = await fetch(`${targetBaseUrl}/internal/v1/contracts/schema`, {
        headers: {
          Authorization: `Bearer ${activeToken}`,
          'X-Orvia-Contract-Version': '1.0',
        },
      });
      expect(schemaRes.status).toBe(200);
      const liveSchema = (await schemaRes.json()) as { $defs: Record<string, unknown> };
      const localValidators = getContractSchemaValidators();
      expect(Object.keys(liveSchema.$defs).sort()).toEqual(Object.keys(localValidators.bundle.$defs).sort());

      // Wrong token rejected cleanly with 401 RAG_UNAUTHORIZED
      const unauthRes = await fetch(`${targetBaseUrl}/internal/v1/health`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      expect(unauthRes.status).toBe(401);
      expect(((await unauthRes.json()) as { errorCode: string }).errorCode).toBe('RAG_UNAUTHORIZED');

      // Live Python query contract validation matches MockRagService contract rules
      const validQuery = makeValidQueryRequest();
      const valOk = await fetch(`${targetBaseUrl}/internal/v1/contracts/validate/query`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${activeToken}`,
          'X-Orvia-Contract-Version': '1.0',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(validQuery),
      });
      expect(valOk.status).toBe(200);

      const omittedAclPayload = { ...validQuery } as unknown as Record<string, unknown>;
      delete omittedAclPayload.accessFilter;
      const valNoAcl = await fetch(`${targetBaseUrl}/internal/v1/contracts/validate/query`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${activeToken}`,
          'X-Orvia-Contract-Version': '1.0',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(omittedAclPayload),
      });
      expect(valNoAcl.status).toBe(400);
      expect(((await valNoAcl.json()) as { errorCode: string }).errorCode).toBe('RAG_ACCESS_FILTER_REQUIRED');

      const badVerRes = await fetch(`${targetBaseUrl}/internal/v1/contracts/validate/query`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${activeToken}`,
          'X-Orvia-Contract-Version': '2.0',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(validQuery),
      });
      expect(badVerRes.status).toBe(400);
      expect(((await badVerRes.json()) as { errorCode: string }).errorCode).toBe('CONTRACT_UNSUPPORTED_VERSION');

      const dupUuid = randomUUID();
      const badSpaceRes = await fetch(`${targetBaseUrl}/internal/v1/contracts/validate/query`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${activeToken}`,
          'X-Orvia-Contract-Version': '1.0',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ...validQuery, spaceIds: [dupUuid, dupUuid] }),
      });
      expect(badSpaceRes.status).toBe(400);
      expect(((await badSpaceRes.json()) as { errorCode: string }).errorCode).toBe('CONTRACT_VALIDATION_ERROR');
    });
  });
});
