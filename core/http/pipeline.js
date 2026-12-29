'use strict';

/**
 * Webspresso HTTP Pipeline Layer
 * Framework-agnostic execution pipelines for API endpoints and SSR routes
 * @module core/http/pipeline
 */

const fs = require('fs');
const path = require('path');
const { ZodError } = require('zod');
const { translateValidationIssues, getTranslatorForRequest } = require('../../src/api/validation-i18n');
const { runWithContext } = require('../context/request');
const {
  detectLocale,
  appendLocaleVaryHeader,
  loadI18n,
  createTranslator,
  resolvePageAssets,
  applyPageAssetsToTemplateData,
} = require('../../src/file-router');
const {
  selectClientTranslations,
  renderClientI18nScript,
  injectClientI18nIntoHtml,
} = require('../client/i18n-server');
const { loadCascadingMiddlewares } = require('../../src/routing/cascading');
const { createHelpers, getAssetManager } = require('../../src/helpers');
const { sendEarlyHints } = require('../early-hints');
const {
  apiResult,
  isApiResultEnvelope,
  sendApiResult,
  ensureRequestMemo,
  attachSsrFragmentHelper,
  resolvePendingSsrFragments,
} = require('../client/server-fragments');

const MAX_TEMPLATE_EXISTS_CACHE = 2000;
const _njkTemplateExistsCache = new Map();

const API_CTX_PROTO = {
  hasFeature(k, c) {
    return this.req && typeof this.req.hasFeature === 'function' ? this.req.hasFeature(k, c) : false;
  },
  getVariant(k, c) {
    return this.req && typeof this.req.getVariant === 'function' ? this.req.getVariant(k, c) : null;
  },
  sse(sourceOrOptions, maybeOptions) {
    return this.res && typeof this.res.sse === 'function' ? this.res.sse(sourceOrOptions, maybeOptions) : null;
  },
  streamText(sourceOrCallback, maybeOptions) {
    return this.res && typeof this.res.streamText === 'function' ? this.res.streamText(sourceOrCallback, maybeOptions) : null;
  },
  streamJson(sourceOrCallback, maybeOptions) {
    return this.res && typeof this.res.streamJson === 'function' ? this.res.streamJson(sourceOrCallback, maybeOptions) : null;
  },
  result(data, meta) {
    return apiResult(data, meta);
  },
  apiResult(data, meta) {
    return apiResult(data, meta);
  },
};

function sharedResApiResult(data, meta) {
  return sendApiResult(this.req, this, apiResult(data, meta));
}

/**
 * Checks whether a companion Nunjucks template exists without blocking the event loop.
 * Uses a bounded in-memory cache in non-dev mode.
 *
 * @param {string} candidatePath
 * @param {boolean} isDev
 * @param {Object} [descriptor]
 * @returns {Promise<boolean>}
 */
async function checkNjkTemplateExists(candidatePath, isDev, descriptor) {
  if (!candidatePath) return false;

  if (!isDev) {
    if (descriptor && typeof descriptor._hasNjkTemplate === 'boolean') {
      return descriptor._hasNjkTemplate;
    }
    if (_njkTemplateExistsCache.has(candidatePath)) {
      const cached = _njkTemplateExistsCache.get(candidatePath);
      if (descriptor) descriptor._hasNjkTemplate = cached;
      return cached;
    }
  }

  let exists = false;
  try {
    await fs.promises.access(candidatePath, fs.constants.F_OK);
    exists = true;
  } catch (_) {
    exists = false;
  }

  if (!isDev) {
    if (_njkTemplateExistsCache.size >= MAX_TEMPLATE_EXISTS_CACHE) {
      const oldestKey = _njkTemplateExistsCache.keys().next().value;
      _njkTemplateExistsCache.delete(oldestKey);
    }
    _njkTemplateExistsCache.set(candidatePath, exists);
    if (descriptor) descriptor._hasNjkTemplate = exists;
  }

  return exists;
}

/**
 * Validates request input against compiled schema
 * @param {Object} req - Request object
 * @param {Object} compiledSchema - Compiled Zod schema object
 */
function validateRequestInput(req, compiledSchema) {
  req.input = {
    body: undefined,
    params: undefined,
    query: undefined,
    headers: undefined,
  };

  if (!compiledSchema) return;

  if (compiledSchema.body && typeof compiledSchema.body.parse === 'function') {
    req.input.body = compiledSchema.body.parse(req.body);
  } else {
    req.input.body = req.body;
  }

  if (compiledSchema.params && typeof compiledSchema.params.parse === 'function') {
    req.input.params = compiledSchema.params.parse(req.params);
  } else {
    req.input.params = req.params;
  }

  if (compiledSchema.query && typeof compiledSchema.query.parse === 'function') {
    req.input.query = compiledSchema.query.parse(req.query);
  } else {
    req.input.query = req.query;
  }

  if (compiledSchema.headers && typeof compiledSchema.headers.parse === 'function') {
    req.input.headers = compiledSchema.headers.parse(req.headers);
  }
}

/**
 * Runs a sequence of middleware functions.
 * Supports Express-style (req, res, next), 2-arg modern async (req, res),
 * error propagation, and response termination detection.
 *
 * @param {Function[]} middlewares
 * @param {Object} req
 * @param {Object} res
 * @returns {Promise<void>}
 */
async function runMiddlewares(middlewares, req, res) {
  if (!Array.isArray(middlewares) || middlewares.length === 0) return;

  for (const mw of middlewares) {
    if (typeof mw !== 'function') continue;

    // Fast-path: if response already finished/flushed/destroyed, stop executing chain
    if (res && (res.headersSent || res.writableEnded || res.finished || res.destroyed)) return;

    let closedEarly = false;
    await new Promise((resolve, reject) => {
      let settled = false;
      const prevEnd = typeof res?.end === 'function' ? res.end : null;
      const onClose = () => {
        closedEarly = true;
        done();
      };

      const done = (err) => {
        if (settled) return;
        settled = true;
        if (res && typeof res.removeListener === 'function') {
          res.removeListener('close', onClose);
        }
        if (res && prevEnd && res.end !== prevEnd) {
          res.end = prevEnd;
        }
        if (err) reject(err);
        else resolve();
      };

      if (res && typeof res.once === 'function') {
        res.once('close', onClose);
      }

      if (prevEnd) {
        res.end = function (...args) {
          if (res && prevEnd) res.end = prevEnd;
          const ret = prevEnd.apply(this, args);
          done();
          return ret;
        };
      }

      try {
        const ret = mw(req, res, (err) => {
          done(err);
        });

        if (ret && typeof ret.then === 'function') {
          ret.then(
            () => {
              // Auto-advance for 2-arg async middlewares or when response was sent
              if (mw.length < 3 || (res && (res.headersSent || res.writableEnded || res.finished || res.destroyed))) {
                done();
              }
            },
            (asyncErr) => {
              // Asynchronous exception in async middleware caught and forwarded
              done(asyncErr);
            }
          );
        } else if (mw.length < 3 || (res && (res.headersSent || res.writableEnded || res.finished || res.destroyed))) {
          done();
        }
      } catch (syncErr) {
        done(syncErr);
      }
    });

    if (closedEarly || (res && (res.headersSent || res.writableEnded || res.finished || res.destroyed))) return;
  }
}

/**
 * Creates a reusable pipeline runner function for a middleware array
 * @param {Function[]} [middlewares=[]]
 * @returns {(req: any, res: any) => Promise<void>}
 */
function createPipelineRunner(middlewares = []) {
  const mws = Array.isArray(middlewares) ? middlewares.slice() : [];
  return function pipelineRunner(req, res) {
    return runMiddlewares(mws, req, res);
  };
}

/**
 * Decorates an error with route execution metadata
 * @param {Error} err
 * @param {Object} [descriptor]
 * @param {Object} [req]
 * @returns {Error}
 */
function enrichRouteError(err, descriptor = {}, req = {}) {
  if (err && typeof err === 'object') {
    if (!err.route && descriptor?.path) err.route = descriptor.path;
    if (!err.method) err.method = descriptor?.method ? descriptor.method.toUpperCase() : (req?.method || 'GET');
    if (!err.source && (descriptor?.source || descriptor?.file)) err.source = descriptor.source || descriptor.file;
    if (!err.file && descriptor?.file) err.file = descriptor.file;
    if (!err.module && descriptor?.module) err.module = descriptor.module;
    if (!err.phase) err.phase = descriptor?.type === 'page' ? 'page' : 'handler';
    if (!err.requestId) err.requestId = (req && (req.id || (req.headers && req.headers['x-request-id']))) || null;
  }
  return err;
}

/**
 * Executes an API endpoint pipeline
 * @param {Object} params
 * @param {Object} params.descriptor
 * @param {Object} params.context
 * @param {Object} params.apiDef
 * @param {Function} params.handlerFn
 * @param {Object} [params.compiledSchema]
 * @param {Function[]} [params.middlewares]
 * @param {Object} params.req
 * @param {Object} params.res
 * @returns {Promise<any>}
 */
async function executeApiPipeline(params) {
  const {
    descriptor = {},
    context = {},
    apiDef,
    handlerFn,
    compiledSchema,
    middlewares = [],
    req,
    res,
  } = params;

  try {
    const appOptions = context.options || {};
    const isDev = context.isDev !== undefined
      ? context.isDev
      : (appOptions.isDev !== undefined ? appOptions.isDev : process.env.NODE_ENV === 'development');
    const db = context.db || req.db;
    const serviceRegistry = context.serviceRegistry;

    // 1. Injections
    if (db && !req.db) req.db = db;
    if (!req.service && serviceRegistry) {
      const getCallContext = (explicitCtx) => {
        if (explicitCtx) return explicitCtx;
        const ctx = req.context ? { ...req.context } : { req, res, db: req.db || db };
        if (!ctx.req) ctx.req = req;
        if (!ctx.res) ctx.res = res;
        if (!ctx.db) ctx.db = req.db || db;
        if (req.user !== undefined) ctx.user = req.user;
        if (req.auth !== undefined) ctx.auth = req.auth;
        if (req.session !== undefined) ctx.session = req.session;
        return ctx;
      };
      req.service = (name, input, opts) => {
        return serviceRegistry.call(name, input, getCallContext(opts?.ctx), opts);
      };
      req.service.call = req.service;
      req.service.execute = req.service;
      req.service.invalidate = (name, input, ctx) =>
        serviceRegistry.invalidate(name, input, getCallContext(ctx));
      req.service.clearCache = (name) =>
        serviceRegistry.clearCache(name);
      req.service.invalidateByTag = (tag, serviceName) =>
        serviceRegistry.invalidateByTag(tag, serviceName);
      req.service.invalidateByTags = (tags, serviceName) =>
        serviceRegistry.invalidateByTags(tags, serviceName);
      req.service.invalidateTag = req.service.invalidateByTag;
      req.service.invalidateTags = req.service.invalidateByTags;
    }

    // 2. Run cascading (_middleware.js) & route middlewares BEFORE field/schema validation (auth & rate-limit guards first)
    const pagesDir = context.pagesDir || appOptions.pagesDir || 'pages';
    const routeDir = descriptor._routeDir !== undefined
      ? descriptor._routeDir
      : (descriptor._routeDir = descriptor.file ? path.dirname(descriptor.file) : '');

    if (descriptor.file && pagesDir) {
      let cascadingMw = null;
      if (!isDev && descriptor._cachedCascadingMw && descriptor._cachedCascadingPagesDir === pagesDir && descriptor._cachedCascadingMiddlewaresRef === context.middlewares) {
        cascadingMw = descriptor._cachedCascadingMw;
      } else {
        let absPagesDir = descriptor._cachedAbsPagesDir;
        let relFile = descriptor._cachedRelFile;
        if (descriptor._cachedPagesDirKey !== pagesDir) {
          absPagesDir = path.resolve(pagesDir);
          relFile = path.isAbsolute(descriptor.file) ? path.relative(absPagesDir, descriptor.file) : descriptor.file;
          descriptor._cachedPagesDirKey = pagesDir;
          descriptor._cachedAbsPagesDir = absPagesDir;
          descriptor._cachedRelFile = relFile;
        }
        if (relFile && !relFile.startsWith('..') && !path.isAbsolute(relFile)) {
          cascadingMw = loadCascadingMiddlewares(absPagesDir, relFile, context.middlewares || {}, isDev);
        } else {
          cascadingMw = [];
        }
        if (!isDev) {
          descriptor._cachedCascadingMw = cascadingMw;
          descriptor._cachedCascadingPagesDir = pagesDir;
          descriptor._cachedCascadingMiddlewaresRef = context.middlewares;
        }
      }

      if (cascadingMw.length > 0) {
        await runMiddlewares(cascadingMw, req, res);
        if (res && (res.headersSent || res.writableEnded || res.finished || res.destroyed)) return;
      }
    }

    if (middlewares.length > 0) {
      await runMiddlewares(middlewares, req, res);
      if (res && (res.headersSent || res.writableEnded || res.finished || res.destroyed)) return;
    }

    // 2.1 Post-auth field validation header check (never probe validation before auth middlewares run)
    const rawValidateHeader = req && req.headers ? req.headers['x-webspresso-validate-fields'] : null;
    const hasValidateHeader = Boolean(rawValidateHeader && String(rawValidateHeader).trim());
    if (hasValidateHeader && !(apiDef && apiDef.validateFields)) {
      if (res && typeof res.status === 'function' && typeof res.json === 'function') {
        return res.status(400).json({
          status: 400,
          error: 'Field validation not enabled on this endpoint',
          message: 'Field validation not enabled on this endpoint',
          code: 'FIELD_VALIDATION_NOT_ENABLED',
        });
      }
      const err = new Error('Field validation not enabled on this endpoint');
      err.status = 400;
      throw err;
    }

    const isFieldValidationRequest = Boolean(hasValidateHeader && apiDef && apiDef.validateFields);
    const requestedValidateFields = isFieldValidationRequest
      ? String(rawValidateHeader).split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const allowedValidateFields =
      isFieldValidationRequest && Array.isArray(apiDef.validateFields)
        ? requestedValidateFields.filter((f) => apiDef.validateFields.includes(f))
        : requestedValidateFields;
    const fieldValidationErrors = {};

    // 2.2 Schema validation

    if (isFieldValidationRequest) {
      req.input = {
        body: req.body,
        params: req.params,
        query: req.query,
      };
      if (compiledSchema && compiledSchema.body) {
        let issues = null;
        if (typeof compiledSchema.body.safeParse === 'function') {
          const parsed = compiledSchema.body.safeParse(req.body);
          if (parsed.success) {
            req.input.body = parsed.data;
          } else if (parsed.error && Array.isArray(parsed.error.issues)) {
            issues = parsed.error.issues;
          }
        } else if (typeof compiledSchema.body.parse === 'function') {
          try {
            req.input.body = compiledSchema.body.parse(req.body);
          } catch (parseErr) {
            if (Array.isArray(parseErr?.issues)) issues = parseErr.issues;
          }
        }
        if (issues) {
          const translated = translateValidationIssues(issues, { req, pagesDir, routeDir, isDev });
          for (const issue of translated) {
            const pathKey = Array.isArray(issue.path) && issue.path.length > 0 ? String(issue.path[0]) : null;
            if (pathKey && allowedValidateFields.includes(pathKey) && !fieldValidationErrors[pathKey]) {
              fieldValidationErrors[pathKey] = issue.message || 'Invalid value';
            }
          }
        }
      }
    } else if (compiledSchema) {
      try {
        validateRequestInput(req, compiledSchema);
      } catch (err) {
        if (err instanceof ZodError || err.name === 'ZodError' || Array.isArray(err?.issues)) {
          const translatedIssues = translateValidationIssues(err.issues, {
            req,
            pagesDir,
            routeDir,
            isDev,
          });
          if (res && typeof res.status === 'function' && typeof res.json === 'function') {
            // Same envelope as other framework errors (status/error/message/code) plus issues
            appendLocaleVaryHeader(res);
            return res.status(400).json({
              status: 400,
              error: 'Validation Error',
              message: 'Validation Error',
              code: 'VALIDATION_ERROR',
              issues: translatedIssues,
            });
          }
          const validationErr = new Error('Validation Error');
          validationErr.status = 400;
          validationErr.issues = translatedIssues;
          throw validationErr;
        }
        throw err;
      }
    } else {
      req.input = {
        body: req.body,
        params: req.params,
        query: req.query,
      };
    }

    // 2.5 Feature Flag Guard
    if (apiDef && apiDef.flag) {
      const flagKey = typeof apiDef.flag === 'string' ? apiDef.flag : apiDef.flag.key;
      const isEnabled = typeof req.hasFeature === 'function'
        ? req.hasFeature(flagKey)
        : ((context.app?.flags || context.flags)?.isEnabled(flagKey, req) ?? false);

      if (!isEnabled) {
        const statusCode = (typeof apiDef.flag === 'object' && apiDef.flag.statusCode) || 404;
        const message = (typeof apiDef.flag === 'object' && apiDef.flag.message) || (statusCode === 403 ? 'Forbidden' : 'Not Found');

        if (res && typeof res.status === 'function') {
          return res.status(statusCode).json({
            error: statusCode === 403 ? 'Forbidden' : 'Not Found',
            message,
            feature: flagKey,
          });
        }
        const notFound = new Error(message);
        notFound.status = statusCode;
        notFound.statusCode = statusCode;
        throw notFound;
      }
    }

    // 3. Build Context (prototype-backed helpers avoid 7 per-request closure allocations)
    const tr = getTranslatorForRequest(req, { pagesDir, routeDir, isDev });
    appendLocaleVaryHeader(res);

    const apiCtx = Object.create(API_CTX_PROTO);
    apiCtx.req = req;
    apiCtx.res = res;
    apiCtx.params = req.params || {};
    apiCtx.query = req.query || {};
    apiCtx.body = req.body || {};
    apiCtx.input = req.input;
    apiCtx.locale = tr.locale;
    apiCtx.t = tr.t;
    apiCtx.service = req.service
      ? req.service
      : (name, input, opts) =>
          serviceRegistry ? serviceRegistry.call(name, input, req.context || { req, res, db, user: req.user, session: req.session }, opts) : null;
    apiCtx.module = descriptor.module || null;
    apiCtx.config = appOptions;
    apiCtx.logger = req.logger || console;
    apiCtx.db = db;
    apiCtx.user = req.user;
    apiCtx.auth = req.auth;
    apiCtx.session = req.session;
    apiCtx.queue = req.queue || context.queue || null;
    apiCtx.cache = req.cache || context.cache || null;
    apiCtx.flags = req.flags || null;

    ensureRequestMemo(req, apiCtx);

    req.ctx = apiCtx;
    if (res) {
      res.service = apiCtx.service;
      res.input = apiCtx.input;
      res.module = apiCtx.module;
      if (!res.apiResult) {
        res.apiResult = sharedResApiResult;
      }
    }

    // 4. Execute within Ambient Request Context
    return await runWithContext(apiCtx, async () => {
      if (isFieldValidationRequest) {
        if (typeof apiDef.validate === 'function') {
          const customErrs = await apiDef.validate(apiCtx, allowedValidateFields);
          if (customErrs && typeof customErrs === 'object') {
            for (const [k, v] of Object.entries(customErrs)) {
              if (allowedValidateFields.includes(k) && v && !fieldValidationErrors[k]) {
                fieldValidationErrors[k] = String(v);
              }
            }
          }
        }
        const payload = {
          ok: Object.keys(fieldValidationErrors).length === 0,
          valid: Object.keys(fieldValidationErrors).length === 0,
          errors: fieldValidationErrors,
          validatedFields: allowedValidateFields,
        };
        if (res && typeof res.status === 'function' && typeof res.json === 'function') {
          return res.status(200).json(payload);
        }
        return payload;
      }

      const result = await handlerFn(req, res, apiCtx);

      // 5. Auto-respond if handler returned a value and response not yet sent
      if (res && !res.headersSent && !res.writableEnded && !res.finished) {
        if (isApiResultEnvelope(result)) {
          sendApiResult(req, res, result);
          return result;
        }
        if (result !== undefined && typeof res.json === 'function') {
          res.json(result);
          return result;
        }
      }

      return result;
    });
  } catch (err) {
    enrichRouteError(err, descriptor, req);
    throw err;
  }
}

/**
 * Executes an SSR page route pipeline
 * @param {Object} params
 */
async function executePagePipeline(params) {
  const {
    descriptor = {},
    context = {},
    pageDef,
    middlewares = [],
    req,
    res,
    nunjucks,
    njkCandidate,
    hasNjkTemplate,
  } = params;

  try {
    const appOptions = context.options || {};
    const isDev = context.isDev !== undefined
      ? context.isDev
      : (appOptions.isDev !== undefined ? appOptions.isDev : process.env.NODE_ENV === 'development');
    const db = context.db || req.db;
    const serviceRegistry = context.serviceRegistry;
    const pagesDir = context.pagesDir || appOptions.pagesDir || 'pages';

    // 1. Injections
    if (db && !req.db) req.db = db;
    if (!req.service && serviceRegistry) {
      const getServiceContext = (overrideCtx) => {
        const live = {
          ...(req.context || {}),
          req,
          res,
          db: req.db || db,
          user: req.user || req.context?.user,
          auth: req.auth || req.context?.auth,
          session: req.session || req.context?.session,
        };
        return overrideCtx ? { ...live, ...overrideCtx } : live;
      };
      req.service = (name, input, opts) =>
        serviceRegistry.call(name, input, getServiceContext(opts?.ctx), opts);
      req.service.call = req.service;
      req.service.execute = req.service;
      req.service.invalidate = (name, input, ctx) =>
        serviceRegistry.invalidate(name, input, getServiceContext(ctx));
      req.service.clearCache = (name) =>
        serviceRegistry.clearCache(name);
      req.service.invalidateByTag = (tag, serviceName) =>
        serviceRegistry.invalidateByTag(tag, serviceName);
      req.service.invalidateByTags = (tags, serviceName) =>
        serviceRegistry.invalidateByTags(tags, serviceName);
      req.service.invalidateTag = req.service.invalidateByTag;
      req.service.invalidateTags = req.service.invalidateByTags;
    }

    // 2. Build Page Context
    const baseUrl = process.env.BASE_URL || `http://localhost:${process.env.PORT || 7331}`;
    const locale = detectLocale(req);
    appendLocaleVaryHeader(res);

    const defaultLocale = process.env.DEFAULT_LOCALE || 'en';
    const routeDir = descriptor.file
      ? path.dirname(path.isAbsolute(descriptor.file) ? descriptor.file : path.resolve(pagesDir, descriptor.file))
      : '';
    let t;
    const translatorCache = context.translatorCache;
    if (!isDev && translatorCache) {
      const transKey = `${pagesDir}::${routeDir}::${locale}::${defaultLocale}`;
      t = translatorCache.get(transKey);
      if (!t) {
        const translations = loadI18n(pagesDir, routeDir, locale, false);
        const fallbackTranslations = locale !== defaultLocale ? loadI18n(pagesDir, routeDir, defaultLocale, false) : undefined;
        t = createTranslator(translations, {
          locale,
          fallbackTranslations,
          fallbackLocale: defaultLocale,
        });
        translatorCache.set(transKey, t);
      }
    } else {
      const translations = loadI18n(pagesDir, routeDir, locale, isDev);
      const fallbackTranslations = locale !== defaultLocale ? loadI18n(pagesDir, routeDir, defaultLocale, isDev) : undefined;
      t = createTranslator(translations, {
        locale,
        fallbackTranslations,
        fallbackLocale: defaultLocale,
      });
    }

    const fsy = createHelpers({ req, res, baseUrl, locale, t, defaultLocale });
    if (context.pluginManager && typeof context.pluginManager.getHelpers === 'function') {
      Object.assign(fsy, context.pluginManager.getHelpers());
    }

    const pageCtx = {
      req,
      res,
      params: req.params || {},
      query: req.query || {},
      service: req.service
        ? req.service
        : (name, input, opts) =>
            serviceRegistry ? serviceRegistry.call(name, input, req.context || { req, res, db, user: req.user, session: req.session }, opts) : null,
      module: descriptor.module || null,
      config: appOptions,
      logger: req.logger || console,
      redirect: (url, status = 302) => {
        if (res && typeof res.redirect === 'function') {
          res.redirect(status, url);
        }
        return { __redirected: true };
      },
      error: (status = 500, message = 'Page Error') => {
        const err = new Error(message);
        err.status = status;
        throw err;
      },
      earlyHints: (links, cb) => sendEarlyHints(res, links, cb),
      renderStream: (tpl, data = {}, opts = {}) => {
        if (res && typeof res.renderStream === 'function') {
          return res.renderStream(tpl, data, opts);
        }
        const { renderStream } = require('../ssr/stream');
        return renderStream(res, tpl, data, { env: nunjucks, ...opts });
      },
      streamText: (sourceOrCallback, maybeOptions) => {
        if (res && typeof res.streamText === 'function') {
          return res.streamText(sourceOrCallback, maybeOptions);
        }
        const { streamText } = require('../stream/text-stream');
        return streamText(req, res, sourceOrCallback, maybeOptions);
      },
      streamJson: (sourceOrCallback, maybeOptions) => {
        if (res && typeof res.streamJson === 'function') {
          return res.streamJson(sourceOrCallback, maybeOptions);
        }
        const { streamJson } = require('../stream/text-stream');
        return streamJson(req, res, sourceOrCallback, maybeOptions);
      },
      fsy,
      locale,
      t,
      db,
      user: req.user,
      auth: req.auth,
      session: req.session,
      queue: req.queue || context.queue || null,
      cache: req.cache || context.cache || null,
    };

    ensureRequestMemo(req, pageCtx);
    pageCtx.ctx = pageCtx;

    req.ctx = pageCtx;

    // 3. Execute within Ambient Request Context
    return await runWithContext(pageCtx, async () => {
      // 3.0. Cascading folder middlewares (_middleware.js)
      if (descriptor.file && pagesDir) {
        let cascadingMw = [];
        const absPagesDir = path.resolve(pagesDir);
        const relFile = path.isAbsolute(descriptor.file) ? path.relative(absPagesDir, descriptor.file) : descriptor.file;
        if (relFile && !relFile.startsWith('..') && !path.isAbsolute(relFile)) {
          cascadingMw = loadCascadingMiddlewares(absPagesDir, relFile, context.middlewares || {}, isDev);
        }

        if (cascadingMw.length > 0) {
          await runMiddlewares(cascadingMw, req, res);
          if (res && (res.headersSent || res.writableEnded || res.finished)) return;
        }
      }

      // 3.1. Middlewares
      if (middlewares.length > 0) {
        await runMiddlewares(middlewares, req, res);
        if (res && (res.headersSent || res.writableEnded || res.finished)) return;
      }

      // Sync auth/session state populated by cascading or route middlewares
      pageCtx.user = req.user;
      pageCtx.auth = req.auth;
      pageCtx.session = req.session;

      // 4. Early Hints
      const earlyHintsOpt = pageDef.earlyHints !== undefined
        ? pageDef.earlyHints
        : (descriptor.earlyHints !== undefined
            ? descriptor.earlyHints
            : (appOptions && (appOptions.earlyHints ?? appOptions.server?.earlyHints)));

      if (earlyHintsOpt && earlyHintsOpt !== false && res && !res.headersSent && !res.writableEnded && !res.finished) {
        const auto = typeof earlyHintsOpt === 'object' ? (earlyHintsOpt.auto !== false) : Boolean(earlyHintsOpt);
        const linksToSend = [];

        if (Array.isArray(earlyHintsOpt)) {
          linksToSend.push(...earlyHintsOpt);
        } else if (typeof earlyHintsOpt === 'object' && earlyHintsOpt.links) {
          const customLinks = typeof earlyHintsOpt.links === 'function' ? earlyHintsOpt.links(req) : earlyHintsOpt.links;
          if (Array.isArray(customLinks)) linksToSend.push(...customLinks);
          else if (customLinks) linksToSend.push(customLinks);
        }

        if (auto) {
          const assetManager = fsy?.assetManager || getAssetManager();
          if (assetManager && typeof assetManager.getRouteAssetCandidates === 'function') {
            const candidates = assetManager.getRouteAssetCandidates(
              descriptor.source || descriptor.file,
              descriptor.path
            );
            if (Array.isArray(candidates)) {
              for (const cand of candidates) {
                if (typeof assetManager.hasPageCss === 'function' && assetManager.hasPageCss(cand)) {
                  linksToSend.push(assetManager.pageCssUrl(cand));
                  break;
                }
              }
              for (const cand of candidates) {
                if (typeof assetManager.hasPageJs === 'function' && assetManager.hasPageJs(cand)) {
                  linksToSend.push(assetManager.pageJsUrl(cand));
                  break;
                }
              }
            }
          }
        }

        if (linksToSend.length > 0) {
          sendEarlyHints(res, linksToSend);
        }
      }

      // 5. Run load() lifecycle (supports both modern load(ctx) and classic load(req, ctx) signatures)
      let loadedData = {};
      if (typeof pageDef.load === 'function') {
        loadedData = (pageDef.load.length >= 2
          ? await pageDef.load(req, pageCtx)
          : await pageDef.load(pageCtx)) || {};
        if (loadedData.__redirected || (res && (res.headersSent || res.writableEnded || res.finished))) {
          return;
        }
      }

      // 6. Run head() / meta() lifecycle
      let headData = {};
      if (typeof pageDef.head === 'function') {
        headData = (await pageDef.head(loadedData, pageCtx)) || {};
      } else if (typeof pageDef.meta === 'function') {
        headData = (await pageDef.meta(req, { ...pageCtx, data: loadedData })) || {};
      }

      // 7. Check for companion Nunjucks template (non-blocking & cached in non-dev)
      const templateExists = hasNjkTemplate !== undefined && hasNjkTemplate !== null
        ? Boolean(hasNjkTemplate)
        : (njkCandidate ? await checkNjkTemplateExists(njkCandidate, isDev, descriptor) : false);

      if (templateExists && nunjucks) {
        let pageHead = headData;
        let pageAssetsActive = false;
        const pageAssetsOpt = context.pageAssets || (appOptions && appOptions.pageAssets);
        if (pageAssetsOpt) {
          const pageAssetsResolved = resolvePageAssets(pageAssetsOpt);
          if (pageAssetsResolved.enabled) {
            const pageAssetBundle = applyPageAssetsToTemplateData(
              pageAssetsResolved,
              loadedData,
              {
                file: descriptor.source || descriptor.file,
                routePath: descriptor.path,
              },
              fsy?.assetManager || getAssetManager()
            );
            loadedData = pageAssetBundle.data;
            pageHead = {
              ...headData,
              stylesheets: [...(headData.stylesheets || []), ...(pageAssetBundle.pageHead?.stylesheets || [])],
              scripts: [...(headData.scripts || []), ...(pageAssetBundle.pageHead?.scripts || [])],
            };
            pageAssetsActive = true;
          }
        }

        const templateData = {
          ...loadedData,
          head: pageHead,
          pageHead,
          pageAssets: pageAssetsActive || Boolean(loadedData.pageAssets),
          fsy,
          locale,
          t,
          params: req.params,
          query: req.query,
        };

        attachSsrFragmentHelper({
          req,
          res,
          ctx: pageCtx,
          pageMod: pageDef,
          pagePath: descriptor.path || req.path || '/',
          nunjucksEnv: nunjucks,
          fsy,
          getRenderCtx: () => templateData,
        });

        const isStreaming = Boolean(
          pageDef.stream ||
          descriptor.stream ||
          loadedData.__stream ||
          loadedData.stream ||
          loadedData.defer ||
          loadedData.__defer
        );

        const maybeInjectClientI18n = (html) => {
          if (pageDef && pageDef.clientI18n && typeof pageDef.clientI18n === 'object') {
            const clientMessages = selectClientTranslations(
              t.translations,
              t.fallbackTranslations,
              pageDef.clientI18n
            );
            const scriptTag = renderClientI18nScript({
              locale,
              defaultLocale,
              messages: clientMessages,
            });
            return injectClientI18nIntoHtml(html, scriptTag);
          }
          return html;
        };

        if (isStreaming && res && !res.headersSent) {
          const { renderStream } = require('../ssr/stream');
          const streamDefer = loadedData.defer || loadedData.__defer || pageDef.defer || {};
          let clientI18nInjected = false;
          return await renderStream(res, njkCandidate, templateData, {
            env: nunjucks,
            defer: streamDefer,
            status: 200,
            req,
            signal: req?.signal,
            loadingTemplate: pageDef.loadingTemplate || descriptor.loadingTemplate,
            layouts: pageDef.layouts || descriptor.layouts,
            transformHtml: async (html) => {
              let resolved = await resolvePendingSsrFragments(html, req);
              if (!clientI18nInjected) {
                clientI18nInjected = true;
                resolved = maybeInjectClientI18n(resolved);
              }
              return resolved;
            },
          });
        }

        return new Promise((resolve, reject) => {
          nunjucks.render(njkCandidate, templateData, (err, rawHtml) => {
            if (err) return reject(err);
            const finishHtml = (resolvedHtml) => {
              const html = maybeInjectClientI18n(resolvedHtml);
              if (res && !res.headersSent && !res.writableEnded && !res.finished) {
                res.setHeader('Content-Type', 'text/html; charset=utf-8');
                res.send(html);
              }
              resolve(html);
            };
            if (req.__pendingSsrFragments && req.__pendingSsrFragments.length > 0) {
              resolvePendingSsrFragments(rawHtml, req).then(finishHtml).catch(reject);
            } else {
              finishHtml(rawHtml);
            }
          });
        });
      }

      // 8. Render via definePage render() method
      if (typeof pageDef.render === 'function') {
        let html = await pageDef.render(loadedData, pageCtx);
        if (typeof html === 'string' && pageDef.clientI18n && typeof pageDef.clientI18n === 'object') {
          const clientMessages = selectClientTranslations(
            t.translations,
            t.fallbackTranslations,
            pageDef.clientI18n
          );
          html = injectClientI18nIntoHtml(
            html,
            renderClientI18nScript({ locale, defaultLocale, messages: clientMessages })
          );
        }
        if (res && !res.headersSent && !res.writableEnded && !res.finished) {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          return res.send(html);
        }
        return html;
      }

      // Guard against defineApi({ handler }) accidentally placed outside pages/api/
      if (
        typeof pageDef.handler === 'function' &&
        typeof pageDef.load !== 'function'
      ) {
        const { ConfigurationError } = require('../errors');
        throw new ConfigurationError(
          `Page route "${descriptor.path || descriptor.source || 'unknown'}" exports handler() (defineApi) outside pages/api/. Move it under pages/api/ or export load()/render() for an SSR page.`
        );
      }

      // 9. Fallback: if json or data
      if (typeof loadedData === 'object' && loadedData !== null) {
        if (res && !res.headersSent && !res.writableEnded && !res.finished && typeof res.json === 'function') {
          return res.json(loadedData);
        }
        return loadedData;
      }

      if (res && !res.headersSent && !res.writableEnded && !res.finished && typeof res.send === 'function') {
        return res.send(String(loadedData));
      }
      return String(loadedData);
    });
  } catch (err) {
    enrichRouteError(err, descriptor, req);
    throw err;
  }
}

module.exports = {
  createPipelineRunner,
  runMiddlewares,
  enrichRouteError,
  validateRequestInput,
  executeApiPipeline,
  executePagePipeline,
};
