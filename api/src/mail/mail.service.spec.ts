import type { ConfigService } from '@nestjs/config';
import type { MailConfig } from '../config/mail.config.js';
import { MailService } from './mail.service.js';

const baseConfig: MailConfig = {
  resendApiKey: 're_test_key',
  from: 'Orvia <no-reply@orvia.test>',
  replyTo: null,
  webAppUrl: 'https://orvia.test',
  resendBaseUrl: 'https://api.resend.com',
};

function makeService(overrides: Partial<MailConfig> = {}): { service: MailService; get: ReturnType<typeof vi.fn> } {
  const cfg: MailConfig = { ...baseConfig, ...overrides };
  const get = vi.fn().mockReturnValue(cfg);
  const service = new MailService({ get } as unknown as ConfigService);
  return { service, get };
}

function okResponse(): Response {
  return { ok: true, status: 200, text: async () => '' } as unknown as Response;
}

function errorResponse(status = 422, body = '{"message":"invalid"}'): Response {
  return { ok: false, status, text: async () => body } as unknown as Response;
}

describe('MailService', () => {
  const originalFetch = globalThis.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    globalThis.fetch = originalFetch;
  });

  it('reports not_configured and skips HTTP when the API key or sender is missing', async () => {
    const { service } = makeService({ resendApiKey: '' });
    expect(service.isConfigured()).toBe(false);

    const result = await service.sendAdminInvitation({
      to: 'jude@gmail.com',
      fullName: 'Jude',
      roleName: 'SCHOOL_ADMIN',
      schoolName: 'Orvia Academy',
      setupToken: 'abc123',
      expiresAt: new Date('2026-12-31T14:57:28.000Z'),
    });

    expect(result).toEqual({ sent: false, reason: 'not_configured' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats a missing sender address as not configured', () => {
    const { service } = makeService({ from: '' });
    expect(service.isConfigured()).toBe(false);
  });

  it('builds the public setup link from WEB_APP_URL (no trailing slash) with an encoded token', () => {
    const { service } = makeService({ webAppUrl: 'https://orvia.test///' });
    expect(service.buildSetupLink('abc123')).toBe('https://orvia.test/admin/set-first-password/abc123');
    expect(service.buildSetupLink('a/b')).toBe('https://orvia.test/admin/set-first-password/a%2Fb');
  });

  it('sends the administrator invitation through the Resend API with the setup link', async () => {
    const { service } = makeService({ replyTo: 'support@orvia.test' });
    const expiresAt = new Date('2026-12-31T14:57:28.000Z');

    const result = await service.sendAdminInvitation({
      to: 'jude@gmail.com',
      fullName: 'Jude Doe',
      roleName: 'SCHOOL_ADMIN',
      schoolName: 'Orvia Academy',
      setupToken: 'tok_123',
      expiresAt,
    });

    expect(result).toEqual({ sent: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer re_test_key');
    expect(init.headers['Content-Type']).toBe('application/json');
    const body = JSON.parse(init.body);
    expect(body.from).toBe('Orvia <no-reply@orvia.test>');
    expect(body.to).toEqual(['jude@gmail.com']);
    expect(body.reply_to).toBe('support@orvia.test');
    expect(body.subject).toContain('Orvia');
    const link = 'https://orvia.test/admin/set-first-password/tok_123';
    expect(body.html).toContain(link);
    expect(body.html).toContain('Jude Doe');
    expect(body.html).toContain('SCHOOL_ADMIN');
    expect(body.html).toContain('Orvia Academy');
    expect(body.html).toContain('2026-12-31 14:57 UTC');
    expect(body.text).toContain(link);
    expect(body.text).toContain('single-use');
    expect(body.text).toContain('usage unique');
  });

  it('escapes HTML in the invitation details', async () => {
    const { service } = makeService();
    await service.sendAdminInvitation({
      to: 'x@y.test',
      fullName: '<script>alert(1)</script>',
      roleName: 'ADMIN & CO',
      schoolName: '"Orvia"',
      setupToken: 'tok',
      expiresAt: new Date('2026-12-31T00:00:00.000Z'),
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.html).not.toContain('<script>');
    expect(body.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(body.html).toContain('ADMIN &amp; CO');
    expect(body.html).toContain('&quot;Orvia&quot;');
  });

  it('omits reply_to when not configured and honours a custom API base URL', async () => {
    const { service } = makeService({ resendBaseUrl: 'https://mail.gateway.test///' });
    await service.sendAdminInvitation({
      to: 'x@y.test',
      fullName: 'X',
      setupToken: 'tok',
      expiresAt: new Date('2026-12-31T00:00:00.000Z'),
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://mail.gateway.test/emails');
    expect(JSON.parse(init.body).reply_to).toBeUndefined();
  });

  it('returns provider_error when Resend rejects the message', async () => {
    fetchMock.mockResolvedValueOnce(errorResponse(422, '{"message":"domain not verified"}'));
    const { service } = makeService();
    const result = await service.sendAdminInvitation({
      to: 'x@y.test',
      fullName: 'X',
      setupToken: 'tok',
      expiresAt: new Date('2026-12-31T00:00:00.000Z'),
    });
    expect(result).toEqual({ sent: false, reason: 'provider_error' });
  });

  it('returns provider_error when the network fails', async () => {
    fetchMock.mockRejectedValueOnce(new Error('connection refused'));
    const { service } = makeService();
    const result = await service.sendGoogleInvitation({
      to: 'student@orvia.test',
      fullName: 'Student',
      roleName: 'STUDENT',
      schoolName: 'Orvia Academy',
    });
    expect(result).toEqual({ sent: false, reason: 'provider_error' });
  });

  it('sends the Google invitation info email without a setup link', async () => {
    const { service } = makeService();
    const result = await service.sendGoogleInvitation({
      to: 'student@orvia.test',
      fullName: 'Student One',
      roleName: 'STUDENT',
      schoolName: 'Orvia Academy',
    });

    expect(result).toEqual({ sent: true });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.to).toEqual(['student@orvia.test']);
    expect(body.subject).toContain('invited');
    expect(body.html).toContain('Sign in with Google');
    expect(body.html).toContain('student@orvia.test');
    expect(body.html).not.toContain('set-first-password');
    expect(body.text).toContain('No password is needed');
    expect(body.text).toContain('Aucun mot de passe');
  });
});
