/**
 * Zod v3 & v4 Introspection Helpers
 * Provides a unified abstraction over Zod v3 (`_def.typeName`) and Zod v4 (`_zod.def.type`)
 * for ORM column inference, TypeGen, API TypeGen, and OpenAPI/MCP JSON Schema generation.
 * @module core/validation/zod-introspect
 */

const z = require('zod');

const V4_TYPE_MAP = Object.freeze({
  string: 'ZodString',
  number: 'ZodNumber',
  boolean: 'ZodBoolean',
  date: 'ZodDate',
  bigint: 'ZodBigInt',
  any: 'ZodAny',
  unknown: 'ZodUnknown',
  never: 'ZodNever',
  undefined: 'ZodUndefined',
  void: 'ZodVoid',
  null: 'ZodNull',
  nan: 'ZodNaN',
  symbol: 'ZodSymbol',
  file: 'ZodFile',
  literal: 'ZodLiteral',
  enum: 'ZodEnum',
  array: 'ZodArray',
  optional: 'ZodOptional',
  nullable: 'ZodNullable',
  default: 'ZodDefault',
  prefault: 'ZodDefault',
  transform: 'ZodEffects',
  pipe: 'ZodPipeline',
  union: 'ZodUnion',
  intersection: 'ZodIntersection',
  lazy: 'ZodLazy',
  custom: 'ZodCustom',
  promise: 'ZodPromise',
  object: 'ZodObject',
  record: 'ZodRecord',
  tuple: 'ZodTuple',
  set: 'ZodSet',
  map: 'ZodMap',
  nonoptional: 'ZodNonOptional',
  readonly: 'ZodReadonly',
  catch: 'ZodCatch',
});

const INT_FORMATS = new Set(['safeint', 'int32', 'uint32', 'int64', 'uint64']);

const WRAPPER_TYPE_NAMES = new Set([
  'ZodOptional',
  'ZodDefault',
  'ZodNullable',
  'ZodEffects',
  'ZodPipeline',
  'ZodReadonly',
  'ZodCatch',
  'ZodNonOptional',
  'ZodLazy',
]);

function getZodDef(schema) {
  if (!schema || typeof schema !== 'object') return null;
  return (schema._zod && schema._zod.def) || schema._def || null;
}

function getZodTypeName(schema) {
  const def = getZodDef(schema);
  if (!def) return null;
  if (def.typeName) return def.typeName;
  if (typeof def.type === 'string') {
    return V4_TYPE_MAP[def.type] || null;
  }
  return null;
}

function isZodSchema(val) {
  return Boolean(val && typeof val === 'object' && (val._zod || val._def) && typeof val.safeParse === 'function');
}

function getZodInner(schema) {
  const def = getZodDef(schema);
  if (!def) return null;
  if (def.innerType) return def.innerType;
  if (def.schema) return def.schema;
  if (def.in) return def.in;
  if (typeof def.getter === 'function') {
    try {
      return def.getter();
    } catch {
      return null;
    }
  }
  return null;
}

function unwrapZodSchema(schema) {
  let current = schema;
  const seen = new WeakSet();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const typeName = getZodTypeName(current);
    if (!WRAPPER_TYPE_NAMES.has(typeName)) {
      return current;
    }
    const inner = getZodInner(current);
    if (!inner) return current;
    current = inner;
  }
  return current;
}

function getZodPipeOut(schema) {
  const def = getZodDef(schema);
  if (!def) return null;
  return def.out || null;
}

function getZodArrayElement(schema) {
  const def = getZodDef(schema);
  if (!def) return null;
  if (def.element) return def.element;
  if (def.type && typeof def.type === 'object') return def.type;
  return null;
}

function getZodObjectShape(schema) {
  if (!schema || typeof schema !== 'object') return {};
  if (typeof schema.shape === 'object' && schema.shape !== null) return schema.shape;
  const def = getZodDef(schema);
  if (!def) return {};
  if (typeof def.shape === 'function') return def.shape() || {};
  if (typeof def.shape === 'object' && def.shape !== null) return def.shape;
  return {};
}

function getZodEnumValues(schema) {
  const def = getZodDef(schema);
  if (!def) return [];
  if (Array.isArray(def.values)) return def.values;
  if (def.entries && typeof def.entries === 'object') return Object.values(def.entries);
  if (def.values && typeof def.values === 'object') return Object.values(def.values);
  return [];
}

function getZodLiteralValues(schema) {
  const def = getZodDef(schema);
  if (!def) return [];
  if (Array.isArray(def.values)) return [...def.values];
  if (def.value !== undefined) return [def.value];
  return [];
}

function getZodLiteralValue(schema) {
  const values = getZodLiteralValues(schema);
  return values.length > 0 ? values[0] : undefined;
}

function isZodInt(schema) {
  const def = getZodDef(schema);
  if (!def) return false;
  if (typeof def.format === 'string' && INT_FORMATS.has(def.format)) return true;
  if (!Array.isArray(def.checks)) return false;
  return def.checks.some((c) => {
    if (!c) return false;
    if (c.kind === 'int') return true;
    const cDef = c._zod && c._zod.def;
    return Boolean(
      cDef &&
      (cDef.check === 'number_format' || cDef.check === 'bigint_format') &&
      typeof cDef.format === 'string' &&
      INT_FORMATS.has(cDef.format)
    );
  });
}

function isZodCoerced(schema) {
  const def = getZodDef(schema);
  return Boolean(def && def.coerce);
}

/**
 * Resolve `#/$defs/<name>` and `#/definitions/<name>` references inline
 * and strip `$defs` / `definitions` containers for OpenAPI 3.0 inline compatibility.
 * Guards against circular references using an active resolution stack.
 * @param {object} rootSchema
 * @returns {object}
 */
function inlineJsonSchemaDefs(rootSchema) {
  if (!rootSchema || typeof rootSchema !== 'object') return rootSchema;

  const hasDollarDefs = rootSchema.$defs && typeof rootSchema.$defs === 'object';
  const hasDefinitions = rootSchema.definitions && typeof rootSchema.definitions === 'object';
  if (!hasDollarDefs && !hasDefinitions) {
    return rootSchema;
  }

  const defs = {
    ...(hasDefinitions ? rootSchema.definitions : {}),
    ...(hasDollarDefs ? rootSchema.$defs : {}),
  };

  delete rootSchema.$defs;
  delete rootSchema.definitions;

  const decodePointerSegment = (seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~');

  function resolveNode(node, resolving) {
    if (node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) {
      return node.map((item) => resolveNode(item, resolving));
    }

    if (typeof node.$ref === 'string') {
      const match = node.$ref.match(/^#\/(?:\$defs|definitions)\/(.+)$/);
      if (match) {
        const refName = decodePointerSegment(match[1]);
        if (Object.prototype.hasOwnProperty.call(defs, refName)) {
          if (resolving.has(refName)) {
            return {};
          }
          const nextResolving = new Set(resolving);
          nextResolving.add(refName);
          const resolvedDef = resolveNode(defs[refName], nextResolving);

          const siblingKeys = Object.keys(node).filter((k) => k !== '$ref');
          if (siblingKeys.length === 0) {
            return resolvedDef;
          }
          const merged = { ...(resolvedDef && typeof resolvedDef === 'object' ? resolvedDef : {}) };
          for (const k of siblingKeys) {
            merged[k] = resolveNode(node[k], resolving);
          }
          return merged;
        }
      }
    }

    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = resolveNode(v, resolving);
    }
    return out;
  }

  return resolveNode(rootSchema, new Set());
}

function zodToJsonSchemaCompat(schema, options = {}) {
  if (!schema || !isZodSchema(schema)) {
    return {};
  }
  if (typeof z.toJSONSchema !== 'function') {
    return {};
  }

  const target = (options.target === 'openApi3' || options.target === 'openapi-3.0')
    ? 'openapi-3.0'
    : (options.target || 'draft-7');

  const toJsonOpts = {
    target,
    unrepresentable: options.unrepresentable || 'any',
    reused: options.reused || 'inline',
  };
  if (options.io) {
    toJsonOpts.io = options.io;
  }

  let jsonSchema;
  try {
    jsonSchema = z.toJSONSchema(schema, toJsonOpts);
  } catch (_) {
    if (toJsonOpts.io !== 'input') {
      try {
        jsonSchema = z.toJSONSchema(schema, { ...toJsonOpts, io: 'input' });
      } catch (__) {
        return {};
      }
    } else {
      return {};
    }
  }

  if (!jsonSchema || typeof jsonSchema !== 'object') {
    return {};
  }

  delete jsonSchema.$schema;

  if (options.inlineDefs !== false) {
    jsonSchema = inlineJsonSchemaDefs(jsonSchema);
  }

  return jsonSchema;
}

/**
 * Apply Zod v3 compatibility shims onto Zod v4 prototypes (idempotent).
 * - Exposes `ZodError.prototype.errors` -> `this.issues`
 */
function ensureZodCompat(zodModule = z) {
  if (!zodModule) return;

  const sampleError = typeof zodModule.string === 'function'
    ? zodModule.string().safeParse(123)?.error
    : null;
  const errProtos = [
    sampleError ? Object.getPrototypeOf(sampleError) : null,
    zodModule.ZodError?.prototype,
  ];
  for (const errProto of errProtos) {
    if (errProto && !Object.getOwnPropertyDescriptor(errProto, 'errors')) {
      Object.defineProperty(errProto, 'errors', {
        get() {
          return this.issues;
        },
        configurable: true,
      });
    }
  }
}

module.exports = {
  getZodDef,
  getZodTypeName,
  isZodSchema,
  getZodInner,
  unwrapZodSchema,
  getZodPipeOut,
  getZodArrayElement,
  getZodObjectShape,
  getZodEnumValues,
  getZodLiteralValue,
  getZodLiteralValues,
  isZodInt,
  isZodCoerced,
  inlineJsonSchemaDefs,
  zodToJsonSchemaCompat,
  ensureZodCompat,
};

