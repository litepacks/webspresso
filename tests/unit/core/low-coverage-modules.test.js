'use strict';

import { describe, it, expect, vi, afterEach } from 'vitest';
import EventEmitter from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { createQueueApiHandlers } = require('../../../plugins/queue/api-handlers');
const {
  createAuditMiddleware,
  stringifyId,
  extractResourceIdFromJsonBody,
  buildMetadata,
  formatDbError,
} = require('../../../plugins/audit-log/middleware');
const {
  MemoryTransport,
  ConsoleTransport,
  FileTransport,
  resolveTransport,
  smtpFromEnv,
} = require('../../../core/mail/transports');
const {
  getDialect,
  listTables,
  getTableSchema,
} = require('../../../core/studio/inspector');

function createMockRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.body = null;
  res.status = vi.fn((code) => {
    res.statusCode = code;
    return res;
  });
  res.json = vi.fn((payload) => {
    res.body = payload;
    return res;
  });
  return res;
}

describe('Bulk branch coverage for low-coverage core & plugin modules', () => {
  const origEnv = { ...process.env };

  afterEach(() => {
    for (const k of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS']) {
      if (origEnv[k] === undefined) delete process.env[k];
      else process.env[k] = origEnv[k];
    }
    process.env.NODE_ENV = origEnv.NODE_ENV;
    vi.restoreAllMocks();
  });

  describe('plugins/queue/api-handlers.js', () => {
    it('throws when queueManager is missing', () => {
      expect(() => createQueueApiHandlers(null)).toThrow(/queueManager is required/);
    });

    it('covers success and error branches across all 12 queue API handlers', async () => {
      const qm = {
        isPaused: false,
        getStats: vi.fn().mockResolvedValue({ pending: 2, completed: 5 }),
        listJobs: vi.fn().mockResolvedValue({ items: [], total: 0 }),
        getJob: vi.fn(),
        retryJob: vi.fn(),
        bulkRetry: vi.fn().mockResolvedValue({ retried: 2 }),
        cancelJob: vi.fn().mockResolvedValue({ cancelled: true }),
        purgeJobs: vi.fn().mockResolvedValue(4),
        dispatch: vi.fn(),
        pause: vi.fn(() => { qm.isPaused = true; }),
        resume: vi.fn(() => { qm.isPaused = false; }),
        getSchedules: vi.fn().mockReturnValue([{ id: 's1', cron: '* * * * *' }]),
        triggerSchedule: vi.fn(),
      };

      const h = createQueueApiHandlers(qm);

      // getStatsHandler success & error
      let res = createMockRes();
      await h.getStatsHandler({}, res);
      expect(res.statusCode).toBe(200);
      qm.getStats.mockRejectedValueOnce(new Error('stats fail'));
      res = createMockRes();
      await h.getStatsHandler({}, res);
      expect(res.statusCode).toBe(500);
      qm.getStats.mockRejectedValueOnce({});
      res = createMockRes();
      await h.getStatsHandler({}, res);
      expect(res.statusCode).toBe(500);

      // listJobsHandler with defaults, query params, and error
      res = createMockRes();
      await h.listJobsHandler({ query: {} }, res);
      expect(res.statusCode).toBe(200);
      res = createMockRes();
      await h.listJobsHandler({ query: { status: 'failed', name: 'mail', q: 'abc', page: '2', limit: '50', sortBy: 'id', sortOrder: 'asc' } }, res);
      expect(res.statusCode).toBe(200);
      qm.listJobs.mockRejectedValueOnce(new Error('list fail'));
      res = createMockRes();
      await h.listJobsHandler({ query: {} }, res);
      expect(res.statusCode).toBe(500);

      // getJobHandler: found (toJSON), found (plain), not found, error
      qm.getJob.mockResolvedValueOnce({ toJSON: () => ({ id: '1' }) });
      res = createMockRes();
      await h.getJobHandler({ params: { id: '1' } }, res);
      expect(res.statusCode).toBe(200);

      qm.getJob.mockResolvedValueOnce({ id: '2' });
      res = createMockRes();
      await h.getJobHandler({ params: { id: '2' } }, res);
      expect(res.statusCode).toBe(200);

      qm.getJob.mockResolvedValueOnce(null);
      res = createMockRes();
      await h.getJobHandler({ params: { id: '3' } }, res);
      expect(res.statusCode).toBe(404);

      qm.getJob.mockRejectedValueOnce(new Error('boom'));
      res = createMockRes();
      await h.getJobHandler({ params: { id: '4' } }, res);
      expect(res.statusCode).toBe(500);

      // retryJobHandler: toJSON, plain, 404, 400
      qm.retryJob.mockResolvedValueOnce({ toJSON: () => ({ id: '1' }) });
      res = createMockRes();
      await h.retryJobHandler({ params: { id: '1' }, body: { delay: 100 } }, res);
      expect(res.statusCode).toBe(200);

      qm.retryJob.mockResolvedValueOnce({ id: '2' });
      res = createMockRes();
      await h.retryJobHandler({ params: { id: '2' } }, res);
      expect(res.statusCode).toBe(200);

      qm.retryJob.mockResolvedValueOnce(null);
      res = createMockRes();
      await h.retryJobHandler({ params: { id: '3' } }, res);
      expect(res.statusCode).toBe(404);

      qm.retryJob.mockRejectedValueOnce(new Error('retry fail'));
      res = createMockRes();
      await h.retryJobHandler({ params: { id: '4' } }, res);
      expect(res.statusCode).toBe(400);

      // bulkRetryHandler: empty, ids, jobIds, error
      res = createMockRes();
      await h.bulkRetryHandler({ body: {} }, res);
      expect(res.statusCode).toBe(400);

      res = createMockRes();
      await h.bulkRetryHandler({ body: { ids: ['1', '2'] } }, res);
      expect(res.statusCode).toBe(200);

      res = createMockRes();
      await h.bulkRetryHandler({ body: { jobIds: ['3'] } }, res);
      expect(res.statusCode).toBe(200);

      qm.bulkRetry.mockRejectedValueOnce(new Error('bulk fail'));
      res = createMockRes();
      await h.bulkRetryHandler({ body: { ids: ['1'] } }, res);
      expect(res.statusCode).toBe(400);

      // cancelJobHandler: ok, error
      res = createMockRes();
      await h.cancelJobHandler({ params: { id: '1' } }, res);
      expect(res.statusCode).toBe(200);

      qm.cancelJob.mockRejectedValueOnce(new Error('cancel fail'));
      res = createMockRes();
      await h.cancelJobHandler({ params: { id: '1' } }, res);
      expect(res.statusCode).toBe(400);

      // purgeJobsHandler: body.status, query.status, default, error
      res = createMockRes();
      await h.purgeJobsHandler({ body: { status: 'failed' } }, res);
      expect(res.statusCode).toBe(200);

      res = createMockRes();
      await h.purgeJobsHandler({ query: { status: 'completed' } }, res);
      expect(res.statusCode).toBe(200);

      res = createMockRes();
      await h.purgeJobsHandler({}, res);
      expect(res.statusCode).toBe(200);

      qm.purgeJobs.mockRejectedValueOnce(new Error('purge fail'));
      res = createMockRes();
      await h.purgeJobsHandler({}, res);
      expect(res.statusCode).toBe(500);

      // dispatchJobHandler: missing name, full opts + toJSON, plain + delayMs, error
      res = createMockRes();
      await h.dispatchJobHandler({ body: {} }, res);
      expect(res.statusCode).toBe(400);

      qm.dispatch.mockResolvedValueOnce({ id: 'j1', toJSON: () => ({ id: 'j1' }) });
      res = createMockRes();
      await h.dispatchJobHandler({ body: { name: 'email.send', data: { to: 'a@b.c' }, delay: 100, priority: 5, attempts: 3, timeout: 5000 } }, res);
      expect(res.statusCode).toBe(201);

      qm.dispatch.mockResolvedValueOnce({ id: 'j2' });
      res = createMockRes();
      await h.dispatchJobHandler({ body: { name: 'email.send', delayMs: 200 } }, res);
      expect(res.statusCode).toBe(201);

      qm.dispatch.mockRejectedValueOnce(new Error('dispatch fail'));
      res = createMockRes();
      await h.dispatchJobHandler({ body: { name: 'email.send' } }, res);
      expect(res.statusCode).toBe(400);

      // pause & resume: ok & error
      res = createMockRes();
      await h.pauseQueueHandler({}, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.isPaused).toBe(true);

      qm.pause.mockImplementationOnce(() => { throw new Error('pause fail'); });
      res = createMockRes();
      await h.pauseQueueHandler({}, res);
      expect(res.statusCode).toBe(500);

      res = createMockRes();
      await h.resumeQueueHandler({}, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.isPaused).toBe(false);

      qm.resume.mockImplementationOnce(() => { throw new Error('resume fail'); });
      res = createMockRes();
      await h.resumeQueueHandler({}, res);
      expect(res.statusCode).toBe(500);

      // getSchedulesHandler: present, absent, error
      res = createMockRes();
      await h.getSchedulesHandler({}, res);
      expect(res.statusCode).toBe(200);

      qm.getSchedules.mockImplementationOnce(() => { throw new Error('sched fail'); });
      res = createMockRes();
      await h.getSchedulesHandler({}, res);
      expect(res.statusCode).toBe(500);

      const hNoSched = createQueueApiHandlers({ ...qm, getSchedules: undefined });
      res = createMockRes();
      await hNoSched.getSchedulesHandler({}, res);
      expect(res.body).toEqual([]);

      // triggerScheduleHandler: toJSON, plain, null, body.id, error
      qm.triggerSchedule.mockResolvedValueOnce({ toJSON: () => ({ id: 't1' }) });
      res = createMockRes();
      await h.triggerScheduleHandler({ params: { id: 's1' } }, res);
      expect(res.statusCode).toBe(200);

      qm.triggerSchedule.mockResolvedValueOnce({ id: 't2' });
      res = createMockRes();
      await h.triggerScheduleHandler({ params: {}, body: { id: 's2' } }, res);
      expect(res.statusCode).toBe(200);

      qm.triggerSchedule.mockResolvedValueOnce(null);
      res = createMockRes();
      await h.triggerScheduleHandler({ params: { id: 's3' } }, res);
      expect(res.body.job).toBeNull();

      qm.triggerSchedule.mockRejectedValueOnce(new Error('trigger fail'));
      res = createMockRes();
      await h.triggerScheduleHandler({ params: { id: 's4' } }, res);
      expect(res.statusCode).toBe(400);
    });
  });

  describe('plugins/audit-log/middleware.js', () => {
    it('covers helper functions and middleware finish paths (create, update sqlite/pg, non-2xx, no actor, errors)', async () => {
      expect(stringifyId(null)).toBeNull();
      expect(stringifyId(undefined)).toBeNull();
      expect(stringifyId(123n)).toBe('123');
      expect(stringifyId(42)).toBe('42');

      expect(extractResourceIdFromJsonBody(null, 'create')).toBeNull();
      expect(extractResourceIdFromJsonBody({ data: { id: 99 } }, 'create')).toBe('99');
      expect(extractResourceIdFromJsonBody({ data: { id: 99 } }, 'update')).toBeNull();

      expect(buildMetadata('update', { body: { name: 'A' } })).toEqual({ changedFields: ['name'] });
      expect(buildMetadata('update', { body: {} })).toBeNull();
      expect(buildMetadata('create', { body: { name: 'A' } })).toBeNull();

      expect(formatDbError(null)).toBe('Unknown error');
      expect(formatDbError(new Error('insert into t - SQLITE_CONSTRAINT'))).toBe('SQLITE_CONSTRAINT');
      expect(formatDbError({ code: '23505' })).toBe('23505');
      expect(formatDbError({ message: 'line1\nline2' })).toBe('line1 line2');
      expect(formatDbError({})).toBe('Database error');

      const inserted = [];
      const makeKnex = (clientName, shouldReject = false) => {
        const fn = () => ({
          insert: (row) => {
            inserted.push(row);
            return shouldReject ? Promise.reject(new Error('sql - insert failed')) : Promise.resolve([1]);
          },
        });
        fn.client = { config: { client: clientName } };
        return fn;
      };

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      // Non-matching path -> immediate next()
      const mwSqlite = createAuditMiddleware({ knex: makeKnex('better-sqlite3') });
      const next = vi.fn();
      mwSqlite({ method: 'GET', path: '/health' }, createMockRes(), next);
      expect(next).toHaveBeenCalledTimes(1);

      // Matching POST create: extracts id from res.json body
      const reqCreate = {
        method: 'POST',
        path: '/_admin/api/models/User/records',
        originalUrl: '/_admin/api/models/User/records',
        headers: { 'user-agent': 'vitest' },
        get: (h) => (h === 'user-agent' ? 'vitest' : undefined),
        session: { adminUser: { id: '7', email: 'admin@test.com' } },
      };
      const resCreate = createMockRes();
      mwSqlite(reqCreate, resCreate, vi.fn());
      resCreate.json({ data: { id: 55 } });
      resCreate.emit('finish');
      expect(inserted[inserted.length - 1]).toMatchObject({
        actor_id: 7,
        action: 'create',
        resource_model: 'User',
        resource_id: '55',
      });

      // Matching PUT update on sqlite -> metadata JSON-stringified
      const reqUpdate = {
        method: 'PUT',
        path: '/_admin/api/models/User/records/55',
        url: '/_admin/api/models/User/records/55',
        body: { email: 'new@test.com' },
        headers: {},
        session: { adminUser: { id: null } },
      };
      const resUpdate = createMockRes();
      mwSqlite(reqUpdate, resUpdate, vi.fn());
      resUpdate.emit('finish');
      expect(typeof inserted[inserted.length - 1].metadata).toBe('string');

      // Matching PUT update on pg -> metadata stays object
      const mwPg = createAuditMiddleware({ knex: makeKnex('pg'), adminPath: '/_admin', tableName: 'audit_logs' });
      const resPg = createMockRes();
      mwPg({ ...reqUpdate }, resPg, vi.fn());
      resPg.emit('finish');
      expect(inserted[inserted.length - 1].metadata).toEqual({ changedFields: ['email'] });

      // Non-2xx status -> ignored
      const countBefore = inserted.length;
      const res400 = createMockRes();
      res400.statusCode = 400;
      mwSqlite(reqCreate, res400, vi.fn());
      res400.emit('finish');
      expect(inserted.length).toBe(countBefore);

      // Missing actor -> ignored
      const resNoActor = createMockRes();
      mwSqlite({ ...reqCreate, session: {} }, resNoActor, vi.fn());
      resNoActor.emit('finish');
      expect(inserted.length).toBe(countBefore);

      // DB error rejection + throttling path
      const mwErr = createAuditMiddleware({ knex: makeKnex('better-sqlite3', true) });
      const resErr1 = createMockRes();
      mwErr(reqCreate, resErr1, vi.fn());
      resErr1.emit('finish');
      const resErr2 = createMockRes();
      mwErr(reqCreate, resErr2, vi.fn());
      resErr2.emit('finish');
      await new Promise((r) => setTimeout(r, 10));
      expect(warnSpy).toHaveBeenCalled();
    });
  });

  describe('core/mail/transports.js', () => {
    it('covers MemoryTransport, ConsoleTransport, FileTransport, smtpFromEnv, and resolveTransport', async () => {
      // MemoryTransport ring buffer + helpers
      const mem = new MemoryTransport({ maxMessages: 2 });
      expect(mem.lastMessage()).toBeNull();
      expect(await mem.verify()).toBe(true);
      await mem.sendMail({ to: 'a@b.com', subject: 'S1', messageId: 'm1' });
      await mem.sendMail({ to: ['b@c.com'], subject: 'S2' });
      await mem.sendMail({ to: 'c@d.com', subject: 'S3', messageId: 'm3' });
      expect(mem.getOutbox().length).toBe(2);
      expect(mem.findById('m3')?.subject).toBe('S3');
      expect(mem.findById('missing')).toBeNull();
      expect(mem.lastMessage()?.subject).toBe('S3');
      mem.clearOutbox();
      expect(mem.getOutbox().length).toBe(0);

      // ConsoleTransport with full fields & >300-char HTML truncation
      const logs = [];
      const con = new ConsoleTransport({ logger: { log: (m) => logs.push(m) } });
      expect(await con.verify()).toBe(true);
      await con.sendMail({
        from: 'no-reply@test.com',
        to: ['u1@test.com', 'u2@test.com'],
        cc: 'cc@test.com',
        bcc: 'bcc@test.com',
        subject: 'Hello',
        text: 'Plain body',
        html: '<p>' + 'x'.repeat(350) + '</p>',
      });
      await con.sendMail({ to: 'u3@test.com', subject: 'Short', html: '<p>Hi</p>' });
      expect(logs.some((l) => l.includes('truncated'))).toBe(true);

      // FileTransport
      const tmpDir = path.join(os.tmpdir(), `ws-mail-test-${Date.now()}`);
      const ft = new FileTransport({ dir: tmpDir });
      const ftRes = await ft.sendMail({ to: 'f@test.com', subject: 'File' });
      expect(await ft.verify()).toBe(true);
      expect(fs.existsSync(ftRes.filePath)).toBe(true);
      fs.rmSync(tmpDir, { recursive: true, force: true });

      // smtpFromEnv
      delete process.env.SMTP_HOST;
      expect(smtpFromEnv()).toBeNull();
      process.env.SMTP_HOST = 'smtp.example.com';
      process.env.SMTP_PORT = '465';
      process.env.SMTP_USER = 'user';
      process.env.SMTP_PASS = 'pass';
      expect(smtpFromEnv()).toEqual({
        host: 'smtp.example.com',
        port: 465,
        secure: true,
        auth: { user: 'user', pass: 'pass' },
      });

      // resolveTransport branches
      const custom = { sendMail: vi.fn() };
      expect(resolveTransport({ transport: custom })).toBe(custom);
      expect(resolveTransport({ backend: 'memory' })).toBeInstanceOf(MemoryTransport);
      expect(resolveTransport({ console: true })).toBeInstanceOf(ConsoleTransport);
      const tmpDir2 = path.join(os.tmpdir(), `ws-mail-test2-${Date.now()}`);
      expect(resolveTransport({ fileDir: tmpDir2 })).toBeInstanceOf(FileTransport);
      fs.rmSync(tmpDir2, { recursive: true, force: true });

      delete process.env.SMTP_HOST;
      process.env.NODE_ENV = 'production';
      expect(() => resolveTransport({})).toThrow(/SMTP_HOST/);
      process.env.NODE_ENV = 'development';
      expect(resolveTransport({})).toBeInstanceOf(MemoryTransport);
      process.env.NODE_ENV = 'test';
      expect(resolveTransport({})).toBeInstanceOf(MemoryTransport);
    });
  });

  describe('core/studio/inspector.js', () => {
    it('covers getDialect, listTables, and getTableSchema across sqlite, postgres, mysql, and fallbacks', async () => {
      expect(getDialect({ client: { dialect: 'sqlite3' } })).toBe('sqlite');
      expect(getDialect({ client: { dialect: 'd1' } })).toBe('sqlite');
      expect(getDialect({ client: { dialect: 'pg' } })).toBe('postgres');
      expect(getDialect({ client: { config: { client: 'mysql2' } } })).toBe('mysql');
      expect(getDialect({ client: {} })).toBe('sqlite');

      // Postgres listTables & getTableSchema
      const pgKnex = {
        client: { dialect: 'pg' },
        raw: vi.fn()
          .mockResolvedValueOnce({ rows: [{ name: 'users', count: '12' }] })
          .mockResolvedValueOnce({
            rows: [{ column_name: 'id', data_type: 'INTEGER', is_nullable: 'NO', column_default: null }],
          })
          .mockResolvedValueOnce({ rows: [{ column_name: 'id' }] }),
      };
      expect(await listTables(pgKnex)).toEqual([{ name: 'users', count: 12 }]);
      expect(await getTableSchema(pgKnex, 'users')).toEqual([
        { name: 'id', type: 'integer', nullable: false, defaultValue: null, isPrimaryKey: true },
      ]);

      // MySQL listTables (information_schema success + fallback to SHOW TABLES) & getTableSchema fallback
      const mysqlKnex = Object.assign(
        () => ({
          columnInfo: async () => ({
            id: { type: 'int', nullable: false, defaultValue: null },
            title: { type: 'varchar', nullable: true, defaultValue: '' },
          }),
          count: async () => [{ c: 3 }],
        }),
        {
          client: { dialect: 'mysql2' },
          raw: vi.fn()
            .mockResolvedValueOnce([[{ name: 'posts', count: 7 }]])
            .mockRejectedValueOnce(new Error('denied'))
            .mockResolvedValueOnce([[{ Tables_in_db: 'posts' }]])
            .mockRejectedValueOnce(new Error('union failed')),
        }
      );
      expect(await listTables(mysqlKnex)).toEqual([{ name: 'posts', count: 7 }]);
      expect(await listTables(mysqlKnex)).toEqual([{ name: 'posts', count: 3 }]);
      const mysqlSchema = await getTableSchema(mysqlKnex, 'posts');
      expect(mysqlSchema[0]).toMatchObject({ name: 'id', isPrimaryKey: true });

      // SQLite empty tables, UNION ALL batch, and UNION ALL fallback with broken table
      const sqliteEmpty = {
        client: { dialect: 'sqlite3' },
        raw: vi.fn().mockResolvedValueOnce([]),
      };
      expect(await listTables(sqliteEmpty)).toEqual([]);

      const sqliteUnion = {
        client: { dialect: 'sqlite3' },
        raw: vi.fn()
          .mockResolvedValueOnce([{ name: 'items' }])
          .mockResolvedValueOnce([{ name: 'items', c: 4 }])
          .mockResolvedValueOnce([{ name: 'id', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 1 }]),
      };
      expect(await listTables(sqliteUnion)).toEqual([{ name: 'items', count: 4 }]);
      expect(await getTableSchema(sqliteUnion, 'items')).toEqual([
        { name: 'id', type: 'integer', nullable: false, defaultValue: null, isPrimaryKey: true },
      ]);

      const sqliteBroken = Object.assign(
        () => ({ count: async () => { throw new Error('corrupt'); } }),
        {
          client: { dialect: 'sqlite3' },
          raw: vi.fn()
            .mockResolvedValueOnce([{ name: 'bad_view' }])
            .mockRejectedValueOnce(new Error('union failed')),
        }
      );
      expect(await listTables(sqliteBroken)).toEqual([{ name: 'bad_view', count: 0 }]);

      await expect(getTableSchema(sqliteUnion, 'bad;name')).rejects.toThrow(/Invalid table name/);
    });
  });
});
