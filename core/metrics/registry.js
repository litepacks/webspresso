/**
 * Webspresso Prometheus-Compatible Metrics Registry
 * Zero-dependency: In-memory counter, gauge, and histogram metrics with standard Prometheus exposition format.
 *
 * @module core/metrics/registry
 */

'use strict';

const DEFAULT_MAX_SERIES = 2000;
const OVERFLOW_LABELS = Object.freeze({ __overflow__: 'true' });

/**
 * Normalize maxSeries cardinality limit
 * @param {number} [maxSeries]
 * @returns {number}
 */
function normalizeMaxSeries(maxSeries) {
  if (typeof maxSeries === 'number' && Number.isFinite(maxSeries) && maxSeries > 0) {
    return Math.floor(maxSeries);
  }
  return DEFAULT_MAX_SERIES;
}

/**
 * Format numeric metric value according to Prometheus text exposition specification
 * (NaN -> "NaN", +Infinity -> "+Inf", -Infinity -> "-Inf")
 * @param {number} value
 * @returns {string}
 */
function formatPrometheusValue(value) {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  return String(value);
}

/**
 * Format label object into Prometheus label string
 * e.g. { method: 'GET', status: '200' } -> '{method="GET",status="200"}'
 * @param {Record<string, string|number>} labels
 * @returns {string}
 */
function formatLabels(labels) {
  if (!labels || Object.keys(labels).length === 0) return '';
  const parts = Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`);
  return `{${parts.join(',')}}`;
}

/**
 * Create a collision-free cache key for labels using length-prefixed serialization.
 * Unambiguously distinguishes values containing '=', ',', ';', ':', quotes, or newlines.
 * @param {Record<string, string|number>} labels
 * @returns {string}
 */
const EMPTY_LABELS = Object.freeze({});

function labelsKey(labels) {
  if (!labels || labels === EMPTY_LABELS) return '';
  const keys = Object.keys(labels);
  const len = keys.length;
  if (len === 0) return '';
  if (len === 1) {
    const k = keys[0];
    const v = String(labels[k]);
    return `${k.length}:${k}=${v.length}:${v}`;
  }
  if (len === 2) {
    const a = keys[0];
    const b = keys[1];
    if (a <= b) {
      const va = String(labels[a]);
      const vb = String(labels[b]);
      return `${a.length}:${a}=${va.length}:${va};${b.length}:${b}=${vb.length}:${vb}`;
    }
    const va = String(labels[b]);
    const vb = String(labels[a]);
    return `${b.length}:${b}=${va.length}:${va};${a.length}:${a}=${vb.length}:${vb}`;
  }
  if (len === 3) {
    // 3-key inline sort avoids Array.prototype.sort() on HTTP metrics { method, route, status }
    let k0 = keys[0], k1 = keys[1], k2 = keys[2];
    if (k0 > k1) { const t = k0; k0 = k1; k1 = t; }
    if (k1 > k2) { const t = k1; k1 = k2; k2 = t; }
    if (k0 > k1) { const t = k0; k0 = k1; k1 = t; }
    const v0 = String(labels[k0]);
    const v1 = String(labels[k1]);
    const v2 = String(labels[k2]);
    return `${k0.length}:${k0}=${v0.length}:${v0};${k1.length}:${k1}=${v1.length}:${v1};${k2.length}:${k2}=${v2.length}:${v2}`;
  }
  keys.sort();
  let k = keys[0];
  let v = String(labels[k]);
  let out = `${k.length}:${k}=${v.length}:${v}`;
  for (let i = 1; i < len; i++) {
    k = keys[i];
    v = String(labels[k]);
    out += `;${k.length}:${k}=${v.length}:${v}`;
  }
  return out;
}

const OVERFLOW_KEY = labelsKey(OVERFLOW_LABELS);

class Counter {
  constructor(name, help = '', options = {}) {
    this.name = name;
    this.help = help;
    this.type = 'counter';
    this.maxSeries = normalizeMaxSeries(options && options.maxSeries);
    this.values = new Map(); // labelKey -> { labels, value }
  }

  inc(labelsOrValue = 1, maybeValue = 1) {
    let labels = EMPTY_LABELS;
    let val = 1;

    if (typeof labelsOrValue === 'object' && labelsOrValue !== null) {
      labels = labelsOrValue;
      val = typeof maybeValue === 'number' ? maybeValue : 1;
    } else if (typeof labelsOrValue === 'number') {
      val = labelsOrValue;
    }

    if (!Number.isFinite(val) || val < 0) return; // Counters only go up by finite amounts

    const key = labels === EMPTY_LABELS ? '' : labelsKey(labels);
    const existing = this.values.get(key);
    if (existing) {
      existing.value += val;
    } else if (this.values.size < this.maxSeries) {
      this.values.set(key, { labels, value: val });
    } else {
      const overflow = this.values.get(OVERFLOW_KEY);
      if (overflow) {
        overflow.value += val;
      } else {
        this.values.set(OVERFLOW_KEY, { labels: OVERFLOW_LABELS, value: val });
      }
    }
  }

  incPrekeyed(key, buildLabels, val = 1) {
    const existing = this.values.get(key);
    if (existing) {
      existing.value += val;
    } else if (this.values.size < this.maxSeries) {
      this.values.set(key, { labels: buildLabels(), value: val });
    } else {
      const overflow = this.values.get(OVERFLOW_KEY);
      if (overflow) {
        overflow.value += val;
      } else {
        this.values.set(OVERFLOW_KEY, { labels: OVERFLOW_LABELS, value: val });
      }
    }
  }

  get(labels = {}) {
    const item = this.values.get(labelsKey(labels));
    return item ? item.value : 0;
  }

  reset() {
    this.values.clear();
  }

  toPrometheus() {
    const lines = [];
    if (this.help) lines.push(`# HELP ${this.name} ${this.help}`);
    lines.push(`# TYPE ${this.name} counter`);

    if (this.values.size === 0) {
      lines.push(`${this.name} 0`);
    } else {
      for (const { labels, value } of this.values.values()) {
        lines.push(`${this.name}${formatLabels(labels)} ${formatPrometheusValue(value)}`);
      }
    }
    return lines.join('\n');
  }
}

class Gauge {
  constructor(name, help = '', options = {}) {
    this.name = name;
    this.help = help;
    this.type = 'gauge';
    this.maxSeries = normalizeMaxSeries(options && options.maxSeries);
    this.values = new Map();
  }

  set(labelsOrValue, maybeValue) {
    let labels = EMPTY_LABELS;
    let val = 0;

    if (typeof labelsOrValue === 'object' && labelsOrValue !== null) {
      labels = labelsOrValue;
      val = typeof maybeValue === 'number' ? maybeValue : 0;
    } else if (typeof labelsOrValue === 'number') {
      val = labelsOrValue;
    }

    const key = labels === EMPTY_LABELS ? '' : labelsKey(labels);
    if (this.values.has(key) || this.values.size < this.maxSeries) {
      this.values.set(key, { labels, value: val });
    } else {
      this.values.set(OVERFLOW_KEY, { labels: OVERFLOW_LABELS, value: val });
    }
  }

  inc(labelsOrValue = 1, maybeValue = 1) {
    let labels = EMPTY_LABELS;
    let val = 1;
    if (typeof labelsOrValue === 'object' && labelsOrValue !== null) {
      labels = labelsOrValue;
      val = typeof maybeValue === 'number' ? maybeValue : 1;
    } else if (typeof labelsOrValue === 'number') {
      val = labelsOrValue;
    }
    const key = labels === EMPTY_LABELS ? '' : labelsKey(labels);
    const existing = this.values.get(key);
    if (existing) {
      existing.value += val;
    } else if (this.values.size < this.maxSeries) {
      this.values.set(key, { labels, value: val });
    } else {
      const overflow = this.values.get(OVERFLOW_KEY);
      if (overflow) {
        overflow.value += val;
      } else {
        this.values.set(OVERFLOW_KEY, { labels: OVERFLOW_LABELS, value: val });
      }
    }
  }

  dec(labelsOrValue = 1, maybeValue = 1) {
    let labels = EMPTY_LABELS;
    let val = 1;
    if (typeof labelsOrValue === 'object' && labelsOrValue !== null) {
      labels = labelsOrValue;
      val = typeof maybeValue === 'number' ? maybeValue : 1;
    } else if (typeof labelsOrValue === 'number') {
      val = labelsOrValue;
    }
    const key = labels === EMPTY_LABELS ? '' : labelsKey(labels);
    const existing = this.values.get(key);
    if (existing) {
      existing.value -= val;
    } else if (this.values.size < this.maxSeries) {
      this.values.set(key, { labels, value: -val });
    } else {
      const overflow = this.values.get(OVERFLOW_KEY);
      if (overflow) {
        overflow.value -= val;
      } else {
        this.values.set(OVERFLOW_KEY, { labels: OVERFLOW_LABELS, value: -val });
      }
    }
  }

  incPrekeyed(key, buildLabels, val = 1) {
    const existing = this.values.get(key);
    if (existing) {
      existing.value += val;
    } else if (this.values.size < this.maxSeries) {
      this.values.set(key, { labels: buildLabels(), value: val });
    } else {
      const overflow = this.values.get(OVERFLOW_KEY);
      if (overflow) {
        overflow.value += val;
      } else {
        this.values.set(OVERFLOW_KEY, { labels: OVERFLOW_LABELS, value: val });
      }
    }
  }

  get(labels = {}) {
    const item = this.values.get(labelsKey(labels));
    return item ? item.value : 0;
  }

  reset() {
    this.values.clear();
  }

  toPrometheus() {
    const lines = [];
    if (this.help) lines.push(`# HELP ${this.name} ${this.help}`);
    lines.push(`# TYPE ${this.name} gauge`);

    if (this.values.size === 0) {
      lines.push(`${this.name} 0`);
    } else {
      for (const { labels, value } of this.values.values()) {
        lines.push(`${this.name}${formatLabels(labels)} ${formatPrometheusValue(value)}`);
      }
    }
    return lines.join('\n');
  }
}

class Histogram {
  /**
   * @param {string} name
   * @param {string} help
   * @param {number[]} [buckets]
   * @param {Object} [options]
   */
  constructor(name, help = '', buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10], options = {}) {
    this.name = name;
    this.help = help;
    this.type = 'histogram';
    this.maxSeries = normalizeMaxSeries(options && options.maxSeries);
    this.buckets = [...buckets].sort((a, b) => a - b);
    this.series = new Map(); // labelKey -> { labels, sum, count, bucketCounts }
  }

  observe(labelsOrValue, maybeValue) {
    let labels = {};
    let val = 0;

    if (typeof labelsOrValue === 'object' && labelsOrValue !== null) {
      labels = labelsOrValue;
      val = typeof maybeValue === 'number' ? maybeValue : 0;
    } else if (typeof labelsOrValue === 'number') {
      val = labelsOrValue;
    }

    if (Number.isNaN(val)) return;

    const key = labelsKey(labels);
    let s = this.series.get(key);
    if (!s) {
      if (this.series.size < this.maxSeries) {
        s = {
          labels,
          sum: 0,
          count: 0,
          bucketCounts: new Array(this.buckets.length).fill(0),
        };
        this.series.set(key, s);
      } else {
        s = this.series.get(OVERFLOW_KEY);
        if (!s) {
          s = {
            labels: OVERFLOW_LABELS,
            sum: 0,
            count: 0,
            bucketCounts: new Array(this.buckets.length).fill(0),
          };
          this.series.set(OVERFLOW_KEY, s);
        }
      }
    }

    s.sum += val;
    s.count += 1;

    for (let i = 0; i < this.buckets.length; i++) {
      if (val <= this.buckets[i]) {
        s.bucketCounts[i] += 1;
      }
    }
  }

  observePrekeyed(key, buildLabels, val) {
    if (Number.isNaN(val)) return;
    let s = this.series.get(key);
    if (!s) {
      if (this.series.size < this.maxSeries) {
        s = {
          labels: buildLabels(),
          sum: 0,
          count: 0,
          bucketCounts: new Array(this.buckets.length).fill(0),
        };
        this.series.set(key, s);
      } else {
        s = this.series.get(OVERFLOW_KEY);
        if (!s) {
          s = {
            labels: OVERFLOW_LABELS,
            sum: 0,
            count: 0,
            bucketCounts: new Array(this.buckets.length).fill(0),
          };
          this.series.set(OVERFLOW_KEY, s);
        }
      }
    }
    s.sum += val;
    s.count += 1;
    const buckets = this.buckets;
    const counts = s.bucketCounts;
    for (let i = 0; i < buckets.length; i++) {
      if (val <= buckets[i]) {
        counts[i] += 1;
      }
    }
  }

  reset() {
    this.series.clear();
  }

  toPrometheus() {
    const lines = [];
    if (this.help) lines.push(`# HELP ${this.name} ${this.help}`);
    lines.push(`# TYPE ${this.name} histogram`);

    if (this.series.size === 0) {
      lines.push(`${this.name}_count 0`);
      lines.push(`${this.name}_sum 0`);
    } else {
      for (const { labels, sum, count, bucketCounts } of this.series.values()) {
        for (let i = 0; i < this.buckets.length; i++) {
          const bLabels = { ...labels, le: this.buckets[i] };
          lines.push(`${this.name}_bucket${formatLabels(bLabels)} ${formatPrometheusValue(bucketCounts[i])}`);
        }
        const infLabels = { ...labels, le: '+Inf' };
        lines.push(`${this.name}_bucket${formatLabels(infLabels)} ${formatPrometheusValue(count)}`);
        lines.push(`${this.name}_sum${formatLabels(labels)} ${formatPrometheusValue(sum)}`);
        lines.push(`${this.name}_count${formatLabels(labels)} ${formatPrometheusValue(count)}`);
      }
    }
    return lines.join('\n');
  }
}

class MetricsRegistry {
  constructor(options = {}) {
    this.maxSeries = normalizeMaxSeries(options && options.maxSeries);
    this.metrics = new Map(); // name -> Metric
  }

  /**
   * Register or get Counter
   * @param {string} name
   * @param {string} [help]
   * @param {Object} [options]
   * @returns {Counter}
   */
  counter(name, help = '', options = {}) {
    if (!this.metrics.has(name)) {
      this.metrics.set(name, new Counter(name, help, { maxSeries: this.maxSeries, ...options }));
    }
    return this.metrics.get(name);
  }

  /**
   * Register or get Gauge
   * @param {string} name
   * @param {string} [help]
   * @param {Object} [options]
   * @returns {Gauge}
   */
  gauge(name, help = '', options = {}) {
    if (!this.metrics.has(name)) {
      this.metrics.set(name, new Gauge(name, help, { maxSeries: this.maxSeries, ...options }));
    }
    return this.metrics.get(name);
  }

  /**
   * Register or get Histogram
   * @param {string} name
   * @param {string} [help]
   * @param {number[]} [buckets]
   * @param {Object} [options]
   * @returns {Histogram}
   */
  histogram(name, help = '', buckets, options = {}) {
    if (!this.metrics.has(name)) {
      this.metrics.set(name, new Histogram(name, help, buckets, { maxSeries: this.maxSeries, ...options }));
    }
    return this.metrics.get(name);
  }

  /**
   * Invalidate/remove a metric
   * @param {string} name
   */
  remove(name) {
    this.metrics.delete(name);
  }

  /**
   * Clear all metric series
   */
  reset() {
    for (const metric of this.metrics.values()) {
      metric.reset();
    }
  }

  /**
   * Format all registered metrics in standard Prometheus exposition format
   * @returns {string}
   */
  formatPrometheus() {
    const blocks = [];
    for (const metric of this.metrics.values()) {
      blocks.push(metric.toPrometheus());
    }
    return blocks.join('\n\n') + '\n';
  }

  /**
   * Format metrics as JSON structure
   * @returns {Record<string, any>}
   */
  formatJson() {
    const result = {};
    for (const [name, metric] of this.metrics.entries()) {
      if (metric.type === 'histogram') {
        const seriesData = [];
        for (const s of metric.series.values()) {
          seriesData.push({
            labels: s.labels,
            sum: s.sum,
            count: s.count,
            buckets: metric.buckets.map((le, i) => ({ le, count: s.bucketCounts[i] })),
          });
        }
        result[name] = { type: 'histogram', help: metric.help, series: seriesData };
      } else {
        const seriesData = [];
        for (const item of metric.values.values()) {
          seriesData.push({ labels: item.labels, value: item.value });
        }
        result[name] = { type: metric.type, help: metric.help, series: seriesData };
      }
    }
    return result;
  }
}

function createMetricsRegistry(options = {}) {
  return new MetricsRegistry(options);
}

module.exports = {
  MetricsRegistry,
  createMetricsRegistry,
  Counter,
  Gauge,
  Histogram,
  formatLabels,
  labelsKey,
  formatPrometheusValue,
  DEFAULT_MAX_SERIES,
  OVERFLOW_LABELS,
};
