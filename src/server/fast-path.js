/**
 * Fast-Path Static & Dynamic Route Dispatcher (O(1) static + LRU dynamic route cache)
 * Extracted from src/server.js for modular maintainability.
 *
 * Eliminates Express linear layer regex matching (`matchLayer`) for static, dynamic,
 * and cached 404 routes while preserving Express async rejection handling and middleware order.
 *
 * @module src/server/fast-path
 */

const { escapeRegExp } = require('../../core/utils/regex');

/**
 * Wrap a route/middleware handler to forward rejected promises and sync throws to `next(err)`.
 * @param {Function} fn
 * @returns {Function}
 */
function wrapAsync(fn) {
  if (typeof fn !== 'function') return fn;
  if (fn._isWrappedAsync) return fn;
  let wrapped;
  if (fn.length === 4) {
    wrapped = function(err, req, res, next) {
      try {
        const ret = fn.call(this, err, req, res, next);
        if (ret && ret.then) {
          ret.catch(next);
        }
        return ret;
      } catch (syncErr) {
        return next(syncErr);
      }
    };
  } else {
    wrapped = function(req, res, next) {
      try {
        const ret = fn.call(this, req, res, next);
        if (ret && ret.then) {
          ret.catch(next);
        }
        return ret;
      } catch (syncErr) {
        return next(syncErr);
      }
    };
  }
  wrapped._isWrappedAsync = true;
  return wrapped;
}

/**
 * Execute an array of Express-compatible handlers sequentially with async rejection forwarding.
 */
function dispatchFastPath(handlers, req, res, next) {
  if (handlers.length === 1) {
    try {
      const ret = handlers[0](req, res, next);
      if (ret && typeof ret.then === 'function') {
        ret.catch(next);
      }
    } catch (e) {
      next(e);
    }
    return;
  }
  let idx = 0;
  function runNext(err) {
    if (err) return next(err);
    if (idx >= handlers.length) return next();
    const fn = handlers[idx++];
    try {
      const ret = fn(req, res, runNext);
      if (ret && typeof ret.then === 'function') {
        ret.catch(runNext);
      }
    } catch (e) {
      runNext(e);
    }
  }
  runNext();
}

/**
 * Extract decoded URL parameter values from a compiled RegExp match.
 */
function extractRouteParams(paramNames, match) {
  const params = {};
  for (let i = 0; i < paramNames.length; i++) {
    const val = match[i + 1];
    if (val !== undefined) {
      if (typeof val === 'string' && val.includes('%')) {
        try {
          params[paramNames[i]] = decodeURIComponent(val);
        } catch (_) {
          params[paramNames[i]] = val;
        }
      } else {
        params[paramNames[i]] = val;
      }
    }
  }
  return params;
}

/**
 * Compile a parameterized route pattern (e.g. `/users/:id`) into a RegExp and parameter list.
 */
function compileRoutePattern(pattern) {
  if (typeof pattern !== 'string') return null;
  if (pattern === '*' || pattern === '/*' || pattern === '') return null;
  if (pattern.includes('(') || pattern.includes(')')) return null;

  const paramNames = [];
  const parts = pattern.split('/');
  let regexStr = '^';
  let hasWildcard = false;

  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    regexStr += '\\/';
    if (part.startsWith(':')) {
      const isOptional = part.endsWith('?');
      const name = isOptional ? part.slice(1, -1) : part.slice(1);
      paramNames.push(name);
      regexStr += isOptional ? '([^/]+)?' : '([^/]+)';
    } else if (part.startsWith('*')) {
      const name = part.slice(1) || '0';
      paramNames.push(name);
      regexStr += '(.*)';
      hasWildcard = true;
    } else {
      regexStr += escapeRegExp(part);
    }
  }

  if (regexStr === '^') {
    regexStr = '^\\/?$';
  } else {
    regexStr += '\\/?$';
  }

  return {
    pattern,
    regex: new RegExp(regexStr),
    paramNames,
    hasWildcard,
  };
}

/**
 * Install fast-path static/dynamic routing and async error wrapping on an Express app.
 *
 * @param {import('express').Express} app
 * @returns {{ mountDispatcher: () => void, sealPostRoutes: () => void, wrapAsync: Function }}
 */
function createFastPathRouter(app) {
  const fastPathStaticByMethod = {
    GET: new Map(),
    POST: new Map(),
    PUT: new Map(),
    DELETE: new Map(),
    PATCH: new Map(),
    HEAD: new Map(),
    OPTIONS: new Map(),
  };
  const fastPathStaticMap = new Map();
  app.fastPathStaticMap = fastPathStaticMap;
  app.fastPathStaticByMethod = fastPathStaticByMethod;

  const dynamicRouteList = [];
  const dynamicRouteMap = new Map();
  const dynamicRouteLookupCache = new Map();
  const prefixMiddlewares = [];
  const MAX_DYNAMIC_CACHE_SIZE = 2000;
  const NOT_FOUND_SENTINEL = Symbol('NOT_FOUND');

  app.dynamicRouteList = dynamicRouteList;
  app.dynamicRouteLookupCache = dynamicRouteLookupCache;

  function getDynamicCache(key) {
    const val = dynamicRouteLookupCache.get(key);
    if (!val) return undefined;
    dynamicRouteLookupCache.delete(key);
    dynamicRouteLookupCache.set(key, val);
    return val;
  }

  function setDynamicCache(key, val) {
    if (dynamicRouteLookupCache.size >= MAX_DYNAMIC_CACHE_SIZE) {
      const oldestKey = dynamicRouteLookupCache.keys().next().value;
      dynamicRouteLookupCache.delete(oldestKey);
    }
    dynamicRouteLookupCache.set(key, val);
  }

  let fastPathMounted = false;
  let postRoutesSealed = false;

  // Wrap routing methods on app to catch uncaught async errors and register fast-path static and dynamic routes
  const HTTP_METHODS = ['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'all'];
  for (const method of HTTP_METHODS) {
    const origMethod = app[method];
    if (typeof origMethod === 'function') {
      const isGetMethod = method === 'get';
      app[method] = function(routePath) {
        if (arguments.length === 1) {
          return isGetMethod ? this.settings[routePath] : origMethod.call(this, routePath);
        }
        const handlers = new Array(arguments.length - 1);
        for (let i = 1; i < arguments.length; i++) {
          handlers[i - 1] = arguments[i];
        }
        const flatHandlers = handlers.flat();
        const wrappedHandlers = flatHandlers.map((h) => wrapAsync(h));
        const registeredEntries = [];

        const normPath = (typeof routePath === 'string' && routePath.length > 1 && routePath.endsWith('/'))
          ? routePath.slice(0, -1)
          : routePath;

        // Fast-path static registration for literal string paths without dynamic parameters or regex
        if (
          typeof normPath === 'string' &&
          normPath.length > 0 &&
          !normPath.includes(':') &&
          !normPath.includes('*') &&
          !normPath.includes('(') &&
          !normPath.includes(')') &&
          !normPath.includes('?')
        ) {
          const uMethod = method.toUpperCase();
          const routeInfo = { path: normPath, methods: { [method.toLowerCase()]: true } };
          const registerStatic = (m) => {
            const key = `${m} ${normPath}`;
            let methodMap = fastPathStaticByMethod[m];
            if (!methodMap) {
              methodMap = new Map();
              fastPathStaticByMethod[m] = methodMap;
            }
            const existing = methodMap.get(normPath);
            if (existing) {
              existing.handlers.push(...flatHandlers);
              registeredEntries.push(existing);
            } else {
              const entry = {
                path: normPath,
                handlers: [...flatHandlers],
                routeInfo,
              };
              methodMap.set(normPath, entry);
              fastPathStaticMap.set(key, entry);
              registeredEntries.push(entry);
            }
          };

          if (uMethod === 'ALL') {
            for (const m of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']) {
              registerStatic(m);
            }
          } else {
            registerStatic(uMethod);
          }
          dynamicRouteLookupCache.clear();
        } else if (
          typeof routePath === 'string' &&
          routePath.length > 0 &&
          (routePath.includes(':') || routePath.includes('*')) &&
          routePath !== '*' &&
          routePath !== '/*' &&
          !routePath.includes('(') &&
          !routePath.includes(')')
        ) {
          const compiled = compileRoutePattern(routePath);
          if (compiled) {
            const uMethod = method.toUpperCase();
            const routeInfo = { path: routePath, methods: { [method.toLowerCase()]: true } };
            const registerDynamic = (m) => {
              const key = `${m} ${routePath}`;
              const existing = dynamicRouteMap.get(key);
              if (existing) {
                existing.handlers.push(...flatHandlers);
                registeredEntries.push(existing);
              } else {
                const entry = {
                  method: m,
                  path: routePath,
                  compiled,
                  handlers: [...flatHandlers],
                  routeInfo,
                };
                dynamicRouteMap.set(key, entry);
                dynamicRouteList.push(entry);
                registeredEntries.push(entry);
              }
            };

            if (uMethod === 'ALL') {
              for (const m of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']) {
                registerDynamic(m);
              }
            } else {
              registerDynamic(uMethod);
            }
            dynamicRouteLookupCache.clear();
          }
        }

        if (registeredEntries.length > 0) {
          const entrySet = new Set(registeredEntries);
          const skipIfFastPathHandled = function(req, res, next) {
            if (req.__webspressoFastPathEntry && entrySet.has(req.__webspressoFastPathEntry)) {
              return next('route');
            }
            return next();
          };
          return origMethod.call(this, routePath, skipIfFastPathHandled, ...wrappedHandlers);
        }

        return origMethod.call(this, routePath, ...wrappedHandlers);
      };
    }
  }

  // Wrap app.use to track middlewares registered AFTER fastPathDispatcher so they execute
  // without double-running middlewares that Express already executed prior to fastPathDispatcher.
  const origAppUse = app.use.bind(app);
  app.use = function(pathOrHandler, ...handlers) {
    if (fastPathMounted && !postRoutesSealed) {
      const mountMatchers = [];
      let rawHandlers = [];
      const normalizeStrPrefix = (p) => (p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p);

      if (typeof pathOrHandler === 'string' && handlers.length > 0) {
        mountMatchers.push({ prefix: normalizeStrPrefix(pathOrHandler) });
        rawHandlers = handlers.flat();
      } else if (pathOrHandler instanceof RegExp && handlers.length > 0) {
        mountMatchers.push({ regex: pathOrHandler });
        rawHandlers = handlers.flat();
      } else if (
        Array.isArray(pathOrHandler) &&
        handlers.length > 0 &&
        pathOrHandler.every((p) => typeof p === 'string' || p instanceof RegExp)
      ) {
        for (const p of pathOrHandler) {
          if (typeof p === 'string') mountMatchers.push({ prefix: normalizeStrPrefix(p) });
          else if (p instanceof RegExp) mountMatchers.push({ regex: p });
        }
        rawHandlers = handlers.flat();
      } else if (typeof pathOrHandler === 'function' || Array.isArray(pathOrHandler)) {
        mountMatchers.push({ prefix: '/' });
        rawHandlers = [pathOrHandler, ...handlers].flat();
      }

      if (mountMatchers.length > 0 && rawHandlers.length > 0) {
        const hasSubRouter = rawHandlers.some((h) => h && h.handle && Array.isArray(h.stack));
        // Filter out sub-routers (which need Express prefix trimming) and 4-arg error handlers
        const actualMiddlewares = rawHandlers.filter(
          (h) => typeof h === 'function' && h.length < 4 && !(h.handle && Array.isArray(h.stack))
        );
        for (const matcher of mountMatchers) {
          if (hasSubRouter) {
            prefixMiddlewares.push({ ...matcher, bypassFastPath: true, handlers: [] });
          } else if (actualMiddlewares.length > 0) {
            prefixMiddlewares.push({
              ...matcher,
              handlers: actualMiddlewares.map((h) => wrapAsync(h)),
            });
          }
        }
      }
    }
    return origAppUse(pathOrHandler, ...handlers);
  };

  function matchesPrefixMiddleware(pm, pathname) {
    if (pm.regex) {
      if (pm.regex.global || pm.regex.sticky) pm.regex.lastIndex = 0;
      return pm.regex.test(pathname);
    }
    return pm.prefix === '/' || pathname === pm.prefix || pathname.startsWith(pm.prefix + '/');
  }

  function getHandlersWithMiddlewares(routeHandlers, pathname) {
    if (prefixMiddlewares.length === 0) return routeHandlers;
    const applicable = [];
    for (let i = 0; i < prefixMiddlewares.length; i++) {
      const pm = prefixMiddlewares[i];
      if (matchesPrefixMiddleware(pm, pathname)) {
        if (pm.bypassFastPath) return null;
        applicable.push(...pm.handlers);
      }
    }
    return applicable.length > 0 ? [...applicable, ...routeHandlers] : routeHandlers;
  }

  function mountDispatcher() {
    origAppUse(function fastPathDispatcher(req, res, next) {
      const rawUrl = req.url;
      let rawPath;
      if (rawUrl && rawUrl.charCodeAt(0) === 47) {
        const qIdx = rawUrl.indexOf('?');
        rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
      } else {
        rawPath = req.path || '/';
      }
      const pathname = rawPath.length > 1 && rawPath.charCodeAt(rawPath.length - 1) === 47 ? rawPath.slice(0, -1) : rawPath;
      const method = req.method ? req.method.toUpperCase() : 'GET';
      const hasPrefixMw = prefixMiddlewares.length > 0;

      // 1. Static fast-path (O(1) partitioned by method - zero string concat)
      const methodMap = fastPathStaticByMethod[method];
      let entry = methodMap ? methodMap.get(pathname) : undefined;
      if (!entry && method === 'HEAD') {
        entry = fastPathStaticByMethod.GET ? fastPathStaticByMethod.GET.get(pathname) : undefined;
      }
      if (entry) {
        const combined = hasPrefixMw ? getHandlersWithMiddlewares(entry.handlers, pathname) : entry.handlers;
        if (combined === null) return next();
        if (!req.params) req.params = {};
        req.route = entry.routeInfo;
        req.__webspressoFastPathEntry = entry;
        return dispatchFastPath(combined, req, res, next);
      }

      // 2. Dynamic route fast-path with LRU caching
      if (dynamicRouteList.length > 0) {
        const cacheKey = `${method} ${pathname}`;
        const cached = getDynamicCache(cacheKey);

        if (cached === NOT_FOUND_SENTINEL) {
          return next();
        }

        if (cached) {
          const combined = hasPrefixMw ? getHandlersWithMiddlewares(cached.entry.handlers, pathname) : cached.entry.handlers;
          if (combined === null) return next();
          req.params = Object.assign({}, cached.params);
          req.route = cached.entry.routeInfo;
          req.__webspressoFastPathEntry = cached.entry;
          return dispatchFastPath(combined, req, res, next);
        }

        if (method === 'HEAD') {
          const cachedGet = getDynamicCache(`GET ${pathname}`);
          if (cachedGet && cachedGet !== NOT_FOUND_SENTINEL) {
            const combined = hasPrefixMw ? getHandlersWithMiddlewares(cachedGet.entry.handlers, pathname) : cachedGet.entry.handlers;
            if (combined === null) return next();
            req.params = Object.assign({}, cachedGet.params);
            req.route = cachedGet.entry.routeInfo;
            req.__webspressoFastPathEntry = cachedGet.entry;
            return dispatchFastPath(combined, req, res, next);
          }
        }

        // Linear pattern scan over registered dynamic routes (only once per unique pathname)
        for (let i = 0; i < dynamicRouteList.length; i++) {
          const dynEntry = dynamicRouteList[i];
          if (dynEntry.method !== method && !(method === 'HEAD' && dynEntry.method === 'GET')) {
            continue;
          }

          const match = dynEntry.compiled.regex.exec(pathname);
          if (match) {
            const params = extractRouteParams(dynEntry.compiled.paramNames, match);
            setDynamicCache(cacheKey, { entry: dynEntry, params });

            const combined = hasPrefixMw ? getHandlersWithMiddlewares(dynEntry.handlers, pathname) : dynEntry.handlers;
            if (combined === null) return next();
            req.params = Object.assign({}, params);
            req.route = dynEntry.routeInfo;
            req.__webspressoFastPathEntry = dynEntry;
            return dispatchFastPath(combined, req, res, next);
          }
        }

        // Memoize as not found so subsequent requests for this path bypass regex scanning
        setDynamicCache(cacheKey, NOT_FOUND_SENTINEL);
      }

      next();
    });
    fastPathMounted = true;
  }

  function sealPostRoutes() {
    postRoutesSealed = true;
  }

  return {
    mountDispatcher,
    sealPostRoutes,
    wrapAsync,
  };
}

module.exports = {
  createFastPathRouter,
  wrapAsync,
  dispatchFastPath,
  extractRouteParams,
  compileRoutePattern,
};
