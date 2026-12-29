/**
 * Trace Context Extraction & Parsing for Distributed Cloud Tracing
 * Supports GCP Cloud Trace (x-cloud-trace-context), AWS X-Ray (x-amzn-trace-id), W3C (traceparent), and x-request-id
 * @module core/logger/trace
 */

'use strict';

const crypto = require('crypto');

const ALL_ZERO_TRACE_ID = '00000000000000000000000000000000';
const ALL_ZERO_SPAN_ID = '0000000000000000';
const W3C_TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.*)?$/;
const HEX_TRACE_ID_RE = /^[0-9a-f]{1,32}$/;
const HEX_SPAN_ID_RE = /^[0-9a-f]{1,16}$/;

/**
 * Generate 32 lowercase hex characters (non-zero) for W3C trace-id
 * @returns {string}
 */
function randomW3cTraceId() {
  let hex = crypto.randomUUID().replace(/-/g, '').toLowerCase();
  while (hex === ALL_ZERO_TRACE_ID) {
    hex = crypto.randomUUID().replace(/-/g, '').toLowerCase();
  }
  return hex;
}

/**
 * Generate 16 lowercase hex characters (non-zero) for W3C parent-id / span-id
 * @returns {string}
 */
function randomW3cSpanId() {
  let hex = crypto.randomUUID().replace(/-/g, '').slice(0, 16).toLowerCase();
  while (hex === ALL_ZERO_SPAN_ID) {
    hex = crypto.randomUUID().replace(/-/g, '').slice(0, 16).toLowerCase();
  }
  return hex;
}

/**
 * @typedef {Object} TraceContext
 * @property {string} traceId
 * @property {string|null} [spanId]
 * @property {boolean} sampled
 * @property {string|null} [raw]
 * @property {string} [platform]
 */

/**
 * Parse GCP x-cloud-trace-context header
 * Format: TRACE_ID[/SPAN_ID][;o=TRACE_TRUE]
 * @param {string} header
 * @returns {TraceContext|null}
 */
function parseGcpTraceContext(header) {
  if (!header || typeof header !== 'string') return null;

  const match = header.match(/^([a-f0-9]+)(?:\/([^;]+))?(?:;o=([01]))?$/i);
  if (!match) return null;

  return {
    traceId: match[1],
    spanId: match[2] || null,
    sampled: match[3] === '1',
    raw: header,
    platform: 'gcp',
  };
}

/**
 * Parse AWS X-Ray x-amzn-trace-id header
 * Format: Root=1-5759e988-bd862e3fe1be46a994272793;Parent=53995cbe3140f4fb;Sampled=1
 * @param {string} header
 * @returns {TraceContext|null}
 */
function parseAwsTraceContext(header) {
  if (!header || typeof header !== 'string') return null;

  const parts = {};
  for (const segment of header.split(';')) {
    const eq = segment.indexOf('=');
    if (eq > 0) {
      parts[segment.slice(0, eq).trim()] = segment.slice(eq + 1).trim();
    }
  }

  const traceId = parts['Root'] || parts['Self'] || null;
  if (!traceId) return null;

  return {
    traceId,
    spanId: parts['Parent'] || null,
    sampled: parts['Sampled'] === '1',
    raw: header,
    platform: 'aws',
  };
}

/**
 * Parse W3C traceparent header strictly per W3C Trace Context spec
 * Format: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
 * Rules:
 * - Lowercase hex only ([0-9a-f])
 * - Version 'ff' is invalid; version '00' must have exact 4 fields (length 55)
 * - trace-id (32 hex) and parent-id (16 hex) must NOT be all zeros
 * - trace-flags bit 0 determines sampled
 * @param {string} header
 * @returns {TraceContext|null}
 */
function parseW3cTraceparent(header) {
  if (!header || typeof header !== 'string') return null;

  const trimmed = header.trim();
  const match = trimmed.match(W3C_TRACEPARENT_RE);
  if (!match) return null;

  const version = match[1];
  const traceId = match[2];
  const spanId = match[3];
  const flagsHex = match[4];

  if (version === 'ff') return null;
  if (version === '00' && trimmed.length !== 55) return null;
  if (traceId === ALL_ZERO_TRACE_ID || spanId === ALL_ZERO_SPAN_ID) return null;

  const flags = parseInt(flagsHex, 16);
  return {
    traceId,
    spanId,
    sampled: (flags & 1) === 1,
    traceFlags: flagsHex,
    raw: trimmed,
    platform: 'w3c',
  };
}

/**
 * Format a valid W3C traceparent header value (version 00).
 * Ensures strict lowercase hex and non-zero 32-char trace-id and 16-char parent-id.
 * Invalid or all-zero IDs are replaced with freshly generated random hex IDs.
 * @param {Object} params
 * @param {string} [params.traceId]
 * @param {string} [params.spanId]
 * @param {boolean} [params.sampled=true]
 * @returns {string}
 */
function formatW3cTraceparent({ traceId, spanId, sampled = true } = {}) {
  const rawTrace = traceId != null ? String(traceId).trim().replace(/-/g, '').toLowerCase() : '';
  let cleanTraceId = HEX_TRACE_ID_RE.test(rawTrace) ? rawTrace.padStart(32, '0') : '';
  if (!cleanTraceId || cleanTraceId === ALL_ZERO_TRACE_ID) {
    cleanTraceId = randomW3cTraceId();
  }

  const rawSpan = spanId != null ? String(spanId).trim().replace(/-/g, '').toLowerCase() : '';
  let cleanSpanId = HEX_SPAN_ID_RE.test(rawSpan) ? rawSpan.padStart(16, '0') : '';
  if (!cleanSpanId || cleanSpanId === ALL_ZERO_SPAN_ID) {
    cleanSpanId = randomW3cSpanId();
  }

  const flags = sampled ? '01' : '00';
  return `00-${cleanTraceId}-${cleanSpanId}-${flags}`;
}

/**
 * Extract unified trace context from HTTP request headers
 * @param {import('http').IncomingMessage|Record<string, any>} req
 * @returns {TraceContext}
 */
function extractTraceContext(req) {
  const headers = (req && req.headers) || {};

  // 1. Google Cloud Trace (Cloud Run, App Engine, GKE, Cloud Functions)
  const gcpHeader = headers['x-cloud-trace-context'];
  if (gcpHeader) {
    const parsed = parseGcpTraceContext(gcpHeader);
    if (parsed) return parsed;
  }

  // 2. AWS X-Ray (App Runner, ECS, Lambda, ALB, API Gateway)
  const awsHeader = headers['x-amzn-trace-id'];
  if (awsHeader) {
    const parsed = parseAwsTraceContext(awsHeader);
    if (parsed) return parsed;
  }

  // 3. W3C Trace Context (traceparent)
  const w3cHeader = headers['traceparent'];
  if (w3cHeader) {
    const parsed = parseW3cTraceparent(w3cHeader);
    if (parsed) return parsed;
  }

  // 4. Request ID or generate new UUID
  const reqId = headers['x-request-id'] || headers['x-correlation-id'] || crypto.randomUUID();

  return {
    traceId: reqId,
    spanId: null,
    sampled: false,
    raw: reqId,
    platform: 'generic',
  };
}

module.exports = {
  extractTraceContext,
  parseGcpTraceContext,
  parseAwsTraceContext,
  parseW3cTraceparent,
  formatW3cTraceparent,
};
