'use strict';

/**
 * Wave 2 Track C — WI-CORE-14: Queue Reliability & Push-Mode Pipeline Tests
 *
 * Covers:
 * 1. TaskScheduler cancel deadlock fix (raw jobId, object { id }, string/number coercion, overlap: true)
 * 2. Shared QueueManager._runHandler() across Cloudflare, SQS, and Pub/Sub push adapters
 *    (ALS context, canonical events job:started/job:completed/job:failed/job:progress, timeouts)
 * 3. CloudflareQueueAdapter.enqueue() delaySeconds calculation from runAt + clamping
 */

const {
  Job,
  QueueManager,
  createQueueManager,
  CloudflareQueueAdapter,
  SqsQueueAdapter,
  PubSubQueueAdapter,
} = require('../../../../core/queue');
const { getContext, useDb, useReq } = require('../../../../core/context');

describe('WI-CORE-14: TaskScheduler cancel deadlock fix', () => {
  let queue;

  afterEach(async () => {
    if (queue) {
      await queue.drain(200);
      queue.scheduler.destroy();
      queue = null;
    }
    vi.restoreAllMocks();
  });

  it('releases overlap lock when a scheduled job is cancelled via queue.cancelJob(jobId)', async () => {
    queue = createQueueManager({ concurrency: 1, pollInterval: 20, autoStart: false });
    const executed = [];
    const finishedEvents = [];
    const skippedEvents = [];

    queue.define('sync.inventory', async (job) => {
      executed.push(job.id);
      return { ok: true };
    });

    queue.on('schedule:finished', (s, jobOrId) => finishedEvents.push({ scheduleId: s.id, jobOrId }));
    queue.on('schedule:skipped', (s, reason) => skippedEvents.push({ scheduleId: s.id, reason }));

    const s = queue.schedule('*/5 * * * *', 'sync.inventory', { batch: 1 }, { overlap: false });

    // Trigger while queue is stopped so job sits pending in adapter
    const job1 = await queue.triggerSchedule(s.id);
    expect(job1).toBeDefined();
    expect(s.isRunning).toBe(true);
    expect(s.activeJobId).toBe(job1.id);
    expect(s.activeJobIds.has(job1.id)).toBe(true);

    // Cancel via QueueManager.cancelJob(jobId) — emits raw string jobId
    const cancelRes = await queue.cancelJob(job1.id);
    expect(cancelRes.success).toBe(true);

    // Overlap lock MUST be released immediately
    expect(s.isRunning).toBe(false);
    expect(s.activeJobId).toBeNull();
    expect(s.activeJobIds.size).toBe(0);
    expect(finishedEvents.length).toBe(1);
    expect(finishedEvents[0].jobOrId).toBe(job1.id);

    // Subsequent trigger MUST proceed (no permanent overlap deadlock)
    const job2 = await queue.triggerSchedule(s.id);
    expect(job2).not.toBeNull();
    expect(job2.id).not.toBe(job1.id);
    expect(skippedEvents).toEqual([]);
  });

  it('normalizes string vs number job IDs on job:cancelled', async () => {
    queue = createQueueManager({ autoStart: false });
    queue.define('numeric.job', async () => 'ok');

    const s = queue.schedule('@hourly', 'numeric.job', {}, { overlap: false });
    s.isRunning = true;
    s.activeJobId = 42;
    s.activeJobIds = new Set([42]);

    // Emit stringified ID (e.g. from HTTP param)
    queue.emit('job:cancelled', '42');

    expect(s.isRunning).toBe(false);
    expect(s.activeJobId).toBeNull();
    expect(s.activeJobIds.size).toBe(0);
  });

  it('still handles object { id } payloads on job:cancelled and ignores null/undefined', () => {
    queue = createQueueManager({ autoStart: false });
    queue.define('obj.job', async () => 'ok');

    const s = queue.schedule('@hourly', 'obj.job', {}, { overlap: false });
    s.isRunning = true;
    s.activeJobId = 'job-obj-1';
    s.activeJobIds = new Set(['job-obj-1']);

    // Null / undefined / empty object must not crash or prematurely unlock
    expect(() => queue.emit('job:cancelled', null)).not.toThrow();
    expect(() => queue.emit('job:cancelled', undefined)).not.toThrow();
    expect(() => queue.emit('job:cancelled', {})).not.toThrow();
    expect(s.isRunning).toBe(true);

    // Object with matching id unlocks cleanly
    queue.emit('job:cancelled', { id: 'job-obj-1', name: 'obj.job' });
    expect(s.isRunning).toBe(false);
    expect(s.activeJobId).toBeNull();
    expect(s.activeJobIds.size).toBe(0);
  });

  it('tracks partial cancellation accurately when overlap: true has multiple in-flight jobs', async () => {
    queue = createQueueManager({ autoStart: false });
    queue.define('multi.job', async () => 'ok');

    const s = queue.schedule('@hourly', 'multi.job', {}, { overlap: true });

    const job1 = await queue.triggerSchedule(s.id);
    const job2 = await queue.triggerSchedule(s.id);
    expect(s.isRunning).toBe(true);
    expect(s.activeJobIds.size).toBe(2);

    // Cancel only job1
    await queue.cancelJob(job1.id);
    expect(s.isRunning).toBe(true);
    expect(s.activeJobIds.size).toBe(1);
    expect(s.activeJobIds.has(job2.id)).toBe(true);
    expect(s.activeJobId).toBe(job2.id);

    // Cancel job2 -> fully settled
    await queue.cancelJob(job2.id);
    expect(s.isRunning).toBe(false);
    expect(s.activeJobIds.size).toBe(0);
    expect(s.activeJobId).toBeNull();
  });
});

describe('WI-CORE-14: Shared QueueManager._runHandler() for Push-Mode Adapters', () => {
  let queue;

  afterEach(async () => {
    if (queue) {
      await queue.drain(200);
      queue.scheduler.destroy();
      queue = null;
    }
    vi.restoreAllMocks();
  });

  function createConfiguredQueue() {
    const fakeDb = { name: 'mock-db' };
    const fakeLogger = { info: vi.fn(), error: vi.fn() };
    const fakeServiceRegistry = {
      call: vi.fn().mockResolvedValue({ fromService: true }),
    };

    const qm = new QueueManager({
      autoStart: false,
      db: fakeDb,
      logger: fakeLogger,
      serviceRegistry: fakeServiceRegistry,
    });
    return { qm, fakeDb, fakeLogger, fakeServiceRegistry };
  }

  describe('CloudflareQueueAdapter.processBatch()', () => {
    it('runs through _runHandler with ALS context, services, progress, and canonical events', async () => {
      const { qm, fakeDb, fakeServiceRegistry } = createConfiguredQueue();
      queue = qm;

      const events = [];
      const legacyEvents = [];
      qm.on('job:started', (j) => events.push(['job:started', j.id]));
      qm.on('job:progress', (j, pct, msg) => events.push(['job:progress', j.id, pct, msg]));
      qm.on('job:completed', (j, res) => events.push(['job:completed', j.id, res]));
      qm.on('job:start', () => legacyEvents.push('job:start'));
      qm.on('job:complete', () => legacyEvents.push('job:complete'));

      let alsDb = null;
      let alsJobId = null;
      let ctxMessage = null;
      let svcResult = null;

      qm.define('cf.process', async (job, ctx) => {
        // Verify ALS context inside async continuation
        await Promise.resolve();
        alsDb = useDb();
        alsJobId = getContext()?.job?.id;
        ctxMessage = ctx.message;
        job.progress(50, 'halfway');
        svcResult = await ctx.service('billing.sync', { id: job.data.id });
        return { synced: true };
      });

      const adapter = new CloudflareQueueAdapter({ queue: { send: vi.fn() } });
      const ack = vi.fn();
      const retry = vi.fn();
      const msg = {
        id: 'cf-msg-1',
        body: { id: 'cf-job-1', name: 'cf.process', data: { id: 99 } },
        ack,
        retry,
      };

      const res = await adapter.processBatch({ messages: [msg] }, qm);

      expect(res).toEqual({ processed: 1, failed: 0 });
      expect(ack).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
      expect(alsDb).toBe(fakeDb);
      expect(alsJobId).toBe('cf-job-1');
      expect(ctxMessage).toBe(msg);
      expect(svcResult).toEqual({ fromService: true });
      expect(fakeServiceRegistry.call).toHaveBeenCalledWith('billing.sync', { id: 99 }, expect.any(Object), undefined);
      expect(events).toEqual([
        ['job:started', 'cf-job-1'],
        ['job:progress', 'cf-job-1', 50, 'halfway'],
        ['job:completed', 'cf-job-1', { synced: true }],
      ]);
      expect(legacyEvents).toEqual([]);
    });

    it('enforces handler timeout in Cloudflare push mode and retries message', async () => {
      const { qm } = createConfiguredQueue();
      queue = qm;

      const failedEvents = [];
      qm.on('job:failed', (job, err) => failedEvents.push({ id: job.id, status: job.status, message: err.message }));

      qm.define('cf.slow', async () => {
        await new Promise((r) => setTimeout(r, 200));
        return 'late';
      }, { timeout: 25 });

      const adapter = new CloudflareQueueAdapter({ queue: { send: vi.fn() } });
      const ack = vi.fn();
      const retry = vi.fn();

      const res = await adapter.processBatch({
        messages: [{ id: 'cf-msg-slow', body: { id: 'cf-slow-1', name: 'cf.slow', data: {} }, ack, retry }],
      }, qm);

      expect(res).toEqual({ processed: 0, failed: 1 });
      expect(ack).not.toHaveBeenCalled();
      expect(retry).toHaveBeenCalledTimes(1);
      expect(failedEvents.length).toBe(1);
      expect(failedEvents[0].id).toBe('cf-slow-1');
      expect(failedEvents[0].status).toBe('failed');
      expect(failedEvents[0].message).toContain('exceeded timeout of 25ms');
    });
  });

  describe('SqsQueueAdapter.processBatch()', () => {
    it('runs through _runHandler with ALS context, record, and canonical events', async () => {
      const { qm, fakeDb } = createConfiguredQueue();
      queue = qm;

      const events = [];
      const legacyEvents = [];
      qm.on('job:started', (j) => events.push(['job:started', j.id]));
      qm.on('job:completed', (j, res) => events.push(['job:completed', j.id, res]));
      qm.on('job:start', () => legacyEvents.push('job:start'));

      let alsDb = null;
      let receivedRecord = null;

      qm.define('sqs.work', async (job, ctx) => {
        await Promise.resolve();
        alsDb = useDb();
        receivedRecord = ctx.record;
        return { ok: job.data.n * 2 };
      });

      const adapter = new SqsQueueAdapter({
        queueUrl: 'https://sqs.us-east-1.amazonaws.com/123456789012/test-q',
      });

      const record = {
        messageId: 'sqs-m-1',
        body: JSON.stringify({ id: 'sqs-j-1', name: 'sqs.work', data: { n: 21 } }),
      };

      const res = await adapter.processBatch([record], qm);
      expect(res).toEqual({ processed: 1, failed: 0 });
      expect(alsDb).toBe(fakeDb);
      expect(receivedRecord).toBe(record);
      expect(events).toEqual([
        ['job:started', 'sqs-j-1'],
        ['job:completed', 'sqs-j-1', { ok: 42 }],
      ]);
      expect(legacyEvents).toEqual([]);
    });

    it('enforces handler timeout in SQS Lambda push mode, emits job:failed, and rethrows', async () => {
      const { qm } = createConfiguredQueue();
      queue = qm;

      const failedEvents = [];
      qm.on('job:failed', (job, err) => failedEvents.push({ id: job.id, message: err.message }));

      qm.define('sqs.slow', async () => {
        await new Promise((r) => setTimeout(r, 200));
      }, { timeout: 25 });

      const adapter = new SqsQueueAdapter({
        queueUrl: 'https://sqs.us-east-1.amazonaws.com/123456789012/test-q',
      });

      await expect(adapter.processBatch([
        { messageId: 'm-slow', body: JSON.stringify({ id: 'sqs-slow-1', name: 'sqs.slow', data: {} }) },
      ], qm)).rejects.toThrow(/exceeded timeout of 25ms/);

      expect(failedEvents.length).toBe(1);
      expect(failedEvents[0].id).toBe('sqs-slow-1');
    });
  });

  describe('PubSubQueueAdapter.processPushRequest()', () => {
    it('runs through _runHandler with ALS context (including useReq), and canonical events', async () => {
      const { qm, fakeDb } = createConfiguredQueue();
      queue = qm;

      const events = [];
      const legacyEvents = [];
      qm.on('job:started', (j) => events.push(['job:started', j.id]));
      qm.on('job:completed', (j, res) => events.push(['job:completed', j.id, res]));
      qm.on('job:start', () => legacyEvents.push('job:start'));

      let alsDb = null;
      let alsReq = null;

      qm.define('pubsub.work', async (job) => {
        await Promise.resolve();
        alsDb = useDb();
        alsReq = useReq();
        return { handled: job.data.topic };
      });

      const adapter = new PubSubQueueAdapter({ topic: 'projects/p/topics/t' });
      const req = {
        headers: { 'x-request-id': 'req-ps-1' },
        body: {
          message: {
            messageId: 'ps-msg-1',
            data: Buffer.from(JSON.stringify({
              id: 'ps-job-1',
              name: 'pubsub.work',
              data: { topic: 'orders' },
            })).toString('base64'),
          },
        },
      };
      const res = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      };

      const ok = await adapter.processPushRequest(req, res, qm);
      expect(ok).toBe(true);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(alsDb).toBe(fakeDb);
      expect(alsReq).toBe(req);
      expect(events).toEqual([
        ['job:started', 'ps-job-1'],
        ['job:completed', 'ps-job-1', { handled: 'orders' }],
      ]);
      expect(legacyEvents).toEqual([]);
    });

    it('enforces handler timeout in Pub/Sub push mode, emits job:failed, responds 500, and rethrows', async () => {
      const { qm } = createConfiguredQueue();
      queue = qm;

      const failedEvents = [];
      qm.on('job:failed', (job, err) => failedEvents.push({ id: job.id, message: err.message }));

      qm.define('pubsub.slow', async () => {
        await new Promise((r) => setTimeout(r, 200));
      }, { timeout: 25 });

      const adapter = new PubSubQueueAdapter({ topic: 'projects/p/topics/t' });
      const req = {
        body: {
          message: {
            messageId: 'ps-msg-slow',
            data: Buffer.from(JSON.stringify({ id: 'ps-slow-1', name: 'pubsub.slow' })).toString('base64'),
          },
        },
      };
      const res = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      };

      await expect(adapter.processPushRequest(req, res, qm)).rejects.toThrow(/exceeded timeout of 25ms/);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(failedEvents.length).toBe(1);
      expect(failedEvents[0].id).toBe('ps-slow-1');
    });
  });
});

describe('WI-CORE-14: CloudflareQueueAdapter delaySeconds from runAt', () => {
  it('computes delaySeconds from job.runAt when dispatched via QueueManager.dispatch({ delay })', async () => {
    const sent = [];
    const adapter = new CloudflareQueueAdapter({
      queue: {
        send: async (msg, opts) => sent.push({ msg, opts }),
      },
    });
    const qm = new QueueManager({ adapter, autoStart: false });

    await qm.dispatch('email.reminder', { userId: 1 }, { delay: 5000 });
    expect(sent.length).toBe(1);
    expect(sent[0].opts.delaySeconds).toBe(5);
    expect(Number.isInteger(sent[0].opts.delaySeconds)).toBe(true);

    qm.scheduler.destroy();
  });

  it('rounds sub-second positive delays up to 1 second and omits delaySeconds for immediate/past runAt', async () => {
    const sent = [];
    const adapter = new CloudflareQueueAdapter({
      queue: {
        send: async (msg, opts) => sent.push({ msg, opts }),
      },
    });

    // Sub-second future delay (400ms) -> 1s
    await adapter.enqueue(new Job({ name: 'fast.delay', runAt: new Date(Date.now() + 400) }));
    expect(sent[0].opts.delaySeconds).toBe(1);

    // Immediate job (now) -> no delaySeconds
    await adapter.enqueue(new Job({ name: 'now.job' }));
    expect(sent[1].opts.delaySeconds).toBeUndefined();

    // Past runAt -> no delaySeconds (never negative)
    await adapter.enqueue(new Job({ name: 'past.job', runAt: new Date(Date.now() - 30000) }));
    expect(sent[2].opts.delaySeconds).toBeUndefined();
  });

  it('clamps excessive runAt delays to Cloudflare 12-hour maximum (43200s)', async () => {
    const sent = [];
    const adapter = new CloudflareQueueAdapter({
      queue: {
        send: async (msg, opts) => sent.push({ msg, opts }),
      },
    });

    // 48 hours in the future
    const farFuture = new Date(Date.now() + 48 * 60 * 60 * 1000);
    await adapter.enqueue(new Job({ name: 'far.future', runAt: farFuture }));

    expect(sent[0].opts.delaySeconds).toBe(43200);
  });

  it('still supports legacy raw { delay } option on plain job objects', async () => {
    const sent = [];
    const adapter = new CloudflareQueueAdapter({
      queue: {
        send: async (msg, opts) => sent.push({ msg, opts }),
      },
    });

    await adapter.enqueue({ name: 'plain.delayed', data: {}, delay: 10000 });
    expect(sent[0].opts.delaySeconds).toBe(10);
  });
});
