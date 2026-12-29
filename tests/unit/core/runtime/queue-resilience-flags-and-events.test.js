'use strict';

import { describe, it, expect, vi, afterEach } from 'vitest';

const { QueueManager } = require('../../../../core/queue/manager');
const { Job } = require('../../../../core/queue/job');
const { SqsQueueAdapter } = require('../../../../core/queue/adapters/sqs');
const { PubSubQueueAdapter } = require('../../../../core/queue/adapters/pubsub');
const { RedisQueueAdapter } = require('../../../../core/queue/adapters/redis');
const { CronExpression } = require('../../../../core/queue/cron');

const { memoize, safeClone } = require('../../../../core/services/memoize');
const { EventDispatcher } = require('../../../../core/events/dispatcher');
const { runTransaction } = require('../../../../core/orm/transaction');
const { retry, isTransientError } = require('../../../../core/resilience/retry');
const { CircuitBreaker } = require('../../../../core/resilience/circuit-breaker');

const { evaluateFlag } = require('../../../../core/flags/evaluator');
const { FeatureFlagManager } = require('../../../../core/flags/manager');
const { PluginManager, semver } = require('../../../../core/plugins/plugin-manager');
const { buildCdnCacheHeaders, CdnPurgeClient } = require('../../../../core/cache/cdn');
const { LruCache } = require('../../../../core/cache/lru');

describe('Wave 3 — WI-CORE-23: Queue, SQS, PubSub, Redis Adapter, Cron', () => {
  describe('QueueManager.drain() & unstarted job release', () => {
    it('awaits in-flight _tickPromise in drain() and releases unstarted jobs via adapter.release() without burning attempts', async () => {
      let resolveDequeue;
      const dequeueStarted = new Promise((r) => { resolveDequeue = r; });
      let finishDequeue;
      const dequeueGate = new Promise((r) => { finishDequeue = r; });

      const job = new Job({ id: 'job-1', name: 'work', data: { x: 1 }, attempts: 1, maxAttempts: 3, status: 'running' });
      const released = [];
      const retried = [];
      const executed = [];

      const adapter = {
        enqueue: vi.fn(async (j) => j),
        dequeue: vi.fn(async () => {
          resolveDequeue();
          await dequeueGate;
          return job;
        }),
        release: vi.fn(async (id, j) => {
          released.push({ id, attempts: j.attempts });
          j.attempts = Math.max(0, j.attempts - 1);
          j.status = 'pending';
          return j;
        }),
        retry: vi.fn(async (id) => {
          retried.push(id);
          return job;
        }),
        complete: vi.fn(async () => job),
        fail: vi.fn(async () => job),
        getStats: vi.fn(async () => ({ pending: 0, running: 0, completed: 0, failed: 0, total: 0 })),
      };

      const qm = new QueueManager({ adapter, autoStart: false, concurrency: 1, pollInterval: 50 });
      qm.define('work', async (j) => { executed.push(j.id); });
      qm.start();

      // Wait until _tick() is inside adapter.dequeue()
      await dequeueStarted;

      // Initiate drain while _tick() is mid-dequeue
      const drainPromise = qm.drain(5000);
      let drainSettled = false;
      drainPromise.then(() => { drainSettled = true; });

      await new Promise((r) => setTimeout(r, 20));
      expect(drainSettled).toBe(false);

      // Now let dequeue finish; _tick() should see isDraining and call adapter.release()
      finishDequeue();
      await drainPromise;

      expect(drainSettled).toBe(true);
      expect(executed).toEqual([]);
      expect(released).toHaveLength(1);
      expect(released[0].id).toBe('job-1');
      expect(retried).toEqual([]);
      expect(job.attempts).toBe(0);
    });

    it('decrements job.attempts when falling back to adapter.retry() if adapter.release() is absent', async () => {
      let resolveDequeue;
      const dequeueStarted = new Promise((r) => { resolveDequeue = r; });
      let finishDequeue;
      const dequeueGate = new Promise((r) => { finishDequeue = r; });

      const job = new Job({ id: 'job-2', name: 'work', attempts: 1, maxAttempts: 3, status: 'running' });
      const retryCalls = [];

      const adapter = {
        enqueue: vi.fn(async (j) => j),
        dequeue: vi.fn(async () => {
          resolveDequeue();
          await dequeueGate;
          return job;
        }),
        retry: vi.fn(async (id, delay) => {
          retryCalls.push({ id, delay, attempts: job.attempts });
          return job;
        }),
        complete: vi.fn(async () => job),
        fail: vi.fn(async () => job),
        getStats: vi.fn(async () => ({ pending: 0, running: 0, completed: 0, failed: 0, total: 0 })),
      };

      const qm = new QueueManager({ adapter, autoStart: false, concurrency: 1, pollInterval: 50 });
      qm.define('work', async () => {});
      qm.start();

      await dequeueStarted;
      const drainPromise = qm.drain(5000);
      finishDequeue();
      await drainPromise;

      expect(retryCalls).toHaveLength(1);
      expect(retryCalls[0].attempts).toBe(0);
      expect(job.attempts).toBe(0);
    });
  });

  describe('SqsQueueAdapter deleteOnFail & PubSubQueueAdapter ackOnFail', () => {
    it('SqsQueueAdapter skips DeleteMessage when deleteOnFail is false', async () => {
      const calls = [];
      const sqsClient = {
        DeleteMessage: vi.fn(async (p) => { calls.push(['DeleteMessage', p]); return {}; }),
        ChangeMessageVisibility: vi.fn(async (p) => { calls.push(['ChangeMessageVisibility', p]); return {}; }),
      };

      const adapter = new SqsQueueAdapter({
        queueUrl: 'https://sqs.us-east-1.amazonaws.com/123/test',
        sqsClient,
        deleteOnFail: false,
      });
      adapter.receiptHandles.set('j1', 'rh-1');

      const failed = await adapter.fail('j1', new Error('boom'));
      expect(failed.status).toBe('failed');
      expect(sqsClient.DeleteMessage).not.toHaveBeenCalled();
      expect(adapter.receiptHandles.has('j1')).toBe(false);

      // release() resets visibility timeout to 0
      adapter.receiptHandles.set('j2', 'rh-2');
      await adapter.release('j2');
      expect(sqsClient.ChangeMessageVisibility).toHaveBeenCalledWith(
        expect.objectContaining({ ReceiptHandle: 'rh-2', VisibilityTimeout: 0 })
      );
    });

    it('SqsQueueAdapter deletes message on fail by default (deleteOnFail: true)', async () => {
      const sqsClient = { DeleteMessage: vi.fn(async () => ({})) };
      const adapter = new SqsQueueAdapter({
        queueUrl: 'https://sqs.us-east-1.amazonaws.com/123/test',
        sqsClient,
      });
      adapter.receiptHandles.set('j1', 'rh-1');

      await adapter.fail('j1', new Error('boom'));
      expect(sqsClient.DeleteMessage).toHaveBeenCalledTimes(1);
    });

    it('PubSubQueueAdapter skips acknowledge when ackOnFail is false', async () => {
      const requests = [];
      const httpTransport = vi.fn(async (url, opts) => {
        requests.push({ url, body: JSON.parse(opts.body) });
        return { statusCode: 200, data: '{}', json: {} };
      });

      const adapter = new PubSubQueueAdapter({
        projectId: 'proj',
        topic: 'jobs',
        subscription: 'jobs-sub',
        ackOnFail: false,
        httpTransport,
      });
      adapter.ackIds.set('p1', 'ack-1');

      const failed = await adapter.fail('p1', new Error('boom'));
      expect(failed.status).toBe('failed');
      expect(httpTransport).not.toHaveBeenCalled();
      expect(adapter.ackIds.has('p1')).toBe(false);

      // release() modifies ack deadline to 0
      adapter.ackIds.set('p2', 'ack-2');
      await adapter.release('p2');
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toContain(':modifyAckDeadline');
      expect(requests[0].body.ackDeadlineSeconds).toBe(0);
    });

    it('PubSubQueueAdapter acknowledges on fail by default (ackOnFail: true)', async () => {
      const httpTransport = vi.fn(async () => ({ statusCode: 200, data: '{}', json: {} }));
      const adapter = new PubSubQueueAdapter({
        projectId: 'proj',
        topic: 'jobs',
        subscription: 'jobs-sub',
        httpTransport,
      });
      adapter.ackIds.set('p1', 'ack-1');

      await adapter.fail('p1', new Error('boom'));
      expect(httpTransport).toHaveBeenCalledTimes(1);
      expect(httpTransport.mock.calls[0][0]).toContain(':acknowledge');
    });
  });

  describe('CronExpression positive & fractional timezone offsets', () => {
    it('handles positive offset Asia/Tokyo (UTC+9) without skipping early-morning hours', () => {
      const cron = new CronExpression('0 0 * * *', { timezone: 'Asia/Tokyo' });
      // 2025-01-01T15:00:00Z is 2025-01-02 00:00 JST; next run must be 2025-01-03 00:00 JST = 2025-01-02T15:00:00Z
      const next = cron.getNextDate(new Date('2025-01-01T15:00:00Z'));
      expect(next.toISOString()).toBe('2025-01-02T15:00:00.000Z');
      expect(cron.match(next)).toBe(true);

      const cron2am = new CronExpression('0 2 * * *', { timezone: 'Asia/Tokyo' });
      // 2025-01-01T18:00:00Z is 2025-01-02 03:00 JST -> next 02:00 JST is 2025-01-03 02:00 JST = 2025-01-02T17:00:00Z
      const next2am = cron2am.getNextDate(new Date('2025-01-01T18:00:00Z'));
      expect(next2am.toISOString()).toBe('2025-01-02T17:00:00.000Z');
      expect(cron2am.match(next2am)).toBe(true);
    });

    it('handles fractional offset Asia/Kolkata (UTC+5:30) accurately', () => {
      const cron = new CronExpression('0 9 * * *', { timezone: 'Asia/Kolkata' });
      // 2025-01-01T00:00:00Z is 05:30 IST -> 09:00 IST is 03:30 UTC
      const next = cron.getNextDate(new Date('2025-01-01T00:00:00Z'));
      expect(next.toISOString()).toBe('2025-01-01T03:30:00.000Z');
      expect(cron.match(next)).toBe(true);

      // Next day after 09:00 IST (03:30 UTC) -> 2025-01-02T03:30:00Z
      const nextDay = cron.getNextDate(next);
      expect(nextDay.toISOString()).toBe('2025-01-02T03:30:00.000Z');
    });

    it('handles 45-minute fractional offset Asia/Kathmandu (UTC+5:45) accurately', () => {
      const cron = new CronExpression('15 9 * * *', { timezone: 'Asia/Kathmandu' });
      // 09:15 NPT = 03:30 UTC
      const next = cron.getNextDate(new Date('2025-01-01T00:00:00Z'));
      expect(next.toISOString()).toBe('2025-01-01T03:30:00.000Z');
      expect(cron.match(next)).toBe(true);
    });
  });

  describe('RedisQueueAdapter atomic Lua claim, paginated ZRANGE, SSCAN clean, release', () => {
    function createMockRedis({ withEval = true, withSscan = true } = {}) {
      const kv = new Map();
      const zsets = new Map();
      const sets = new Map();
      const calls = [];

      const getZset = (k) => {
        if (!zsets.has(k)) zsets.set(k, new Map());
        return zsets.get(k);
      };
      const getSet = (k) => {
        if (!sets.has(k)) sets.set(k, new Set());
        return sets.get(k);
      };

      const client = {
        calls,
        set: vi.fn(async (k, v) => { kv.set(k, v); return 'OK'; }),
        get: vi.fn(async (k) => kv.get(k) ?? null),
        del: vi.fn(async (k) => { kv.delete(k); zsets.delete(k); sets.delete(k); return 1; }),
        zadd: vi.fn(async (k, score, member) => { getZset(k).set(String(member), Number(score)); return 1; }),
        zrem: vi.fn(async (k, member) => (getZset(k).delete(String(member)) ? 1 : 0)),
        zrange: vi.fn(async (k, start, stop) => {
          calls.push(['zrange', start, stop]);
          const arr = Array.from(getZset(k).entries())
            .sort((a, b) => a[1] - b[1])
            .map(([m]) => m);
          return arr.slice(start, stop + 1);
        }),
        zrangebyscore: vi.fn(async (k, min, max) => {
          return Array.from(getZset(k).entries())
            .filter(([, s]) => s >= min && s <= max)
            .sort((a, b) => a[1] - b[1])
            .map(([m]) => m);
        }),
        sadd: vi.fn(async (k, m) => { getSet(k).add(String(m)); return 1; }),
        srem: vi.fn(async (k, m) => (getSet(k).delete(String(m)) ? 1 : 0)),
        smembers: vi.fn(async (k) => {
          calls.push(['smembers', k]);
          return Array.from(getSet(k));
        }),
        zcard: vi.fn(async (k) => getZset(k).size),
        scard: vi.fn(async (k) => getSet(k).size),
      };

      if (withEval) {
        client.eval = vi.fn(async (script, numKeys, waitingKey, activeKey, jobKey, jobId, payload) => {
          calls.push(['eval', jobId]);
          const z = getZset(waitingKey);
          if (!z.delete(String(jobId))) return 0;
          getSet(activeKey).add(String(jobId));
          kv.set(jobKey, payload);
          return 1;
        });
      }

      if (withSscan) {
        client.sscan = vi.fn(async (k, cursor) => {
          calls.push(['sscan', k, cursor]);
          const all = Array.from(getSet(k));
          const idx = Number(cursor) || 0;
          const chunk = all.slice(idx, idx + 2);
          const next = idx + 2 < all.length ? String(idx + 2) : '0';
          return [next, chunk];
        });
      }

      return client;
    }

    it('uses atomic Lua eval in dequeue() and paginates ZRANGE beyond 50 unmatched jobs', async () => {
      const client = createMockRedis();
      const adapter = new RedisQueueAdapter({ client });

      // Enqueue 55 jobs of 'other' followed by 1 job of 'target'
      for (let i = 0; i < 55; i++) {
        await adapter.enqueue(new Job({ id: `other-${i}`, name: 'other', priority: 10 }));
      }
      await adapter.enqueue(new Job({ id: 'target-1', name: 'target', priority: 5 }));

      const claimed = await adapter.dequeue(['target']);
      expect(claimed).not.toBeNull();
      expect(claimed.id).toBe('target-1');
      expect(claimed.status).toBe('running');
      expect(claimed.attempts).toBe(1);

      // Should have used eval and paginated zrange (0..49 then 50..99)
      expect(client.eval).toHaveBeenCalledTimes(1);
      const zrangeCalls = client.calls.filter(([op]) => op === 'zrange');
      expect(zrangeCalls.length).toBeGreaterThanOrEqual(2);
      expect(zrangeCalls[0]).toEqual(['zrange', 0, 49]);
      expect(zrangeCalls[1]).toEqual(['zrange', 50, 99]);

      // release() puts job back without burning attempts
      const released = await adapter.release('target-1');
      expect(released.status).toBe('pending');
      expect(released.attempts).toBe(0);
    });

    it('uses SSCAN (not SMEMBERS) in clean() and respects limit', async () => {
      const client = createMockRedis();
      const adapter = new RedisQueueAdapter({ client });

      const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      for (let i = 0; i < 5; i++) {
        const job = new Job({ id: `old-${i}`, name: 'work', status: 'completed', updatedAt: oldDate });
        await client.set(`webspresso:queue:job:old-${i}`, JSON.stringify(job.toJSON()));
        await client.sadd('webspresso:queue:completed', `old-${i}`);
      }

      const deleted = await adapter.clean({ status: 'completed', days: 7, limit: 3 });
      expect(deleted).toBe(3);
      expect(client.sscan).toHaveBeenCalled();
      expect(client.smembers).not.toHaveBeenCalled();
    });
  });
});

describe('Wave 3 — WI-CORE-24: Memoize, Events, Resilience', () => {
  describe('memoize: circular-safe safeClone & async provider stampede protection', () => {
    it('safeClone handles circular references even when object contains non-cloneable functions', () => {
      const obj = { name: 'root', fn: () => 42 };
      obj.self = obj;
      obj.nested = [obj];

      const cloned = safeClone(obj);
      expect(cloned).not.toBe(obj);
      expect(cloned.name).toBe('root');
      expect(cloned.self).toBe(cloned);
      expect(cloned.nested[0]).toBe(cloned);
      expect(typeof cloned.fn).toBe('function');
    });

    it('deduplicates concurrent calls through async provider.get() inside inFlight (no cache stampede)', async () => {
      let getCalls = 0;
      let fnCalls = 0;
      const store = new Map();

      const asyncProvider = {
        get: vi.fn(async (k) => {
          getCalls++;
          await new Promise((r) => setTimeout(r, 15));
          return store.get(k);
        }),
        set: vi.fn(async (k, v) => {
          store.set(k, v);
        }),
      };

      const memoized = memoize(
        async (input) => {
          fnCalls++;
          await new Promise((r) => setTimeout(r, 15));
          return { computed: input.id };
        },
        { provider: asyncProvider, ttl: '1m' }
      );

      // Fire 10 concurrent calls on a cold cache
      const results = await Promise.all(
        Array.from({ length: 10 }, () => memoized({ id: 99 }))
      );

      expect(getCalls).toBe(1);
      expect(fnCalls).toBe(1);
      expect(results.every((r) => r.computed === 99)).toBe(true);
      // Verify mutation isolation via cloning
      results[0].computed = -1;
      expect(results[1].computed).toBe(99);
    });
  });

  describe('EventDispatcher: async rejection catching, bridgeOrm transaction commit, id-based unsubscribe', () => {
    it('catches async listener rejections in sync emit() and routes to error listener', async () => {
      const dispatcher = new EventDispatcher();
      const caughtErrors = [];

      dispatcher.on('error', (err) => {
        caughtErrors.push(err);
      });

      dispatcher.on('order.paid', async () => {
        throw new Error('async listener boom');
      });

      dispatcher.emit('order.paid', { id: 1 });
      await new Promise((r) => setTimeout(r, 10));

      expect(caughtErrors).toHaveLength(1);
      expect(caughtErrors[0].message).toBe('async listener boom');
    });

    it('removes only the specific listener id on unsubscribe when same handler is registered twice', () => {
      const dispatcher = new EventDispatcher();
      let count = 0;
      const sharedHandler = () => { count++; };

      const unsub1 = dispatcher.on('ping', sharedHandler);
      const unsub2 = dispatcher.on('ping', sharedHandler);

      dispatcher.emit('ping');
      expect(count).toBe(2);

      // Unsubscribing first registration should leave the second active
      unsub1();
      dispatcher.emit('ping');
      expect(count).toBe(3);

      unsub2();
      dispatcher.emit('ping');
      expect(count).toBe(3);
    });

    it('defers bridgeOrm emissions via onTransactionCommit() and suppresses them on rollback', async () => {
      const dispatcher = new EventDispatcher();
      const handlers = new Map();
      const fakeModelEvents = {
        on(pattern, fn) {
          handlers.set(pattern, fn);
          return () => handlers.delete(pattern);
        },
        trigger(pattern, record, ctx) {
          const fn = handlers.get(pattern);
          if (fn) fn(record, ctx);
        },
      };
      const received = [];

      dispatcher.on('model:created', (record) => received.push(record));
      const detach = dispatcher.bridgeOrm(fakeModelEvents);

      const fakeKnex = {
        transaction: async (fn) => {
          const fakeTrx = { isTrx: true };
          return await fn(fakeTrx);
        },
      };

      // 1. Inside committed ambient transaction: deferred until commit
      await runTransaction(fakeKnex, async () => {
        fakeModelEvents.trigger('*.afterCreate', { id: 1 }, { model: 'User', trx: fakeKnex });
        // Not emitted yet before commit!
        expect(received).toHaveLength(0);
      });
      // After commit, deferred event has fired
      expect(received).toEqual([{ id: 1 }]);

      // 2. Inside rolled-back ambient transaction: never emitted
      await expect(
        runTransaction(fakeKnex, async () => {
          fakeModelEvents.trigger('*.afterCreate', { id: 2 }, { model: 'User', trx: fakeKnex });
          expect(received).toEqual([{ id: 1 }]);
          throw new Error('rollback!');
        })
      ).rejects.toThrow('rollback!');
      expect(received).toEqual([{ id: 1 }]);

      // 3. Outside transaction: emits immediately
      fakeModelEvents.trigger('*.afterCreate', { id: 3 }, { model: 'User' });
      expect(received).toEqual([{ id: 1 }, { id: 3 }]);

      detach();
    });
  });

  describe('Resilience: isTransientError default false, O(1) _samples, _halfOpenInFlight reset', () => {
    it('isTransientError returns false for programming errors and unknown generic errors', () => {
      expect(isTransientError(new TypeError('cannot read property'))).toBe(false);
      expect(isTransientError(new ReferenceError('x is not defined'))).toBe(false);
      expect(isTransientError(new SyntaxError('unexpected token'))).toBe(false);
      expect(isTransientError(new RangeError('out of range'))).toBe(false);
      expect(isTransientError(new Error('domain validation failed'))).toBe(false);

      // Transient errors still return true
      const netErr = new Error('reset');
      netErr.code = 'ECONNRESET';
      expect(isTransientError(netErr)).toBe(true);
      expect(isTransientError({ status: 429 })).toBe(true);
      expect(isTransientError({ status: 503 })).toBe(true);
      expect(isTransientError({ status: 400 })).toBe(false);
      expect(isTransientError(new Error('Request timed out'))).toBe(true);
    });

    it('retry() does not retry TypeError by default', async () => {
      let attempts = 0;
      await expect(
        retry(async () => {
          attempts++;
          throw new TypeError('bug in handler');
        }, { retries: 3, delay: 1 })
      ).rejects.toThrow(TypeError);
      expect(attempts).toBe(1);
    });

    it('CircuitBreaker uses head pointer for rolling window samples and resets _halfOpenInFlight on state transitions/reset', async () => {
      const breaker = new CircuitBreaker({
        name: 'test-breaker',
        failureThreshold: 100,
        rollingWindowMs: 30,
        resetTimeout: 20,
        successThreshold: 2,
        halfOpenMaxCalls: 1,
      });

      // Record samples and verify head pointer advances without O(N) slice on small prunes
      for (let i = 0; i < 10; i++) {
        breaker.recordSuccess();
      }
      expect(breaker._samplesHead).toBe(0);
      await new Promise((r) => setTimeout(r, 40));
      breaker.recordFailure();
      expect(breaker.getFailureRate()).toBe(1);

      // Verify _halfOpenInFlight resets on manual transition & reset()
      breaker.halfOpen();
      let releaseTrial;
      const trialGate = new Promise((r) => { releaseTrial = r; });
      const trialPromise = breaker.execute(async () => {
        await trialGate;
        return 'ok';
      });
      expect(breaker._halfOpenInFlight).toBe(1);

      // Force reset while trial call is in flight -> _halfOpenInFlight must reset to 0
      breaker.reset();
      expect(breaker._halfOpenInFlight).toBe(0);
      expect(breaker._samplesHead).toBe(0);

      // Transition back to HALF_OPEN and start a new trial call
      breaker.halfOpen();
      let releaseTrial2;
      const trialGate2 = new Promise((r) => { releaseTrial2 = r; });
      const trialPromise2 = breaker.execute(async () => {
        await trialGate2;
        return 'ok2';
      });
      expect(breaker._halfOpenInFlight).toBe(1);

      // Stale trial from earlier epoch finishes — must NOT decrement new epoch's _halfOpenInFlight!
      releaseTrial();
      await trialPromise;
      expect(breaker._halfOpenInFlight).toBe(1);

      releaseTrial2();
      await trialPromise2;
      expect(breaker._halfOpenInFlight).toBe(0);
    });
  });
});

describe('Wave 3 — WI-CORE-25: Flags, Plugin Manager, CDN & LRU Cache', () => {
  describe('Flags evaluator & FeatureFlagManager.guard()', () => {
    it('resolves variants for targeted users/roles and returns enabled: false when all variant weights are zero', () => {
      const def = {
        users: ['u-1'],
        variants: [
          { name: 'control', weight: 50 },
          { name: 'treatment', weight: 50 },
        ],
      };

      const res = evaluateFlag('checkout-ab', def, { user: { id: 'u-1' } });
      expect(res.enabled).toBe(true);
      expect(res.reason).toBe('targeted_user');
      expect(['control', 'treatment']).toContain(res.variant);

      const zeroWeights = {
        variants: [
          { name: 'a', weight: 0 },
          { name: 'b', weight: 0 },
        ],
      };
      const zeroRes = evaluateFlag('zero-ab', zeroWeights, { user: { id: 'u-1' } });
      expect(zeroRes.enabled).toBe(false);
      expect(zeroRes.variant).toBeNull();
      expect(zeroRes.reason).toBe('zero_variant_weights');

      const zeroTargeted = {
        users: ['u-1'],
        variants: [{ name: 'a', weight: 0 }],
      };
      const zeroTargetRes = evaluateFlag('zero-targeted', zeroTargeted, { user: { id: 'u-1' } });
      expect(zeroTargetRes.enabled).toBe(false);
      expect(zeroTargetRes.variant).toBeNull();
    });

    it('guard() uses buildContext(req) even when middleware() has not run', () => {
      const manager = new FeatureFlagManager({
        flags: {
          'beta-api': { users: ['auth-user-42'] },
        },
      });

      const guardMw = manager.guard('beta-api');
      const next = vi.fn();
      const status = vi.fn(() => ({ json: vi.fn() }));
      const req = {
        auth: { user: () => ({ id: 'auth-user-42' }) },
        headers: {},
        socket: { remoteAddress: '127.0.0.1' },
      };

      guardMw(req, { status }, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(status).not.toHaveBeenCalled();
    });
  });

  describe('PluginManager: semver.satisfies invalid ranges & registerSync double disposer', () => {
    it('semver.satisfies returns false safely on invalid/malformed ranges without crashing or false-positive', () => {
      expect(semver.satisfies('1.2.3', '>=invalid')).toBe(false);
      expect(semver.satisfies('1.2.3', '<=invalid')).toBe(false);
      expect(semver.satisfies('1.2.3', '>bad')).toBe(false);
      expect(semver.satisfies('1.2.3', '<bad')).toBe(false);
      expect(semver.satisfies('1.2.3', '^bad')).toBe(false);
      expect(semver.satisfies('1.2.3', '~bad')).toBe(false);
      expect(semver.satisfies('1.2.3', 'not-a-version')).toBe(false);
      expect(semver.satisfies('1.2.3', 12345)).toBe(false);
      expect(semver.satisfies(12345, '^1.0.0')).toBe(false);

      // Valid ranges continue working
      expect(semver.satisfies('1.2.3', '>=1.0.0')).toBe(true);
      expect(semver.satisfies('1.2.3', '^1.2.0')).toBe(true);
      expect(semver.satisfies('1.2.3', '~1.2.0')).toBe(true);
      expect(semver.satisfies('1.2.3', '1.2.3')).toBe(true);
      expect(semver.satisfies('1.2.3', '*')).toBe(true);
    });

    it('registerSync does not double-register disposers when async register() returns a disposer and plugin also defines dispose()', async () => {
      const pm = new PluginManager();
      const customDisposer = vi.fn();
      const fallbackDispose = vi.fn();

      const plugin = {
        name: 'async-disposer-plugin',
        register: async () => {
          await new Promise((r) => setTimeout(r, 5));
          return customDisposer;
        },
        dispose: fallbackDispose,
      };

      pm.registerSync([plugin], { app: {}, nunjucksEnv: null, options: {} });
      await Promise.all(pm.pendingAsyncOperations);

      const pluginDisposers = pm.disposers.filter((d) => d.name === 'async-disposer-plugin');
      expect(pluginDisposers).toHaveLength(1);
      expect(pluginDisposers[0].fn).toBe(customDisposer);
    });
  });

  describe('CDN Cache & LRU Cache', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
      global.fetch = originalFetch;
    });

    it('buildCdnCacheHeaders preserves large numeric seconds without >100000 heuristic', () => {
      const headers = buildCdnCacheHeaders({
        maxAge: 31536000,
        sMaxAge: 604800,
        immutable: true,
      });
      expect(headers['Cache-Control']).toBe('public, max-age=31536000, s-maxage=604800, immutable');
    });

    it('CdnPurgeClient passes AbortSignal timeout to fetch and aborts slow requests', async () => {
      global.fetch = vi.fn((url, init) => {
        return new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(init.signal.reason || new Error('Aborted'));
          });
        });
      });

      const client = new CdnPurgeClient({
        provider: 'cloudflare',
        zoneId: 'zone-1',
        apiToken: 'tok-1',
        timeoutMs: 25,
      });

      await expect(client.purgeTags(['post:1'])).rejects.toThrow(/timed out|Aborted/i);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(global.fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    });

    it('LruCache.keys() filters expired entries and includes key byte length in memory budget', async () => {
      const cache = new LruCache({ maxBytes: 200 });
      cache.set('short', 'v', { ttlMs: 20 });
      cache.set('alive', 'v', { ttlMs: 5000 });

      expect(Array.from(cache.keys())).toEqual(['short', 'alive']);

      await new Promise((r) => setTimeout(r, 35));
      expect(Array.from(cache.keys())).toEqual(['alive']);

      // Key byte length is accounted for in currentBytes
      const longKey = 'k'.repeat(150);
      const byteCache = new LruCache({ maxBytes: 100 });
      byteCache.set(longKey, 'x');
      // 150-byte key + value exceeds maxBytes (100), so it must not be stored
      expect(byteCache.size).toBe(0);
      expect(byteCache.currentBytes).toBe(0);
    });
  });
});
