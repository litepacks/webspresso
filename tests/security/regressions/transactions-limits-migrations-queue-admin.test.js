'use strict';

import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const { runTransaction, onTransactionCommit } = require('../../../core/orm/transaction');
const { createServiceRegistry, defineService } = require('../../../core/services');
const { setupLimitsMiddleware } = require('../../../core/limits/middleware');
const { scaffoldAlterMigration, generateColumnLine } = require('../../../core/orm/migrations/scaffold');
const { diffSchema } = require('../../../core/orm/migrations/diff');
const { createSeeder } = require('../../../core/orm/seeder');
const { defineModel, zdb } = require('../../../core/orm');
const { DatabaseQueueAdapter } = require('../../../core/queue/adapters/database');
const { SqsQueueAdapter } = require('../../../core/queue/adapters/sqs');
const { PubSubQueueAdapter } = require('../../../core/queue/adapters/pubsub');
const { QueueManager } = require('../../../core/queue/manager');
const { setupAdmin } = require('../../../plugins/admin-panel/auth');
const { createAdminUsersApiHandlers } = require('../../../plugins/admin-panel/modules/admin-users');
const { auditSecurityPosture } = require('../../../plugins/security/audit');
const { createClientStorage } = require('../../../core/client/storage');
const { createClientServiceRegistry } = require('../../../core/client/services');
const { createApiClient } = require('../../../core/client/api');
const { PluginManager } = require('../../../core/plugins/plugin-manager');

describe('Wave-6 Deep Audit Regression Suite', () => {
  describe('1. ORM & Service Transactions', () => {
    it('does not leak onTransactionCommit callbacks from rolled-back nested savepoints', async () => {
      const fired = [];
      const makeMockKnex = () => ({
        async transaction(cb) {
          const trx = {
            isCompleted: () => false,
            async transaction(nestedCb) {
              const nestedTrx = { isCompleted: () => false };
              return await nestedCb(nestedTrx);
            },
          };
          return await cb(trx);
        },
      });

      const mockKnex = makeMockKnex();
      await runTransaction(mockKnex, async (ctx) => {
        onTransactionCommit(() => fired.push('outer'));

        await expect(
          ctx.transaction(async () => {
            onTransactionCommit(() => fired.push('rolled-back-savepoint'));
            throw new Error('savepoint failed');
          })
        ).rejects.toThrow('savepoint failed');

        await ctx.transaction(async () => {
          onTransactionCommit(() => fired.push('committed-savepoint'));
        });
      });

      expect(fired).toEqual(['outer', 'committed-savepoint']);
    });

    it('drains onTransactionCommit callbacks after service transaction commits', async () => {
      const events = [];
      const mockDb = {
        knex: {
          async transaction(cb) {
            const trx = { isCompleted: () => false };
            const res = await cb(trx);
            events.push('db-committed');
            return res;
          },
        },
      };

      const registry = createServiceRegistry();
      registry.register(
        'tx.commitHook',
        defineService({
          transaction: true,
          handler: async () => {
            onTransactionCommit(() => events.push('after-commit'));
            events.push('handler-done');
            return { ok: true };
          },
        })
      );

      const res = await registry.call('tx.commitHook', {}, { db: mockDb });
      expect(res).toEqual({ ok: true });
      expect(events).toEqual(['handler-done', 'db-committed', 'after-commit']);
    });
  });

  describe('2. Payload Limits Middleware (Express 5 Wildcard & Route Isolation)', () => {
    it('supports wildcard route patterns without Express 5 path-to-regexp crash and isolates global parsers', async () => {
      const app = express();
      setupLimitsMiddleware(app, {
        json: '100b',
        captureRawBody: true,
        routes: {
          '/api/webhooks/*': { json: '10kb' },
          '/api/no-json/*': { json: false },
        },
      });

      app.post('/api/webhooks/stripe', (req, res) => {
        res.json({ hasRaw: Buffer.isBuffer(req.rawBody), size: JSON.stringify(req.body).length });
      });

      app.post('/api/no-json/stream', (req, res) => {
        res.json({ bodyDefined: req.body !== undefined });
      });

      const bigPayload = { data: 'x'.repeat(500) };
      const webhookRes = await request(app).post('/api/webhooks/stripe').send(bigPayload);
      expect(webhookRes.status).toBe(200);
      expect(webhookRes.body.hasRaw).toBe(true);
      expect(webhookRes.body.size).toBeGreaterThan(500);

      const noJsonRes = await request(app).post('/api/no-json/stream').send({ a: 1 });
      expect(noJsonRes.status).toBe(200);
      expect(noJsonRes.body.bodyDefined).toBe(false);
    });
  });

  describe('3. ORM Migrations Scaffold & Diff + Seeder', () => {
    it('escapes quotes in enum/string defaults and serializes object defaults cleanly', () => {
      const enumCol = generateColumnLine('note', {
        type: 'enum',
        enumValues: ["it's", 'plain'],
        nullable: false,
      });
      expect(enumCol.line).toContain("table.enum('note', ['it\\'s', 'plain'])");

      const strCol = generateColumnLine('label', {
        type: 'string',
        default: "O'Reilly\nLine2",
        nullable: false,
      });
      expect(strCol.line).toContain(".defaultTo('O\\'Reilly\\nLine2')");

      const jsonCol = generateColumnLine('meta', {
        type: 'json',
        default: { a: 1 },
        nullable: false,
      });
      expect(jsonCol.line).toContain('.defaultTo(\'{"a":1}\')');
    });

    it('emits dropColumn statements when includeDrops is true and only columns are removed', async () => {
      const content = scaffoldAlterMigration('users', new Map(), ['legacy_col']);
      expect(content).toContain("table.dropColumn('legacy_col');");

      const model = defineModel({
        name: 'DropTestUser',
        table: 'drop_test_users',
        schema: {
          id: zdb.id(),
          name: zdb.string(),
        },
      });

      const mockKnex = () => ({
        columnInfo: async () => ({ id: {}, name: {}, obsolete_col: {} }),
      });
      mockKnex.schema = {
        hasTable: async () => true,
      };

      const diff = await diffSchema({ knex: mockKnex, models: [model], includeDrops: true });
      expect(diff.hasChanges).toBe(true);
      expect(diff.changes[0].removedColumns).toEqual(['obsolete_col']);
      expect(diff.changes[0].content).toContain("table.dropColumn('obsolete_col');");
    });

    it('serializes JSON/array fields for SQLite and uses returning(pk) on PostgreSQL in seeder', async () => {
      let insertedPayload = null;
      let returningCalled = false;

      const model = defineModel({
        name: 'SeedJsonItem',
        table: 'seed_json_items',
        schema: {
          id: zdb.id(),
          payload: zdb.json(),
        },
      });

      const mockKnex = (table) => ({
        insert(rec) {
          insertedPayload = rec;
          return {
            returning(pk) {
              returningCalled = pk === 'id';
              return Promise.resolve([{ id: 42 }]);
            },
          };
        },
        where(pk, val) {
          return {
            first: async () => ({ id: val, payload: insertedPayload.payload }),
          };
        },
      });
      mockKnex.client = { config: { client: 'postgresql' } };

      const mockFaker = { lorem: { word: () => 'foo', sentence: () => 'bar' } };
      const seeder = createSeeder(mockFaker, mockKnex);
      const created = await seeder.factory(model).override({ payload: { a: 1 } }).create();
      expect(returningCalled).toBe(true);
      expect(typeof insertedPayload.payload).toBe('string');
      expect(created.id).toBe(42);
    });
  });

  describe('4. Queue Adapters & Manager Drain', () => {
    it('guards DatabaseQueueAdapter atomic claim with status=pending check', async () => {
      const whereCalls = [];
      const mockTrx = () => {
        const chain = {
          where(...args) {
            whereCalls.push(args);
            return chain;
          },
          andWhere() { return chain; },
          orderBy() { return chain; },
          limit() { return chain; },
          forUpdate() { return chain; },
          skipLocked() { return chain; },
          then(resolve) {
            resolve([{ id: 7, name: 'send', data: '{}', status: 'pending', attempts: 0 }]);
          },
          update: async () => 0, // Another worker won the race
        };
        return chain;
      };
      const mockKnex = {
        client: { config: { client: 'postgresql' } },
        schema: { hasTable: async () => true },
        transaction: async (cb) => cb(mockTrx),
      };

      const adapter = new DatabaseQueueAdapter({ knex: mockKnex });
      const jobs = await adapter.dequeueMany([], 1);
      expect(jobs).toEqual([]);
      expect(whereCalls.some((c) => c[0] === 'status' && c[1] === 'pending')).toBe(true);
    });

    it('uses ApproximateReceiveCount and extended long-poll timeout in SqsQueueAdapter', async () => {
      let capturedTimeout = null;
      const adapter = new SqsQueueAdapter({
        queueUrl: 'https://sqs.us-east-1.amazonaws.com/123/test',
        waitTimeSeconds: 20,
        httpTransport: async (_url, opts) => {
          capturedTimeout = opts.timeout;
          return {
            statusCode: 200,
            json: {
              Messages: [
                {
                  MessageId: 'm1',
                  ReceiptHandle: 'rh1',
                  Body: JSON.stringify({ id: 'j1', name: 'email', data: {} }),
                  Attributes: { ApproximateReceiveCount: '3' },
                },
              ],
            },
          };
        },
      });

      const job = await adapter.dequeue();
      expect(capturedTimeout).toBe(30000);
      expect(job.attempts).toBe(3);
    });

    it('uses deliveryAttempt in PubSubQueueAdapter', async () => {
      const adapter = new PubSubQueueAdapter({
        projectId: 'proj',
        topic: 'jobs',
        subscription: 'jobs-sub',
        httpTransport: async () => ({
          statusCode: 200,
          json: {
            receivedMessages: [
              {
                ackId: 'ack-1',
                deliveryAttempt: 4,
                message: {
                  messageId: 'pm-1',
                  data: Buffer.from(JSON.stringify({ id: 'pj1', name: 'sync', data: {} })).toString('base64'),
                },
              },
            ],
          },
        }),
      });

      const job = await adapter.dequeue();
      expect(job.attempts).toBe(4);
    });

    it('requeues unstarted dequeued jobs when QueueManager pauses/drains mid-batch', async () => {
      const retried = [];
      const mockAdapter = {
        dequeueMany: async () => [
          { id: 'job-1', name: 'work', data: {} },
          { id: 'job-2', name: 'work', data: {} },
        ],
        retry: async (id, delay) => {
          retried.push({ id, delay });
        },
        complete: async () => {},
        fail: async () => {},
      };

      const manager = new QueueManager({ adapter: mockAdapter, concurrency: 2 });
      manager.register('work', async () => {});
      manager.isRunning = true;

      // Simulate pausing right after dequeueMany resolves (before loop starts)
      const origDequeueMany = mockAdapter.dequeueMany;
      mockAdapter.dequeueMany = async (...args) => {
        const batch = await origDequeueMany(...args);
        manager.isDraining = true;
        return batch;
      };

      await manager._tick();
      expect(retried).toEqual([
        { id: 'job-1', delay: 0 },
        { id: 'job-2', delay: 0 },
      ]);
    });
  });

  describe('5. Admin Panel Auth, RBAC & Security Audit', () => {
    it('serializes concurrent setupAdmin calls so only one admin can be created', async () => {
      const users = [];
      const repo = {
        count: async () => users.length,
        create: async (u) => {
          await new Promise((r) => setTimeout(r, 15));
          const created = { id: users.length + 1, ...u };
          users.push(created);
          return created;
        },
      };
      const hashFn = async (pw) => `hashed:${pw}`;

      const results = await Promise.allSettled([
        setupAdmin(repo, { email: 'a@example.com', password: 'password123', name: 'A' }, hashFn),
        setupAdmin(repo, { email: 'b@example.com', password: 'password123', name: 'B' }, hashFn),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(users).toHaveLength(1);
    });

    it('blocks non-superadmin from assigning superadmin role or modifying/deleting superadmin', async () => {
      const superAdminRecord = { id: 1, email: 'root@example.com', name: 'Root', role: 'superadmin', active: true };
      const repo = {
        findById: async (id) => (String(id) === '1' ? superAdminRecord : null),
        query: () => ({ where: () => ({ first: async () => null }) }),
        create: async (d) => d,
        update: async () => {},
        delete: async () => {},
      };
      const handlers = createAdminUsersApiHandlers({
        db: { getRepository: () => repo },
        AdminUser: { name: 'AdminUser' },
        hashPassword: async (pw) => pw,
      });

      const makeRes = () => {
        const res = { statusCode: 200, body: null };
        res.status = (code) => { res.statusCode = code; return res; };
        res.json = (body) => { res.body = body; return res; };
        return res;
      };

      // Regular admin trying to create a superadmin
      const createRes = makeRes();
      await handlers.createAdmin(
        {
          session: { adminUser: { id: 2, role: 'admin' } },
          body: { email: 'x@example.com', password: 'password123', name: 'X', role: 'superadmin' },
        },
        createRes
      );
      expect(createRes.statusCode).toBe(403);

      // Regular admin trying to create an arbitrary invalid role
      const invalidRoleRes = makeRes();
      await handlers.createAdmin(
        {
          session: { adminUser: { id: 2, role: 'admin' } },
          body: { email: 'y@example.com', password: 'password123', name: 'Y', role: 'godmode' },
        },
        invalidRoleRes
      );
      expect(invalidRoleRes.statusCode).toBe(400);

      // Regular admin trying to update a superadmin
      const updateRes = makeRes();
      await handlers.updateAdmin(
        {
          params: { id: '1' },
          session: { adminUser: { id: 2, role: 'admin' } },
          body: { name: 'Hijacked' },
        },
        updateRes
      );
      expect(updateRes.statusCode).toBe(403);

      // Regular admin trying to delete a superadmin
      const deleteRes = makeRes();
      await handlers.deleteAdmin(
        {
          params: { id: '1' },
          session: { adminUser: { id: 2, role: 'admin' } },
        },
        deleteRes
      );
      expect(deleteRes.statusCode).toBe(403);
    });

    it('marks header checks failed in auditSecurityPosture when headers: false', () => {
      const report = auditSecurityPosture({ options: { headers: false } });
      const headerChecks = report.checks.filter((c) => c.category === 'headers');
      expect(headerChecks.length).toBe(4);
      expect(headerChecks.every((c) => c.passed === false)).toBe(true);
    });
  });

  describe('6. Client Runtime & PluginManager', () => {
    it('isolates MemoryStorage across separate createClientStorage instances', () => {
      const reqA = createClientStorage({ prefix: 'app:' });
      const reqB = createClientStorage({ prefix: 'app:' });
      reqA.memory.set('secret', 'user-A');
      expect(reqB.memory.get('secret')).toBeNull();

      const isoA = createClientStorage({ prefix: 'app:', isolated: true });
      const isoB = createClientStorage({ prefix: 'app:', isolated: true });
      isoA.local.set('token', 'tok-A');
      expect(isoB.local.get('token')).toBeNull();
    });

    it('disposes late-resolved client service instances created while dispose() ran', async () => {
      let resolveFactory;
      const disposedSpy = vi.fn();
      const reg = createClientServiceRegistry();
      reg.register('lateSvc', {
        create: () =>
          new Promise((resolve) => {
            resolveFactory = resolve;
          }),
        dispose: disposedSpy,
      });

      const pending = reg.get('lateSvc');
      reg.dispose();
      resolveFactory({ id: 'late-instance' });

      await expect(pending).rejects.toThrow(/disposed/i);
      expect(disposedSpy).toHaveBeenCalledTimes(1);
      expect(disposedSpy).toHaveBeenCalledWith({ id: 'late-instance' }, expect.any(Object));
    });

    it('allows policy:latest with retry without self-aborting on attempt 2', async () => {
      let calls = 0;
      const client = createApiClient({
        fetch: async () => {
          calls++;
          if (calls === 1) {
            return new Response(JSON.stringify({ error: 'temp' }), {
              status: 503,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ ok: true, attempt: calls }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });

      const result = await client.get('/api/items', {
        policy: 'latest',
        retry: { count: 2, delay: 5 },
      });
      expect(calls).toBe(2);
      expect(result).toEqual({ ok: true, attempt: 2 });
    });

    it('cancels unread ReadableStream reader when breaking early from api.stream()', async () => {
      const cancelSpy = vi.fn().mockResolvedValue(undefined);
      const releaseSpy = vi.fn();
      let reads = 0;

      const client = createApiClient({
        fetch: async () => ({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader: () => ({
              read: async () => {
                reads++;
                return { done: false, value: new TextEncoder().encode(`chunk-${reads}`) };
              },
              cancel: cancelSpy,
              releaseLock: releaseSpy,
            }),
          },
        }),
      });

      const chunks = [];
      for await (const chunk of client.stream('/api/stream')) {
        chunks.push(chunk);
        break;
      }

      expect(chunks).toEqual(['chunk-1']);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(releaseSpy).toHaveBeenCalledTimes(1);
    });

    it('rolls back failed async register() in _registerPluginSync and registers async disposers', async () => {
      const pm = new PluginManager();
      const disposeSpy = vi.fn();

      pm._registerPluginSync(
        {
          name: 'async-fail-plugin',
          register: async () => {
            throw new Error('async init failed');
          },
          dispose: disposeSpy,
        },
        {}
      );

      const okDisposer = vi.fn();
      pm._registerPluginSync(
        {
          name: 'async-ok-plugin',
          register: async () => okDisposer,
        },
        {}
      );

      await Promise.allSettled(pm.pendingAsyncOperations);
      expect(pm.plugins.has('async-fail-plugin')).toBe(false);
      expect(disposeSpy).toHaveBeenCalledTimes(1);
      expect(pm.disposers.some((d) => d.name === 'async-ok-plugin' && d.fn === okDisposer)).toBe(true);
    });
  });
});
