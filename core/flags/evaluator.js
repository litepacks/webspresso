/**
 * Webspresso Feature Flags: Evaluator
 * Evaluates a flag rule set against an execution context.
 * @module core/flags/evaluator
 */

'use strict';

const { getBucket } = require('./hasher');

/**
 * Normalizes an execution context to extract distinctId, roles, and emails
 * @param {Object} [context]
 * @returns {Object}
 */
const EMPTY_ROLE_SET = new Set();
const ENV_NAME_CACHE = new Map();

function normalizeContext(context = {}) {
  if (context && context._normalized === true) return context;
  const user = context.user || null;
  const distinctId = context.distinctId
    || user?.id
    || user?.userId
    || context.id
    || context.userId
    || user?.email
    || context.email
    || context.session?.id
    || context.session?.userId
    || context.ip
    || 'anonymous';

  let roles = EMPTY_ROLE_SET;
  if (context.role || (Array.isArray(context.roles) && context.roles.length > 0) || user?.role || (Array.isArray(user?.roles) && user.roles.length > 0)) {
    roles = new Set();
    if (context.role) roles.add(context.role);
    if (Array.isArray(context.roles)) {
      for (let i = 0; i < context.roles.length; i++) roles.add(context.roles[i]);
    }
    if (user?.role) roles.add(user.role);
    if (Array.isArray(user?.roles)) {
      for (let i = 0; i < user.roles.length; i++) roles.add(user.roles[i]);
    }
  }

  const rawEmail = context.email || user?.email;
  const email = rawEmail ? rawEmail.toLowerCase().trim() : '';
  const atIdx = email ? email.lastIndexOf('@') : -1;
  const emailDomain = atIdx !== -1 ? email.slice(atIdx + 1) : '';

  return {
    ...context,
    user,
    distinctId: String(distinctId),
    roles,
    email,
    emailDomain,
    _normalized: true,
  };
}

/**
 * Check if an environment override is active for this flag key
 * @param {string} flagKey
 * @param {string} [prefix='FEATURE_']
 * @returns {boolean|null}
 */
function checkEnvOverride(flagKey, prefix = 'FEATURE_') {
  const cacheKey = `${prefix}\0${flagKey}`;
  let envName = ENV_NAME_CACHE.get(cacheKey);
  if (envName === undefined) {
    envName = `${prefix}${flagKey.replace(/[-.]/g, '_').toUpperCase()}`;
    if (ENV_NAME_CACHE.size < 512) {
      ENV_NAME_CACHE.set(cacheKey, envName);
    }
  }
  const envVal = process.env[envName];
  if (envVal === undefined) return null;

  const trimmed = envVal.trim().toLowerCase();
  if (trimmed === 'true' || trimmed === '1' || trimmed === 'on' || trimmed === 'yes') {
    return true;
  }
  if (trimmed === 'false' || trimmed === '0' || trimmed === 'off' || trimmed === 'no') {
    return false;
  }
  return null;
}

/**
 * Resolve a variant from definition.variants for a given context.
 * Returns `{ enabled: false, variant: null, reason: 'zero_variant_weights' }` when all weights are <= 0.
 * @param {string} flagKey
 * @param {Array<Object>} variants
 * @param {Object} ctx
 * @param {string} [matchReason='variant_match']
 * @returns {{ enabled: boolean, variant: string|null, reason: string, bucket?: number }}
 */
function getVariantWeight(v) {
  if (typeof v === 'string') return 1;
  if (v && typeof v === 'object') {
    if (v.weight === undefined) return 1;
    return Math.max(0, Number(v.weight) || 0);
  }
  return 0;
}

function resolveVariants(flagKey, variants, ctx, matchReason = 'variant_match') {
  const totalWeight = variants.reduce((acc, v) => acc + getVariantWeight(v), 0);
  if (totalWeight <= 0) {
    return {
      enabled: false,
      variant: null,
      reason: 'zero_variant_weights',
    };
  }

  const bucket = getBucket(`${flagKey}:variant`, ctx.distinctId);
  let cumulative = 0;
  let lastPositiveVariant = null;

  for (const v of variants) {
    const rawWeight = getVariantWeight(v);
    if (rawWeight <= 0) continue;
    const name = typeof v === 'string' ? v : (v.name || v.key || String(v));
    lastPositiveVariant = name;
    const weightPercent = (rawWeight / totalWeight) * 100;
    cumulative += weightPercent;
    if (bucket < cumulative) {
      return {
        enabled: true,
        variant: name,
        reason: matchReason,
        bucket,
      };
    }
  }

  return {
    enabled: true,
    variant: lastPositiveVariant,
    reason: matchReason === 'variant_match' ? 'variant_fallback' : matchReason,
    bucket,
  };
}

/**
 * Resolve targeted match result, honoring explicit `definition.variant` or `definition.variants`.
 * @private
 */
function resolveTargetedResult(flagKey, definition, ctx, reason) {
  if (definition.variant !== undefined && definition.variant !== null) {
    return {
      enabled: true,
      variant: definition.variant,
      reason,
    };
  }
  if (Array.isArray(definition.variants) && definition.variants.length > 0) {
    return resolveVariants(flagKey, definition.variants, ctx, reason);
  }
  return {
    enabled: true,
    variant: null,
    reason,
  };
}

/**
 * Evaluates a flag against context
 * @param {string} flagKey
 * @param {Object|boolean} definition
 * @param {Object} [rawContext]
 * @param {Object} [options]
 * @returns {{ enabled: boolean, variant: string|null, reason: string, bucket?: number }}
 */
function evaluateFlag(flagKey, definition, rawContext = {}, options = {}) {
  // 1. Check environment variable override
  const envPrefix = options.envPrefix || 'FEATURE_';
  const envOverride = checkEnvOverride(flagKey, envPrefix);
  if (envOverride !== null) {
    return {
      enabled: envOverride,
      variant: null,
      reason: 'env_override',
    };
  }

  // 2. Undefined or null definition -> false
  if (definition === undefined || definition === null) {
    return {
      enabled: false,
      variant: null,
      reason: 'not_found',
    };
  }

  // 3. Simple boolean definition
  if (typeof definition === 'boolean') {
    return {
      enabled: definition,
      variant: null,
      reason: definition ? 'boolean_true' : 'boolean_false',
    };
  }

  // 4. Object definition
  if (typeof definition === 'object') {
    // If master toggle explicitly set to false
    if (definition.enabled === false) {
      return {
        enabled: false,
        variant: null,
        reason: 'master_disabled',
      };
    }

    const ctx = normalizeContext(rawContext);

    // 4.1 Target users whitelist (ID or email)
    if (Array.isArray(definition.users) && definition.users.length > 0) {
      const match = definition.users.some(
        (u) => String(u) === ctx.distinctId || (ctx.email && String(u).toLowerCase() === ctx.email)
      );
      if (match) {
        return resolveTargetedResult(flagKey, definition, ctx, 'targeted_user');
      }
    }

    // 4.2 Target roles
    if (Array.isArray(definition.roles) && definition.roles.length > 0) {
      const match = definition.roles.some((r) => ctx.roles.has(r));
      if (match) {
        return resolveTargetedResult(flagKey, definition, ctx, 'targeted_role');
      }
    }

    // 4.3 Target email domains
    if (Array.isArray(definition.emailDomains) && definition.emailDomains.length > 0 && ctx.emailDomain) {
      const match = definition.emailDomains.some((d) => d.toLowerCase().replace(/^@/, '') === ctx.emailDomain);
      if (match) {
        return resolveTargetedResult(flagKey, definition, ctx, 'targeted_email_domain');
      }
    }

    // 4.4 Custom condition callback
    if (typeof definition.condition === 'function') {
      try {
        const condResult = Boolean(definition.condition(ctx));
        if (condResult) {
          return resolveTargetedResult(flagKey, definition, ctx, 'condition_passed');
        }
      } catch (_) {
        // If condition throws, fallback
      }
    }

    // 4.5 Percentage rollout gate (evaluated BEFORE variants so { rollout: 10, variants: [...] } only exposes 10%)
    if (typeof definition.rollout === 'number') {
      const rolloutPercent = Math.max(0, Math.min(100, definition.rollout));
      if (rolloutPercent === 0) {
        return { enabled: false, variant: null, reason: 'rollout_zero', bucket: 0 };
      }
      const bucket = getBucket(flagKey, ctx.distinctId);
      const isIncluded = rolloutPercent === 100 || bucket < rolloutPercent;
      if (!isIncluded) {
        return {
          enabled: false,
          variant: null,
          reason: 'rollout_miss',
          bucket,
        };
      }
      // If no variants defined, return rollout match directly
      if (!Array.isArray(definition.variants) || definition.variants.length === 0) {
        return {
          enabled: true,
          variant: definition.variant || null,
          reason: rolloutPercent === 100 ? 'rollout_full' : 'rollout_match',
          bucket: rolloutPercent === 100 ? 0 : bucket,
        };
      }
    }

    // 4.6 Multivariate A/B testing variants
    if (Array.isArray(definition.variants) && definition.variants.length > 0) {
      return resolveVariants(flagKey, definition.variants, ctx, 'variant_match');
    }

    // 4.7 Fallback default
    const hasTargeting = (Array.isArray(definition.users) && definition.users.length > 0)
      || (Array.isArray(definition.roles) && definition.roles.length > 0)
      || (Array.isArray(definition.emailDomains) && definition.emailDomains.length > 0)
      || (typeof definition.condition === 'function')
      || (Array.isArray(definition.variants) && definition.variants.length > 0)
      || (typeof definition.rollout === 'number');

    const fallback = definition.default !== undefined
      ? Boolean(definition.default)
      : (definition.enabled !== undefined ? Boolean(definition.enabled) : (hasTargeting ? false : true));

    return {
      enabled: fallback,
      variant: fallback ? (definition.variant || null) : null,
      reason: 'default_fallback',
    };
  }

  return {
    enabled: Boolean(definition),
    variant: null,
    reason: 'coerced_truthy',
  };
}

module.exports = {
  evaluateFlag,
  normalizeContext,
  checkEnvOverride,
};
