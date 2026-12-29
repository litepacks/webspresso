'use strict';

/**
 * Webspresso - Command Runner & Execution Engine
 * Injects framework services, database, queue, mailer, events and manages execution lifecycle
 * @module core/commands/runner
 */

/**
 * Derive a flag key name from a CLI option definition string (e.g. "-d, --dry-run" -> "dryRun").
 * @param {string} flagSpec
 * @returns {{ camel: string, raw: string }|null}
 */
function parseOptionKey(flagSpec) {
  if (typeof flagSpec !== 'string' || !flagSpec.trim()) return null;
  // Prefer --long-flag if present
  const longMatch = flagSpec.match(/--([a-zA-Z0-9][a-zA-Z0-9_-]*)/);
  if (longMatch) {
    const raw = longMatch[1];
    const camel = raw.replace(/-([a-zA-Z0-9])/g, (_, ch) => ch.toUpperCase());
    return { camel, raw };
  }
  // Fall back to -s short flag
  const shortMatch = flagSpec.match(/(?:^|[\s,])\-([a-zA-Z0-9])/);
  if (shortMatch) {
    return { camel: shortMatch[1], raw: shortMatch[1] };
  }
  // Bare identifier
  const bare = flagSpec.trim().split(/[\s<[]/)[0];
  if (!bare) return null;
  const camel = bare.replace(/-([a-zA-Z0-9])/g, (_, ch) => ch.toUpperCase());
  return { camel, raw: bare };
}

/**
 * Apply defaultValue from commandDef.options onto flags without mutating caller input.
 * @param {Object} commandDef
 * @param {Object} inputFlags
 * @returns {Object}
 */
function applyOptionDefaults(commandDef, inputFlags) {
  const resolved = inputFlags && typeof inputFlags === 'object' ? { ...inputFlags } : {};
  if (!Array.isArray(commandDef.options)) return resolved;

  for (const opt of commandDef.options) {
    if (!opt || typeof opt !== 'object') continue;
    const defaultVal = opt.defaultValue !== undefined ? opt.defaultValue : opt.default;
    if (defaultVal === undefined) continue;

    const keyInfo = parseOptionKey(opt.flags || opt.name || '');
    if (!keyInfo) continue;

    const hasCamel = resolved[keyInfo.camel] !== undefined;
    const hasRaw = resolved[keyInfo.raw] !== undefined;
    if (!hasCamel && !hasRaw) {
      resolved[keyInfo.camel] = defaultVal;
    }
  }

  return resolved;
}

/**
 * Execute a command definition with dependency injection
 * @param {Object} commandDef - Command specification returned by defineCommand
 * @param {Object} [executionOptions]
 * @param {Array<string>} [executionOptions.args] - Positional CLI arguments
 * @param {Object} [executionOptions.flags] - Named flags / options
 * @param {Object} [executionOptions.db] - Knex / ORM database instance
 * @param {Object} [executionOptions.queue] - Background job queue dispatcher
 * @param {Object} [executionOptions.services] - Service registry or caller
 * @param {Object} [executionOptions.mailer] - Mailer service
 * @param {Object} [executionOptions.events] - Application event dispatcher
 * @param {Object} [executionOptions.logger] - Logger instance (default: console)
 * @returns {Promise<{ success: boolean, result?: any, error?: Error, durationMs: number }>}
 */
async function executeCommand(commandDef, executionOptions = {}) {
  if (!commandDef || typeof commandDef !== 'object') {
    throw new TypeError('executeCommand requires a command definition');
  }

  const handleFn = commandDef.handle || commandDef.run;
  if (typeof handleFn !== 'function') {
    throw new TypeError(`Command "${commandDef.name || 'anonymous'}" has no executable handle function`);
  }

  const {
    args = [],
    flags = {},
    db = null,
    queue = null,
    services = null,
    mailer = null,
    events = null,
    logger = console,
  } = executionOptions;

  const start = Date.now();
  const resolvedFlags = applyOptionDefaults(commandDef, flags);
  const context = {
    db,
    queue,
    services,
    mailer,
    events,
    logger,
    args: Array.isArray(args) ? args : [],
    flags: resolvedFlags,
  };

  try {
    const result = await handleFn(context);
    const durationMs = Date.now() - start;
    return {
      success: true,
      result,
      durationMs,
    };
  } catch (error) {
    const durationMs = Date.now() - start;
    return {
      success: false,
      error,
      durationMs,
    };
  }
}

module.exports = {
  executeCommand,
  applyOptionDefaults,
  parseOptionKey,
};
