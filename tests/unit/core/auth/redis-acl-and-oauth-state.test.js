/**
 * Wave 1 Track A Security & Reliability Regression Tests
 * - WI-CORE-2: MiniRedisClient connect() promise return, socket guards, Redis 6+ ACL AUTH
 * - WI-CORE-3: OAuth verifySignedState() non-empty string secret enforcement
 * @vitest-environment node
 */

import { describe, it, expect, afterEach } from 'vitest';
import net from 'node:net';
import crypto from 'node:crypto';
import { MiniRedisClient } from '../../../../core/auth/redis-session';
import {
  OAuthError,
  createSignedState,
  verifySignedState,
} from '../../../../core/auth/oauth';

/**
 * Parse a single RESP array command from a buffer.
 * Returns { args, bytesRead } or null if incomplete.
 */
function parseRespCommand(buf) {
  if (buf.length === 0 || buf[0] !== 42 /* '*' */) return null;
  let crlf = buf.indexOf('\r\n');
  if (crlf === -1) return null;
  const count = parseInt(buf.subarray(1, crlf).toString('ascii'), 10);
  let offset = crlf + 2;
  const args = [];
  for (let i = 0; i < count; i++) {
    if (offset >= buf.length || buf[offset] !== 36 /* '$' */) return null;
    const lenEnd = buf.indexOf('\r\n', offset);
    if (lenEnd === -1) return null;
    const len = parseInt(buf.subarray(offset + 1, lenEnd).toString('ascii'), 10);
    const dataStart = lenEnd + 2;
    const dataEnd = dataStart + len;
    if (buf.length < dataEnd + 2) return null;
    args.push(buf.subarray(dataStart, dataEnd).toString('utf8'));
    offset = dataEnd + 2;
  }
  return { args, bytesRead: offset };
}

/**
 * Start a minimal loopback TCP mock Redis server.
 */
function startMockRedisServer(onCommand, onConnection) {
  return new Promise((resolve) => {
    const receivedCommands = [];
    const server = net.createServer((socket) => {
      if (onConnection) {
        onConnection(socket);
      }
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length > 0) {
          const parsed = parseRespCommand(buf);
          if (!parsed) break;
          buf = buf.subarray(parsed.bytesRead);
          receivedCommands.push(parsed.args);
          if (onCommand) {
            onCommand(parsed.args, socket);
          } else if (!socket.writableEnded && !socket.destroyed) {
            socket.write('+OK\r\n');
          }
        }
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        port,
        receivedCommands,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

describe('WI-CORE-2: MiniRedisClient connect(), socket guards, and Redis 6+ ACL AUTH', () => {
  const cleanups = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      await fn();
    }
  });

  it('returns _connectPromise, deduplicates concurrent connect() calls, and completes AUTH + SELECT before commands', async () => {
    let authed = false;
    let selectedDb = 0;

    const mock = await startMockRedisServer((args, socket) => {
      const cmd = args[0].toUpperCase();
      if (cmd === 'AUTH') {
        // Simulate slight async delay to surface any connect() race
        setTimeout(() => {
          authed = true;
          socket.write('+OK\r\n');
        }, 25);
        return;
      }
      if (cmd === 'SELECT') {
        if (!authed) {
          socket.write('-NOAUTH Authentication required.\r\n');
          return;
        }
        setTimeout(() => {
          selectedDb = Number(args[1]);
          socket.write('+OK\r\n');
        }, 25);
        return;
      }
      if (cmd === 'GET') {
        if (!authed) {
          socket.write('-NOAUTH Authentication required.\r\n');
          return;
        }
        const val = `db${selectedDb}:${args[1]}`;
        socket.write(`$${Buffer.byteLength(val)}\r\n${val}\r\n`);
        return;
      }
      socket.write('+OK\r\n');
    });
    cleanups.push(() => mock.close());

    const client = new MiniRedisClient(`redis://:topsecret@127.0.0.1:${mock.port}/3`);
    cleanups.push(async () => client.destroy());

    // Concurrent connect() calls must return the exact same promise
    const p1 = client.connect();
    const p2 = client.connect();
    expect(p1).toBe(p2);

    // Concurrent command issued while connect() is in flight must wait for AUTH + SELECT
    const [r1, r2, val] = await Promise.all([p1, p2, client.get('session:1')]);
    expect(r1).toBeUndefined();
    expect(r2).toBeUndefined();
    expect(val).toBe('db3:session:1');

    // Exact wire order: AUTH -> SELECT -> GET
    expect(mock.receivedCommands).toEqual([
      ['AUTH', 'topsecret'],
      ['SELECT', '3'],
      ['GET', 'session:1'],
    ]);
  });

  it('supports Redis 6+ ACL AUTH with username and password from URL (including URL-encoded chars)', async () => {
    const mock = await startMockRedisServer((args, socket) => {
      socket.write('+OK\r\n');
    });
    cleanups.push(() => mock.close());

    const client = new MiniRedisClient(`redis://app%40svc:p%40ss%3A123@127.0.0.1:${mock.port}/1`);
    cleanups.push(async () => client.destroy());

    await client.connect();

    expect(mock.receivedCommands).toEqual([
      ['AUTH', 'app@svc', 'p@ss:123'],
      ['SELECT', '1'],
    ]);
  });

  it('supports legacy 2-arg AUTH when URL has password without username, and ACL AUTH via options object', async () => {
    const mock = await startMockRedisServer((args, socket) => {
      socket.write('+OK\r\n');
    });
    cleanups.push(() => mock.close());

    const legacyClient = new MiniRedisClient({
      host: '127.0.0.1',
      port: mock.port,
      password: 'only-password',
    });
    cleanups.push(async () => legacyClient.destroy());
    await legacyClient.connect();

    const aclClient = new MiniRedisClient({
      host: '127.0.0.1',
      port: mock.port,
      username: 'acl-user',
      password: 'acl-password',
    });
    cleanups.push(async () => aclClient.destroy());
    await aclClient.connect();

    expect(mock.receivedCommands).toEqual([
      ['AUTH', 'only-password'],
      ['AUTH', 'acl-user', 'acl-password'],
    ]);
  });

  it('propagates AUTH failure cleanly without unhandled rejection and resets client state', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(async () => {
      process.off('unhandledRejection', onUnhandled);
    });

    const mock = await startMockRedisServer((args, socket) => {
      if (args[0].toUpperCase() === 'AUTH') {
        socket.write('-WRONGPASS invalid username-password pair\r\n');
        return;
      }
      socket.write('+OK\r\n');
    });
    cleanups.push(() => mock.close());

    const client = new MiniRedisClient(`redis://bob:badpass@127.0.0.1:${mock.port}`);
    cleanups.push(async () => client.destroy());

    await expect(client.connect()).rejects.toThrow(/WRONGPASS/);
    expect(client.connected).toBe(false);
    expect(client.connecting).toBe(false);
    expect(client._connectPromise).toBeNull();
    expect(client.socket).toBeNull();

    // Allow microtasks to flush to confirm no unhandled rejections leaked
    await new Promise((r) => setTimeout(r, 20));
    expect(unhandled).toEqual([]);
  });

  it('rejects connect() cleanly if server closes socket immediately during handshake', async () => {
    const mock = await startMockRedisServer(null, (socket) => {
      socket.end();
    });
    cleanups.push(() => mock.close());

    const client = new MiniRedisClient(`redis://:pw@127.0.0.1:${mock.port}`);
    cleanups.push(async () => client.destroy());

    await expect(client.connect()).rejects.toThrow(/closed|destroyed|ECONNRESET/i);
    expect(client.connected).toBe(false);
    expect(client._connectPromise).toBeNull();
  });

  it('guards socket access safely when socket is null or destroyed during sendCommand, quit, and destroy', async () => {
    const client = new MiniRedisClient({ host: '127.0.0.1', port: 6379 });

    // Null socket with bypassConnect must reject with a clear error, not TypeError
    await expect(client.sendCommand(['PING'], { bypassConnect: true })).rejects.toThrow(
      /Redis socket is not connected/
    );

    // Destroyed socket must also be rejected safely
    client.socket = { destroyed: true, writable: false, write: () => {}, destroy: () => {} };
    await expect(client.sendCommand(['PING'], { bypassConnect: true })).rejects.toThrow(
      /Redis socket is not connected/
    );

    // quit() and destroy() are idempotent and safe when socket is null or destroyed
    await expect(client.quit()).resolves.toBe('OK');
    expect(() => client.destroy()).not.toThrow();
    expect(client.socket).toBeNull();
  });
});

describe('WI-CORE-3: OAuth verifySignedState() secret validation', () => {
  const validSecret = 'strong-oauth-state-signing-secret-32chars';

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty string', ''],
    ['number', 12345],
    ['boolean', true],
    ['object', {}],
    ['array', ['secret']],
  ])('throws OAuthError with code MISSING_SECRET when secret is %s', (_label, badSecret) => {
    const validState = createSignedState({ provider: 'google', returnTo: '/app' }, validSecret);

    let thrown = null;
    try {
      verifySignedState(validState, badSecret);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(OAuthError);
    expect(thrown.code).toBe('MISSING_SECRET');
  });

  it('prevents forging v1 encrypted state with literal "undefined" key when secret is omitted', () => {
    const forgedState = createSignedState({ provider: 'google', admin: true }, 'undefined');

    let thrown = null;
    try {
      verifySignedState(forgedState, undefined);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(OAuthError);
    expect(thrown.code).toBe('MISSING_SECRET');
  });

  it('continues to verify valid v1 encrypted state with a valid non-empty string secret', () => {
    const state = createSignedState({ provider: 'github', data: { returnTo: '/settings' } }, validSecret);
    const decoded = verifySignedState(state, validSecret);

    expect(decoded.provider).toBe('github');
    expect(decoded.data.returnTo).toBe('/settings');
    expect(typeof decoded.timestamp).toBe('number');
    expect(typeof decoded.nonce).toBe('string');
  });

  it('continues to verify valid legacy 2-part HMAC state with a valid non-empty string secret', () => {
    const payload = { provider: 'google', timestamp: Date.now() };
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', validSecret).update(body).digest('base64url');

    const decoded = verifySignedState(`${body}.${sig}`, validSecret);
    expect(decoded.provider).toBe('google');
  });
});
