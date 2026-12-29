/**
 * Core Mailer Service (AdonisJS & Django-inspired)
 * @module core/mail/mailer
 */

const { Mailable } = require('./mailable');
const { resolveTransport, MemoryTransport } = require('./transports');

const HEADER_INJECTION_RE = /[\r\n\0]/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

let cachedMjml;
function tryLoadMjml() {
  if (cachedMjml !== undefined) return cachedMjml;
  try {
    const mod = require('mjml');
    cachedMjml = typeof mod === 'function' ? mod : (typeof mod?.default === 'function' ? mod.default : null);
  } catch {
    cachedMjml = null;
  }
  return cachedMjml;
}

/**
 * Strip <style>, <script>, and remaining HTML tags linearly (no regex backtracking)
 * to produce a clean plain-text fallback.
 * @param {string} html
 * @returns {string}
 */
function htmlToPlainText(html) {
  if (typeof html !== 'string' || !html) return '';
  const lower = html.toLowerCase();
  const len = html.length;
  let out = '';
  let i = 0;

  while (i < len) {
    const ch = html.charCodeAt(i);
    if (ch === 60) { // '<'
      // Check for <script or <style blocks (case-insensitive)
      if (lower.startsWith('<script', i) && (i + 7 === len || /[\s/>]/.test(lower[i + 7]))) {
        const endIdx = lower.indexOf('</script', i + 7);
        if (endIdx === -1) break;
        const closeGt = lower.indexOf('>', endIdx + 8);
        i = closeGt === -1 ? len : closeGt + 1;
        out += ' ';
        continue;
      }
      if (lower.startsWith('<style', i) && (i + 6 === len || /[\s/>]/.test(lower[i + 6]))) {
        const endIdx = lower.indexOf('</style', i + 6);
        if (endIdx === -1) break;
        const closeGt = lower.indexOf('>', endIdx + 7);
        i = closeGt === -1 ? len : closeGt + 1;
        out += ' ';
        continue;
      }
      const closeGt = html.indexOf('>', i + 1);
      if (closeGt === -1) {
        break;
      }
      i = closeGt + 1;
      out += ' ';
      continue;
    }
    out += html[i];
    i += 1;
  }

  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Reject CRLF / NUL characters in email header values to prevent SMTP header injection.
 * @param {unknown} value
 * @param {string} fieldName
 */
function assertSafeHeaderValue(value, fieldName) {
  if (value === undefined || value === null) return;
  if (typeof value === 'string') {
    if (HEADER_INJECTION_RE.test(value)) {
      throw new Error(`Invalid email header "${fieldName}": CRLF or NUL characters are not allowed`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertSafeHeaderValue(item, fieldName);
    }
    return;
  }
  if (typeof value === 'object') {
    if (typeof value.address === 'string') {
      assertSafeHeaderValue(value.address, `${fieldName}.address`);
    }
    if (typeof value.name === 'string') {
      assertSafeHeaderValue(value.name, `${fieldName}.name`);
    }
    if (typeof value.value === 'string') {
      assertSafeHeaderValue(value.value, `${fieldName}.value`);
    }
  }
}

/**
 * Validate all header-bearing fields of an outgoing email message.
 * @param {Object} msg
 */
function assertNoHeaderInjection(msg) {
  assertSafeHeaderValue(msg.to, 'to');
  assertSafeHeaderValue(msg.from, 'from');
  assertSafeHeaderValue(msg.cc, 'cc');
  assertSafeHeaderValue(msg.bcc, 'bcc');
  assertSafeHeaderValue(msg.replyTo, 'replyTo');
  assertSafeHeaderValue(msg.subject, 'subject');

  if (msg.headers && typeof msg.headers === 'object') {
    for (const [key, val] of Object.entries(msg.headers)) {
      if (HEADER_INJECTION_RE.test(key) || !HEADER_NAME_RE.test(key)) {
        throw new Error(`Invalid email header name "${key}": contains disallowed characters`);
      }
      assertSafeHeaderValue(val, `headers.${key}`);
    }
  }
}

/**
 * Mailer service for managing email dispatch, previewing, and outbox tracking
 */
class Mailer {
  /**
   * @param {Object} [options={}]
   * @param {Object} [options.transport] - Custom transport or options for resolveTransport
   * @param {Object} [options.defaults] - Default from/replyTo
   * @param {Function} [options.renderer] - Template renderer function (template, data) => Promise<{ html, text }>
   * @param {Object} [options.events] - Optional event emitter / signal dispatcher
   * @param {Function} [options.logger] - Optional logger
   */
  constructor(options = {}) {
    this.options = options;
    this.transport = resolveTransport(options);
    this.defaults = options.defaults || {};
    this.renderer = options.renderer || null;
    this.mjmlCompiler = typeof options.mjmlCompiler === 'function' ? options.mjmlCompiler : null;
    this.events = options.events || null;
    this.logger = options.logger || console;
  }

  /**
   * Compile msg.mjml into msg.html if configured/available, or emit a clear warning.
   * @param {Object} msg
   */
  async _compileMjml(msg) {
    if (!msg.mjml || msg.html) return;
    const compiler = this.mjmlCompiler || tryLoadMjml();
    if (!compiler) {
      if (this.logger && typeof this.logger.warn === 'function') {
        this.logger.warn(
          '[Mailer] Message contains "mjml" content, but no MJML compiler is installed or configured. Install "mjml" or provide options.mjmlCompiler to render MJML templates.'
        );
      }
      return;
    }
    const compiled = await compiler(msg.mjml);
    if (typeof compiled === 'string') {
      msg.html = compiled;
    } else if (compiled && typeof compiled.html === 'string') {
      msg.html = compiled.html;
    }
  }

  /**
   * Send an email using a Mailable instance or raw options object
   * @param {Mailable|Object} mailableOrOptions
   * @returns {Promise<Object>}
   */
  async send(mailableOrOptions) {
    if (!mailableOrOptions) {
      throw new Error('mailableOrOptions is required to send email');
    }

    const msg = mailableOrOptions instanceof Mailable
      ? mailableOrOptions.toMessage()
      : { ...mailableOrOptions };

    if (!msg.to || (Array.isArray(msg.to) && msg.to.length === 0)) {
      throw new Error('Email recipient "to" is required');
    }
    if (!msg.subject) {
      throw new Error('Email "subject" is required');
    }

    // Default from
    if (!msg.from && this.defaults.from) {
      msg.from = this.defaults.from;
    }
    if (!msg.replyTo && this.defaults.replyTo) {
      msg.replyTo = this.defaults.replyTo;
    }

    // Reject CRLF / NUL header injection before rendering or sending
    assertNoHeaderInjection(msg);

    // Render template if template identifier provided and renderer configured
    if (msg.template && this.renderer && typeof this.renderer === 'function') {
      const rendered = await this.renderer(msg.template, msg.data || {});
      if (rendered) {
        msg.html = rendered.html || msg.html;
        msg.text = rendered.text || msg.text;
      }
    }

    // Compile MJML if provided and html not already rendered
    await this._compileMjml(msg);

    // Fallback simple text from HTML if text not provided (strips <style> & <script> first)
    if (!msg.text && typeof msg.html === 'string') {
      msg.text = htmlToPlainText(msg.html);
    }

    try {
      const result = await this.transport.sendMail(msg);

      if (this.events && typeof this.events.emit === 'function') {
        this.events.emit('mail:sent', { message: msg, result });
      }

      return {
        ok: true,
        messageId: result.messageId,
        response: result.response,
        accepted: result.accepted,
        rejected: result.rejected,
        result,
      };
    } catch (err) {
      if (this.events && typeof this.events.emit === 'function') {
        this.events.emit('mail:failed', { message: msg, error: err });
      }
      throw err;
    }
  }

  /**
   * Preview a Mailable without sending
   * @param {Mailable|Object} mailableOrOptions
   * @returns {Promise<Object>}
   */
  async preview(mailableOrOptions) {
    if (!mailableOrOptions) {
      throw new Error('mailableOrOptions is required to preview email');
    }

    const msg = mailableOrOptions instanceof Mailable
      ? mailableOrOptions.toMessage()
      : { ...mailableOrOptions };

    if (msg.template && this.renderer && typeof this.renderer === 'function') {
      const rendered = await this.renderer(msg.template, msg.data || {});
      if (rendered) {
        msg.html = rendered.html || msg.html;
        msg.text = rendered.text || msg.text;
      }
    }

    // Compile MJML if provided and html not already rendered
    await this._compileMjml(msg);

    if (!msg.text && typeof msg.html === 'string') {
      msg.text = htmlToPlainText(msg.html);
    }

    return {
      to: msg.to,
      from: msg.from || this.defaults.from,
      subject: msg.subject,
      html: msg.html || '',
      text: msg.text || '',
      data: msg.data || {},
      attachments: msg.attachments || [],
      headers: msg.headers || {},
    };
  }

  /**
   * Get messages from in-memory outbox (if MemoryTransport active)
   * @returns {Array<Object>}
   */
  getOutbox() {
    if (this.transport && typeof this.transport.getOutbox === 'function') {
      return this.transport.getOutbox();
    }
    return [];
  }

  /**
   * Clear in-memory outbox
   */
  clearOutbox() {
    if (this.transport && typeof this.transport.clearOutbox === 'function') {
      this.transport.clearOutbox();
    }
  }

  /**
   * Get latest sent message from outbox
   * @returns {Object|null}
   */
  lastMessage() {
    if (this.transport && typeof this.transport.lastMessage === 'function') {
      return this.transport.lastMessage();
    }
    return null;
  }

  /**
   * Check connection/transport health
   */
  async verify() {
    if (this.transport && typeof this.transport.verify === 'function') {
      return this.transport.verify();
    }
    return true;
  }
}

/**
 * Factory to create Mailer instance
 * @param {Object} options
 * @returns {Mailer}
 */
function createMailer(options = {}) {
  return new Mailer(options);
}

module.exports = {
  Mailer,
  createMailer,
  assertNoHeaderInjection,
  htmlToPlainText,
};
