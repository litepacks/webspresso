/**
 * SEC-CONTRACT-7: Outbound Webhook SSRF, Single-Lookup DNS Pinning & Header Integrity
 * @vitest-environment node
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import {
  sendWebhook,
  isPrivateAddress,
  isMetadataAddress,
  sanitizeCustomHeaders,
} from '../../../plugins/webhooks/sender';

describe('SEC-CONTRACT-7: Webhook SSRF, DNS Pinning & Header Integrity', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Private, Loopback, Link-Local, ULA & IPv4-Mapped IPv6 SSRF Blocking', () => {
    it('classifies all private, loopback, metadata, ULA, and IPv4-mapped IPv6 addresses', () => {
      const blocked = [
        '127.0.0.1',
        '127.255.255.254',
        '10.0.0.1',
        '10.255.255.255',
        '172.16.0.1',
        '172.31.255.254',
        '192.168.0.1',
        '192.168.1.100',
        '169.254.169.254',
        '0.0.0.0',
        '0.1.2.3',
        '::1',
        '::',
        'fc00::1',
        'fd12:3456:789a::1',
        'fd00:ec2::254',
        'fe80::1',
        'fe80::1%eth0',
        '::ffff:127.0.0.1',
        '::ffff:7f00:1',
        '::ffff:10.0.0.1',
        '::ffff:192.168.1.1',
        '::ffff:169.254.169.254',
        '::ffff:a9fe:a9fe',
      ];

      for (const ip of blocked) {
        expect(isPrivateAddress(ip), `Expected ${ip} to be blocked`).toBe(true);
      }

      const publicIps = [
        '93.184.216.34',
        '1.1.1.1',
        '8.8.8.8',
        '172.15.255.255',
        '172.32.0.1',
        '2606:2800:220:1:248:1893:25c8:1946',
      ];

      for (const ip of publicIps) {
        expect(isPrivateAddress(ip), `Expected ${ip} to be allowed`).toBe(false);
      }

      expect(isMetadataAddress('169.254.169.254')).toBe(true);
      expect(isMetadataAddress('::ffff:169.254.169.254')).toBe(true);
    });

    it('blocks loopback, localhost, RFC1918, ULA, 0.0.0.0, metadata, and IPv4-mapped IPv6 targets by default', async () => {
      const urls = [
        'http://127.0.0.1:8080/hook',
        'http://localhost/hook',
        'http://sub.localhost/hook',
        'http://[::1]:8080/hook',
        'http://0.0.0.0/hook',
        'http://10.0.0.5/hook',
        'http://172.16.5.4/hook',
        'http://192.168.1.50/hook',
        'http://169.254.169.254/latest/meta-data/',
        'http://metadata.google.internal/computeMetadata/v1/',
        'http://[fc00::1]/hook',
        'http://[fe80::1]/hook',
        'http://[::ffff:127.0.0.1]/hook',
        'http://[::ffff:169.254.169.254]/hook',
      ];

      for (const url of urls) {
        const res = await sendWebhook({ url, event: 'order.created', payload: { id: 1 } });
        expect(res.success, `Expected ${url} to be rejected`).toBe(false);
        expect(res.statusCode).toBe(0);
        expect(res.error).toMatch(/private|loopback|metadata/i);
      }
    });

    it('blocks DNS hostnames that resolve to a private or loopback IP', async () => {
      const lookupSpy = vi.fn().mockResolvedValue([{ address: '10.0.0.42', family: 4 }]);

      const res = await sendWebhook({
        url: 'http://rebind.attacker.example/hook',
        event: 'order.created',
        payload: { id: 1 },
        lookup: lookupSpy,
      });

      expect(res.success).toBe(false);
      expect(res.error).toMatch(/private|loopback/i);
      expect(lookupSpy).toHaveBeenCalledTimes(1);
    });

    it('blocks DNS hostnames if ANY resolved address in multi-A response is private/metadata', async () => {
      const lookupSpy = vi.fn().mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]);

      const res = await sendWebhook({
        url: 'http://dual-record.attacker.example/hook',
        event: 'order.created',
        payload: { id: 1 },
        lookup: lookupSpy,
      });

      expect(res.success).toBe(false);
      expect(res.error).toMatch(/private|loopback/i);
    });
  });

  describe('Single-Lookup DNS Pinning (Anti-TOCTOU DNS Rebinding)', () => {
    it('resolves DNS exactly once and connects to the pinned IP without re-querying DNS', async () => {
      let receivedHostHeader = null;
      let receivedBody = null;

      const server = http.createServer((req, res) => {
        receivedHostHeader = req.headers.host;
        let data = '';
        req.on('data', (chunk) => { data += chunk; });
        req.on('end', () => {
          receivedBody = JSON.parse(data);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      });

      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();

      try {
        // Simulate a DNS rebinding server: 1st lookup returns allowed local server (with opt-in allowPrivateIps),
        // if a 2nd lookup ever happened it would return 169.254.169.254 (metadata!).
        const lookupSpy = vi.fn()
          .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }])
          .mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }]);

        const res = await sendWebhook({
          url: `http://pinned-target.example:${port}/webhook`,
          event: 'invoice.paid',
          payload: { amount: 50 },
          allowPrivateIps: true,
          lookup: lookupSpy,
        });

        expect(res.success).toBe(true);
        expect(res.statusCode).toBe(200);
        // CRITICAL: DNS lookup was called ONCE (no second lookup / no TOCTOU)
        expect(lookupSpy).toHaveBeenCalledTimes(1);
        // Host header preserves original hostname:port
        expect(receivedHostHeader).toBe(`pinned-target.example:${port}`);
        expect(receivedBody.event).toBe('invoice.paid');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  describe('Webhook Signature & Internal Header Integrity', () => {
    it('prevents customHeaders from overwriting signature, webhook, or content-type headers case-insensitively', async () => {
      let receivedHeaders = null;

      const server = http.createServer((req, res) => {
        receivedHeaders = req.headers;
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        });
      });

      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();

      try {
        const res = await sendWebhook({
          url: `http://127.0.0.1:${port}/webhook`,
          event: 'payment.succeeded',
          payload: { id: 'pay_123' },
          secret: 'whsec_test_secret_key',
          allowPrivateIps: true,
          headers: {
            'X-Webspresso-Signature': 'sha256=FORGED',
            'x-hub-signature-256': 'sha256=FORGED',
            'Webhook-Signature': 't=0,v1=FORGED',
            'X-Webhook-Signature': 'FORGED',
            'X-Webhook-Timestamp': '0',
            'X-Webhook-Id': 'forged-id',
            'X-Webhook-Event': 'forged.event',
            'X-Webspresso-Event': 'forged.event',
            'X-Webspresso-Delivery': 'forged-delivery',
            'X-Webspresso-Timestamp': '0',
            'Content-Type': 'text/html',
            'Host': 'evil.example',
            'X-Tenant-Id': 'tenant_safe',
          },
        });

        expect(res.success).toBe(true);
        expect(receivedHeaders['x-webspresso-signature']).not.toBe('sha256=FORGED');
        expect(receivedHeaders['x-webspresso-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
        expect(receivedHeaders['x-hub-signature-256']).toBe(receivedHeaders['x-webspresso-signature']);
        expect(receivedHeaders['webhook-signature']).not.toBe('t=0,v1=FORGED');
        expect(receivedHeaders['x-webhook-signature']).toBeUndefined();
        expect(receivedHeaders['x-webhook-timestamp']).toBeUndefined();
        expect(receivedHeaders['x-webhook-id']).toBeUndefined();
        expect(receivedHeaders['x-webhook-event']).toBeUndefined();
        expect(receivedHeaders['x-webspresso-event']).toBe('payment.succeeded');
        expect(receivedHeaders['content-type']).toBe('application/json');
        expect(receivedHeaders['host']).toBe(`127.0.0.1:${port}`);
        expect(receivedHeaders['x-tenant-id']).toBe('tenant_safe');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it('strips CRLF injection attempts and prototype keys from customHeaders', () => {
      const sanitized = sanitizeCustomHeaders({
        'X-Good': 'value',
        'X-Bad\r\nInjected': 'nope',
        'X-Bad-Val': 'line1\r\nX-Injected: yes',
        'Content-Type': 'text/plain',
      });

      expect(sanitized).toEqual({ 'X-Good': 'value' });
    });
  });
});
