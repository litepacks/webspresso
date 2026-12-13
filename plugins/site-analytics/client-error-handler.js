/**
 * Client Error Report Handler
 * Receives error reports from browser and stores in DB
 * @module plugins/site-analytics/client-error-handler
 */

const { formatDbError } = require('./tracking');

const DEFAULT_TABLE = 'analytics_client_errors';

/**
 * Create the client errors table
 */
async function ensureErrorsTable(knex, tableName = DEFAULT_TABLE) {
  const exists = await knex.schema.hasTable(tableName);
  if (!exists) {
    await knex.schema.createTable(tableName, (table) => {
      table.bigIncrements('id').primary();
      table.string('error_type', 50).index(); // 'error' | 'unhandledrejection'
      table.string('message', 500).index();
      table.text('stack');
      table.string('path', 500).index();
      table.string('referrer', 500);
      table.text('user_agent');
      table.string('source', 500); // script url
      table.integer('line');
      table.integer('column');
      table.timestamp('created_at').defaultTo(knex.fn.now()).index();
    });
  }
}

/**
 * Create error report handler
 * @param {Object} options
 * @param {Object} options.knex - Knex instance
 * @param {string} [options.tableName='analytics_client_errors']
 */
function createErrorReportHandler(options) {
  const {
    knex,
    tableName = DEFAULT_TABLE,
    maxReportsPerMinute = 30,
    rateLimitWindowMs = 60000,
    maxTrackedIps = 10000,
  } = options;
  let tableReadyPromise = null;
  const ipBuckets = new Map();

  function isRateLimited(req) {
    if (!maxReportsPerMinute || maxReportsPerMinute <= 0) return false;
    const ip = req.ip || req.socket?.remoteAddress || '127.0.0.1';
    const now = Date.now();
    const cutoff = now - rateLimitWindowMs;
    let timestamps = ipBuckets.get(ip);
    if (!timestamps) {
      if (ipBuckets.size >= maxTrackedIps) {
        const oldestKey = ipBuckets.keys().next().value;
        if (oldestKey !== undefined) ipBuckets.delete(oldestKey);
      }
      timestamps = [];
      ipBuckets.set(ip, timestamps);
    }
    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift();
    }
    if (timestamps.length >= maxReportsPerMinute) {
      return true;
    }
    timestamps.push(now);
    return false;
  }

  return async function errorReportHandler(req, res) {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    if (req.headers && req.headers['sec-fetch-site'] === 'cross-site') {
      return res.status(403).json({ error: 'Cross-site error reports are forbidden' });
    }

    if (isRateLimited(req)) {
      return res.status(429).json({ error: 'Too many error reports' });
    }

    try {
      if (!tableReadyPromise) {
        tableReadyPromise = ensureErrorsTable(knex, tableName).catch((err) => {
          tableReadyPromise = null;
          throw err;
        });
      }
      await tableReadyPromise;

      const body = req.body || {};
      const { type, message, stack, path, referrer, userAgent, source, line, column } = body;

      if (!message && !stack) {
        return res.status(400).json({ error: 'message or stack required' });
      }

      const parsedLine = line != null ? parseInt(line, 10) : null;
      const parsedColumn = column != null ? parseInt(column, 10) : null;
      await knex(tableName).insert({
        error_type: String(type || 'error').slice(0, 50),
        message: String(message || '').slice(0, 500),
        stack: stack ? String(stack).slice(0, 5000) : null,
        path: path ? String(path).slice(0, 500) : null,
        referrer: referrer ? String(referrer).slice(0, 500) : null,
        user_agent: userAgent ? String(userAgent).slice(0, 1000) : null,
        source: source ? String(source).slice(0, 500) : null,
        line: Number.isFinite(parsedLine) ? parsedLine : null,
        column: Number.isFinite(parsedColumn) ? parsedColumn : null,
        created_at: knex.fn.now(),
      });

      res.status(202).json({ ok: true });
    } catch (e) {
      console.error('[site-analytics] Client error report failed:', formatDbError(e));
      res.status(500).json({ error: 'Report failed' });
    }
  };
}

module.exports = {
  createErrorReportHandler,
  ensureErrorsTable,
  DEFAULT_TABLE,
};
