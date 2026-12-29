'use strict';

/**
 * Webspresso - Console Expression Evaluator
 * Evaluates JavaScript expressions or statements in the Webspresso context with top-level await support
 * @module core/console/eval
 */

const vm = require('vm');
const util = require('util');
const { buildConsoleContext } = require('./context');

function wrapBlock(code) {
  const lines = code.trim().split('\n');
  const lastLine = lines[lines.length - 1].trim();
  const isStatementKeyword = /^(return|const|let|var|throw|if|while|for|function|class|try|switch|import|export)\b/.test(lastLine);
  if (!isStatementKeyword && lastLine.length > 0) {
    let expr = lastLine;
    while (expr.endsWith(';')) {
      expr = expr.slice(0, -1);
    }
    lines[lines.length - 1] = `return (${expr});`;
  }
  return lines.join('\n');
}

/**
 * Evaluate JavaScript code in the Webspresso console context and return the result
 * @param {string} code - JavaScript code or expression
 * @param {Object} [options] - Options passed to buildConsoleContext
 * @param {number} [options.timeoutMs] - Optional execution timeout in milliseconds
 * @returns {Promise<{ result: any, output: string, error?: Error }>}
 */
async function evaluateInConsole(code, options = {}) {
  const { context, teardown } = await buildConsoleContext(options);
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
    ? options.timeoutMs
    : undefined;
  let timer = null;

  try {
    const sandbox = {
      console,
      process,
      Buffer,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      AbortController,
      AbortSignal,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      setImmediate,
      clearImmediate,
      ...(typeof structuredClone === 'function' ? { structuredClone } : {}),
      ...(typeof fetch === 'function' ? { fetch } : {}),
      ...context,
    };
    vm.createContext(sandbox);

    const vmOpts = timeoutMs ? { timeout: timeoutMs } : undefined;
    const trimmed = code.trim();

    let evalPromise;
    try {
      // 1. Try as a single expression with implicit return
      const exprWrapper = `(async () => {\n  return (${trimmed});\n})()`;
      evalPromise = Promise.resolve(vm.runInContext(exprWrapper, sandbox, vmOpts));
    } catch (syntaxErr) {
      if (syntaxErr?.name === 'SyntaxError' || syntaxErr instanceof SyntaxError) {
        // 2. Fall back to multi-statement block
        const blockWrapper = `(async () => {\n${wrapBlock(trimmed)}\n})()`;
        evalPromise = Promise.resolve(vm.runInContext(blockWrapper, sandbox, vmOpts));
      } else {
        throw syntaxErr;
      }
    }

    let result;
    if (timeoutMs) {
      evalPromise.catch(() => {});
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Console evaluation timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer?.unref === 'function') timer.unref();
      });
      result = await Promise.race([evalPromise, timeoutPromise]);
    } else {
      result = await evalPromise;
    }

    const output = util.inspect(result, {
      depth: 4,
      colors: options.useColors !== false,
      compact: false,
    });

    return { result, output };
  } catch (error) {
    return { error, output: null };
  } finally {
    if (timer) clearTimeout(timer);
    await teardown();
  }
}

module.exports = {
  evaluateInConsole,
};
