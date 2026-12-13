/**
 * Webspresso MCP Streamable HTTP Transport (MCP 2025-03-26 / 2025-11-25)
 * Single-endpoint POST / GET / DELETE transport with Mcp-Session-Id,
 * JSON + SSE response negotiation, notification push, and optional OAuth 2.1 metadata.
 * @module plugins/mcp/transports/streamable-http
 */

const crypto = require('crypto');
const {
  createJsonRpcError,
  ERROR_CODES,
  SUPPORTED_PROTOCOL_VERSIONS,
} = require('../server');

/**
 * Mounts MCP Streamable HTTP transport routes onto Express app
 * @param {Object} options
 * @param {import('express').Express} options.app
 * @param {import('../server').McpServer} options.server
 * @param {string} [options.path='/_mcp']
 * @param {import('express').RequestHandler} [options.authMiddleware]
 * @param {Object} [options.oauthResourceMetadata] - Optional RFC 9728 OAuth 2.1 Protected Resource Metadata
 * @returns {{ sessions: Map<string, Object>, close: () => void }}
 */
function mountStreamableHttpTransport(options) {
  const {
    app,
    server,
    path: basePath = '/_mcp',
    authMiddleware,
    oauthResourceMetadata = null,
    maxSessions = 1000,
    sessionTtlMs = 30 * 60 * 1000,
  } = options;

  let normalizedBase = String(basePath || '/_mcp');
  while (normalizedBase.length > 1 && normalizedBase.endsWith('/')) {
    normalizedBase = normalizedBase.slice(0, -1);
  }

  /** @type {Map<string, { id: string, createdAt: number, lastSeenAt: number, sseClients: Set<Object> }>} */
  const sessions = new Map();
  const globalSseClients = new Set();

  function pruneExpiredSessions(now = Date.now()) {
    for (const [id, sess] of sessions.entries()) {
      if (now - (sess.lastSeenAt || sess.createdAt) > sessionTtlMs) {
        for (const client of sess.sseClients) {
          try { client.cleanup(); } catch (_) {}
          try { client.res?.end?.(); } catch (_) {}
        }
        sessions.delete(id);
      }
    }
    while (sessions.size >= maxSessions) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = sessions.get(oldestKey);
      if (oldest) {
        for (const client of oldest.sseClients) {
          try { client.cleanup(); } catch (_) {}
          try { client.res?.end?.(); } catch (_) {}
        }
      }
      sessions.delete(oldestKey);
    }
  }

  const middlewareChain = authMiddleware ? [authMiddleware] : [];

  // Forward server-emitted notifications to target session's SSE clients (or global only for unscoped broadcasts)
  const onServerNotification = (notification, meta) => {
    const targetSessionId = meta?.sessionId || notification?._sessionId || null;
    const cleanNotification =
      notification && typeof notification === 'object' && '_sessionId' in notification
        ? (({ _sessionId, ...rest }) => rest)(notification)
        : notification;
    const payload = `event: message\ndata: ${JSON.stringify(cleanNotification)}\n\n`;
    const targets = targetSessionId
      ? (sessions.get(targetSessionId)?.sseClients || [])
      : globalSseClients;
    for (const client of targets) {
      try {
        client.res.write(payload);
        if (typeof client.res.flush === 'function') client.res.flush();
      } catch (_) {
        client.cleanup();
      }
    }
  };
  if (typeof server.on === 'function') {
    server.on('notification', onServerNotification);
  }

  function isInitializePayload(body) {
    if (!body) return false;
    if (Array.isArray(body)) {
      return body.some((item) => item && item.method === 'initialize');
    }
    return body.method === 'initialize';
  }

  // Optional RFC 9728 OAuth 2.1 Protected Resource Metadata endpoint
  if (oauthResourceMetadata && typeof oauthResourceMetadata === 'object') {
    app.get('/.well-known/oauth-protected-resource', (req, res) => {
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.json(oauthResourceMetadata);
    });
  }

  // 1. POST /_mcp — JSON-RPC request / notification / batch handler
  app.post(normalizedBase, ...middlewareChain, async (req, res) => {
    const protocolHeader = req.headers['mcp-protocol-version'];
    if (protocolHeader && !SUPPORTED_PROTOCOL_VERSIONS.includes(String(protocolHeader))) {
      return res
        .status(400)
        .json(
          createJsonRpcError(
            null,
            ERROR_CODES.INVALID_REQUEST,
            `Unsupported MCP-Protocol-Version "${protocolHeader}". Supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}`
          )
        );
    }

    const body = req.body;
    if (!body || (typeof body !== 'object' && !Array.isArray(body))) {
      return res
        .status(400)
        .json(createJsonRpcError(null, ERROR_CODES.PARSE_ERROR, 'Invalid or missing JSON-RPC body'));
    }

    const incomingSessionId = req.headers['mcp-session-id'] ? String(req.headers['mcp-session-id']) : null;
    const isInit = isInitializePayload(body);

    let sessionId = incomingSessionId;
    if (isInit) {
      const now = Date.now();
      pruneExpiredSessions(now);
      sessionId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
      sessions.set(sessionId, {
        id: sessionId,
        createdAt: now,
        lastSeenAt: now,
        sseClients: new Set(),
      });
      res.setHeader('Mcp-Session-Id', sessionId);
    } else if (incomingSessionId) {
      const existing = sessions.get(incomingSessionId);
      if (!existing || Date.now() - (existing.lastSeenAt || existing.createdAt) > sessionTtlMs) {
        if (existing) sessions.delete(incomingSessionId);
        return res
          .status(404)
          .json(createJsonRpcError(null, ERROR_CODES.INVALID_REQUEST, `Session "${incomingSessionId}" not found or expired`));
      }
      existing.lastSeenAt = Date.now();
    }

    try {
      const mcpMethodHeader = req.headers['mcp-method'] ? String(req.headers['mcp-method']) : null;
      const effectiveBody =
        !Array.isArray(body) && !body.method && mcpMethodHeader
          ? { jsonrpc: '2.0', ...body, method: mcpMethodHeader }
          : body;

      const response = await server.handleMessage(effectiveBody, {
        req,
        res,
        sessionId,
        protocolVersion: protocolHeader ? String(protocolHeader) : undefined,
        mcpMethod: mcpMethodHeader || (!Array.isArray(effectiveBody) ? effectiveBody.method : undefined),
      });

      // Pure notifications return 202 Accepted with no body per Streamable HTTP spec
      if (response === null) {
        return res.status(202).end();
      }

      const accept = String(req.headers.accept || '');
      const wantsSseOnly = accept.includes('text/event-stream') && !accept.includes('application/json');

      if (wantsSseOnly) {
        if (typeof res.compress === 'function') res.compress(false);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        });
        const items = Array.isArray(response) ? response : [response];
        for (const item of items) {
          res.write(`event: message\ndata: ${JSON.stringify(item)}\n\n`);
        }
        return res.end();
      }

      return res.status(200).json(response);
    } catch (err) {
      return res
        .status(500)
        .json(createJsonRpcError(body?.id ?? null, ERROR_CODES.INTERNAL_ERROR, err.message));
    }
  });

  // 2. GET /_mcp — Server-to-client SSE notification stream
  app.get(normalizedBase, ...middlewareChain, (req, res) => {
    const accept = String(req.headers.accept || '');
    if (!accept.includes('text/event-stream')) {
      return res.status(405).json({ error: 'Method Not Allowed: Accept header must include text/event-stream' });
    }

    const sessionId = req.headers['mcp-session-id'] ? String(req.headers['mcp-session-id']) : null;
    if (sessionId && !sessions.has(sessionId)) {
      return res
        .status(404)
        .json(createJsonRpcError(null, ERROR_CODES.INVALID_REQUEST, `Session "${sessionId}" not found or expired`));
    }

    const maxSseClients = options.maxSseClients || 200;
    if (globalSseClients.size >= maxSseClients) {
      return res.status(429).json({ error: 'Too Many Requests: SSE client connection limit reached' });
    }

    if (typeof res.compress === 'function') {
      res.compress(false);
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    });
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    let cleanedUp = false;
    let keepAlive = null;
    const session = sessionId ? sessions.get(sessionId) : null;

    const client = {
      res,
      cleanup: () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (keepAlive) {
          clearInterval(keepAlive);
          keepAlive = null;
        }
        globalSseClients.delete(client);
        if (session) session.sseClients.delete(client);
      },
    };

    globalSseClients.add(client);
    if (session) session.sseClients.add(client);

    keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
        if (typeof res.flush === 'function') res.flush();
      } catch (_) {
        client.cleanup();
      }
    }, 30000);
    if (typeof keepAlive.unref === 'function') keepAlive.unref();

    req.on('close', client.cleanup);
    req.on('error', client.cleanup);
    res.on('close', client.cleanup);
    res.on('finish', client.cleanup);
    res.on('error', client.cleanup);
  });

  // 3. DELETE /_mcp — Explicit session termination
  if (typeof app.delete === 'function') {
    app.delete(normalizedBase, ...middlewareChain, (req, res) => {
      const sessionId = req.headers['mcp-session-id'] ? String(req.headers['mcp-session-id']) : null;
      if (!sessionId) {
        return res
          .status(400)
          .json(createJsonRpcError(null, ERROR_CODES.INVALID_PARAMS, 'Missing Mcp-Session-Id header'));
      }

      const session = sessions.get(sessionId);
      if (!session) {
        return res
          .status(404)
          .json(createJsonRpcError(null, ERROR_CODES.INVALID_REQUEST, `Session "${sessionId}" not found`));
      }

      for (const client of Array.from(session.sseClients)) {
        try {
          client.res.end();
        } catch (_) { /* ignore */ }
        client.cleanup();
      }
      sessions.delete(sessionId);
      return res.status(204).end();
    });
  }

  function close() {
    if (typeof server.off === 'function') {
      server.off('notification', onServerNotification);
    }
    for (const client of Array.from(globalSseClients)) {
      try {
        client.res.end();
      } catch (_) { /* ignore */ }
      client.cleanup();
    }
    sessions.clear();
  }

  return { sessions, close };
}

module.exports = {
  mountStreamableHttpTransport,
};
