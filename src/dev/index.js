'use strict';

/**
 * Webspresso Development & DX Tooling
 * Built-in banner, route table introspection, request profiler, and N+1 query detection
 * @module src/dev
 */

const { colors, createColors, stripAnsi, isColorSupported } = require('./colors');
const {
  formatRouteTable,
  collectBannerSummary,
  formatDevBanner,
  printDevBanner,
} = require('./banner');
const {
  profilerStorage,
  attachProfilerToKnex,
  extractTableFromSql,
  detectNPlusOne,
  formatRequestLog,
  createDevProfilerMiddleware,
} = require('./profiler');

let _typegen = null;
function getTypegen() {
  if (!_typegen) {
    _typegen = require('./typegen');
  }
  return _typegen;
}

const exportsObj = {
  // Colors & ANSI
  colors,
  createColors,
  stripAnsi,
  isColorSupported,

  // Banner & Route Table
  formatRouteTable,
  collectBannerSummary,
  formatDevBanner,
  printDevBanner,

  // Profiler & N+1 Detection
  profilerStorage,
  attachProfilerToKnex,
  extractTableFromSql,
  detectNPlusOne,
  formatRequestLog,
  createDevProfilerMiddleware,
};

for (const key of [
  'zodToTsType',
  'collectModelMetadata',
  'collectServiceMetadata',
  'collectRouteMetadata',
  'collectApiRouteContracts',
  'generateDeclarationCode',
  'generateApiDeclarationCode',
  'checkTemplateFormContracts',
  'generateTypes',
]) {
  Object.defineProperty(exportsObj, key, {
    enumerable: true,
    configurable: true,
    get() {
      return getTypegen()[key];
    },
  });
}

module.exports = exportsObj;
