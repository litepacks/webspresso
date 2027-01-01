/**
 * Security Defaults (Helmet) & Built-in HTML Error Pages (404 / 500 / 503)
 * Extracted from src/server.js for modular maintainability.
 *
 * @module src/server/error-pages
 */

const { getStatusTitle } = require('../../core/errors');

/**
 * Get default Helmet configuration
 * @param {boolean} isDev - Whether in development mode
 * @returns {Object} Helmet configuration
 */
function getDefaultHelmetConfig(isDev) {
  return {
    // In development: use reportOnly so developers are alerted to CSP violations without breaking local dev tools
    contentSecurityPolicy: isDev ? {
      reportOnly: true,
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"], // Allow inline styles for Tailwind / Dev reload
        scriptSrc: ["'self'", "'unsafe-inline'"], // Allow inline scripts for client runtime / dev tools
        imgSrc: ["'self'", "data:", "https:"],
        fontSrc: ["'self'", "data:"],
        connectSrc: ["'self'", "ws:", "wss:"], // WebSockets for dev live reload
        frameSrc: ["'none'"],
        objectSrc: ["'none'"],
        upgradeInsecureRequests: null, // Browser ignores & warns on upgrade-insecure-requests in Report-Only policy
      }
    } : {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"], // Allow inline styles for Tailwind
        scriptSrc: ["'self'"],
        imgSrc: ["'self'", "data:", "https:"],
        fontSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        frameSrc: ["'none'"],
        objectSrc: ["'none'"],
        upgradeInsecureRequests: []
      }
    },
    // Other security headers
    crossOriginEmbedderPolicy: false, // Disable for better compatibility
    crossOriginOpenerPolicy: { policy: 'same-origin' },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    dnsPrefetchControl: true,
    frameguard: { action: 'deny' },
    hidePoweredBy: true,
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true
    },
    ieNoOpen: true,
    noSniff: true,
    originAgentCluster: true,
    permittedCrossDomainPolicies: false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    xssFilter: true
  };
}

/**
 * Shared CSS for built-in HTML error pages (viewport-safe, fluid type, dark mode)
 */
function defaultErrorPageStyles() {
  return `
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      font-family: system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif;
      margin: 0;
      min-height: 100vh;
      min-height: 100dvh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: max(1rem, env(safe-area-inset-top)) max(1rem, env(safe-area-inset-right)) max(1rem, env(safe-area-inset-bottom)) max(1rem, env(safe-area-inset-left));
      background: #f5f5f5;
      color: #1a1a1a;
      -webkit-text-size-adjust: 100%;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #121212; color: #e8e8e8; }
      .card { background: #1e1e1e; border-color: #333; box-shadow: 0 1px 3px rgba(0,0,0,.35); }
      h1 { color: #f5f5f5; }
      .muted { color: #a3a3a3; }
      a { color: #7cc4ff; }
      pre { background: #0d0d0d; color: #e5e5e5; border-color: #333; }
    }
    .container {
      width: 100%;
      max-width: min(100%, 26rem);
      text-align: center;
    }
    .card {
      background: #fff;
      border: 1px solid #e5e5e5;
      border-radius: 12px;
      padding: clamp(1.25rem, 5vw, 2rem);
      box-shadow: 0 1px 3px rgba(0,0,0,.06);
    }
    h1 {
      font-size: clamp(2.5rem, 12vw, 4rem);
      font-weight: 700;
      line-height: 1.05;
      margin: 0 0 0.35rem;
      letter-spacing: -0.02em;
      color: #262626;
    }
    .muted {
      margin: 0 0 1rem;
      line-height: 1.55;
      color: #525252;
      font-size: clamp(0.9375rem, 3.8vw, 1.0625rem);
    }
    a {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.35rem;
      margin-top: 0.25rem;
      color: #0066cc;
      text-decoration: none;
      font-weight: 500;
      font-size: clamp(0.875rem, 3.5vw, 1rem);
      min-height: 44px;
      padding: 0.25rem 0.5rem;
    }
    a:hover { text-decoration: underline; }
    a:focus-visible {
      outline: 2px solid currentColor;
      outline-offset: 3px;
      border-radius: 4px;
    }
    pre {
      margin: 1rem 0 0;
      padding: clamp(0.75rem, 3vw, 1rem);
      border-radius: 8px;
      text-align: left;
      font-size: clamp(0.625rem, 2.75vw, 0.8125rem);
      line-height: 1.45;
      overflow-x: auto;
      max-width: 100%;
      width: 100%;
      white-space: pre-wrap;
      word-break: break-word;
      background: #fff;
      border: 1px solid #e5e5e5;
      -webkit-overflow-scrolling: touch;
    }
  `;
}

/**
 * Default 404 page HTML
 */
function default404Html() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>404 - Not Found</title>
  <style>${defaultErrorPageStyles()}
 </style>
</head>
<body>
  <div class="container">
    <div class="card">
      <h1>404</h1>
      <p class="muted">Page not found</p>
      <a href="/">← Back to Home</a>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Default 500 page HTML
 */
function default500Html(err, isDev) {
  const status = (err && typeof err.status === 'number') ? err.status : 500;
  const title = getStatusTitle(status);
  const detail =
    isDev && err
      ? `<pre>${String(err.stack || err.message)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')}</pre>`
      : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${status} - ${title}</title>
  <style>${defaultErrorPageStyles()}
  </style>
</head>
<body>
  <div class="container">
    <div class="card">
      <h1>${status}</h1>
      <p class="muted">${title}</p>
      ${detail}
      <a href="/">← Back to Home</a>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Default 503 (timeout) page HTML
 */
function default503Html() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>503 - Service Unavailable</title>
  <style>${defaultErrorPageStyles()}
  </style>
</head>
<body>
  <div class="container">
    <div class="card">
      <h1>503</h1>
      <p class="muted">Request timed out. Please try again.</p>
      <a href="/">← Back to Home</a>
    </div>
  </div>
</body>
</html>`;
}

module.exports = {
  getDefaultHelmetConfig,
  defaultErrorPageStyles,
  default404Html,
  default500Html,
  default503Html,
};
