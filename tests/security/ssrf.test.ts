import { describe, it, expect, vi, afterEach } from 'vitest';
import dns from 'node:dns/promises';
import { validateUpstreamUrl } from '../../apps/gateway/src/security/ssrfGuard.js';

describe('Anti-SSRF Gateway Protection Suite', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should reject loopback URLs', async () => {
    await expect(validateUpstreamUrl('http://127.0.0.1/admin')).rejects.toThrow();
    await expect(validateUpstreamUrl('http://localhost:3000/api')).rejects.toThrow();
  });

  it('should reject private IP destinations', async () => {
    await expect(validateUpstreamUrl('http://192.168.1.100/data')).rejects.toThrow();
    await expect(validateUpstreamUrl('http://10.0.0.5/internal')).rejects.toThrow();
    await expect(validateUpstreamUrl('http://172.16.1.10/secrets')).rejects.toThrow();
  });

  it('should reject AWS / Cloud Metadata Service (169.254.169.254)', async () => {
    await expect(validateUpstreamUrl('http://169.254.169.254/latest/meta-data/')).rejects.toThrow();
  });

  it('should reject non-HTTP protocols', async () => {
    await expect(validateUpstreamUrl('ftp://example.com/file')).rejects.toThrow();
    await expect(validateUpstreamUrl('file:///etc/passwd')).rejects.toThrow();
    await expect(validateUpstreamUrl('gopher://example.com')).rejects.toThrow();
  });

  it('should reject hostnames that resolve to private IPs (DNS rebinding)', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as any);
    await expect(validateUpstreamUrl('https://rebind.example.com/internal')).rejects.toThrow();
  });

  it('should accept valid public HTTPS destinations', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '34.230.1.1', family: 4 }] as any);
    await expect(validateUpstreamUrl('https://httpbin.org/get')).resolves.not.toThrow();
  });
});
