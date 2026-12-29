/**
 * Content field type registry — validate and normalize values per field type.
 * @module core/content/field-types
 */

const { z } = require('zod');

const ISO_DATE_SCHEMA = typeof z.iso?.date === 'function'
  ? z.iso.date()
  : z.string().date();

let sanitizeHtmlLib = null;
try {
  sanitizeHtmlLib = require('sanitize-html');
} catch {
  sanitizeHtmlLib = null;
}

const ALLOWED_URL_PROTOCOLS = new Set(['http:', 'https:']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * Default HTML sanitizer for rich-text fields (prevents Stored XSS).
 * @param {string} html
 * @returns {string}
 */
function defaultSanitizeRichHtml(html) {
  if (typeof html !== 'string' || !html) return '';
  if (sanitizeHtmlLib) {
    return sanitizeHtmlLib(html, {
      allowedTags: sanitizeHtmlLib.defaults.allowedTags.concat(['img', 'h1', 'h2', 'span']),
      allowedAttributes: {
        ...sanitizeHtmlLib.defaults.allowedAttributes,
        '*': ['class'],
        a: ['href', 'name', 'target', 'rel'],
        img: ['src', 'alt', 'title', 'width', 'height'],
      },
      allowedSchemes: ['http', 'https', 'mailto'],
      allowedSchemesByTag: {
        img: ['http', 'https'],
      },
      allowProtocolRelative: false,
    });
  }
  // Safe fallback if sanitize-html is unavailable: escape HTML metacharacters linearly
  return html
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Validate URL or image path against safe protocol allowlist (http:, https:, or safe relative paths).
 * Blocks javascript:, data:, vbscript:, file:, protocol-relative //, and control-character bypasses.
 * @param {string} trimmed
 * @param {'url'|'image'} fieldType
 * @param {string} fieldName
 */
function assertSafeUrl(trimmed, fieldType, fieldName) {
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`Field "${fieldName}" contains disallowed control characters`);
  }

  // Reject protocol-relative URLs (//evil.com or /\evil.com)
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\') || trimmed.startsWith('\\')) {
    throw new Error(`Field "${fieldName}" must use http:, https:, or a safe relative path`);
  }

  // Allow safe relative paths (/path, ./path, ../path, #anchor, ?query)
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('?')
  ) {
    return;
  }

  // Check absolute URL with protocol allowlist
  if (SCHEME_PREFIX_RE.test(trimmed)) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Field "${fieldName}" must be a valid URL`);
    }
    if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol)) {
      throw new Error(`Field "${fieldName}" has disallowed URL protocol "${parsed.protocol}"`);
    }
    return;
  }

  // Bare relative path (no scheme colon)
  if (fieldType === 'image') {
    // Disallow colons before first slash to prevent malformed scheme tricks
    const firstSlash = trimmed.indexOf('/');
    const head = firstSlash === -1 ? trimmed : trimmed.slice(0, firstSlash);
    if (head.includes(':')) {
      throw new Error(`Field "${fieldName}" must use http:, https:, or a safe relative path`);
    }
    return;
  }

  // For 'url' fields, non-relative strings must be valid http(s) URLs
  throw new Error(`Field "${fieldName}" must be a valid URL`);
}

/** @type {Set<string>} */
const FIELD_TYPES = new Set([
  'text',
  'textarea',
  'rich-text',
  'number',
  'boolean',
  'image',
  'url',
  'date',
  'select',
  'repeater',
]);

/**
 * @param {string} type
 * @returns {boolean}
 */
function isValidFieldType(type) {
  return FIELD_TYPES.has(type);
}

/**
 * @param {unknown} value
 * @param {import('./types').ContentFieldDefinition} field
 * @param {{ sanitizeRichHtml?: (v: string) => string }} [options]
 * @returns {unknown}
 */
function normalizeFieldValue(value, field, options = {}) {
  if (value === undefined || value === null) {
    if (field.required) {
      throw new Error(`Field "${field.name}" is required`);
    }
    return field.type === 'repeater' ? [] : null;
  }

  switch (field.type) {
    case 'text':
    case 'textarea':
      if (typeof value !== 'string') {
        throw new Error(`Field "${field.name}" must be a string`);
      }
      return value;

    case 'rich-text': {
      if (typeof value !== 'string') {
        throw new Error(`Field "${field.name}" must be a string`);
      }
      const sanitizer = typeof options.sanitizeRichHtml === 'function'
        ? options.sanitizeRichHtml
        : defaultSanitizeRichHtml;
      return sanitizer(value);
    }

    case 'number': {
      if (typeof value === 'string' && value.trim() === '') {
        throw new Error(`Field "${field.name}" must be a number`);
      }
      if (typeof value !== 'number' && typeof value !== 'string') {
        throw new Error(`Field "${field.name}" must be a number`);
      }
      const num = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(num)) {
        throw new Error(`Field "${field.name}" must be a number`);
      }
      return num;
    }

    case 'boolean':
      if (typeof value === 'boolean') return value;
      if (value === 'true' || value === '1' || value === 1) return true;
      if (value === 'false' || value === '0' || value === 0) return false;
      throw new Error(`Field "${field.name}" must be a boolean`);

    case 'image':
    case 'url': {
      if (typeof value !== 'string') {
        throw new Error(`Field "${field.name}" must be a URL string`);
      }
      const trimmed = value.trim();
      if (field.required && !trimmed) {
        throw new Error(`Field "${field.name}" is required`);
      }
      if (trimmed) {
        assertSafeUrl(trimmed, field.type, field.name);
      }
      return trimmed || null;
    }

    case 'date': {
      if (typeof value !== 'string') {
        throw new Error(`Field "${field.name}" must be a date string`);
      }
      const parsed = ISO_DATE_SCHEMA.safeParse(value);
      if (!parsed.success) {
        throw new Error(`Field "${field.name}" must be a valid date (YYYY-MM-DD)`);
      }
      return value;
    }

    case 'select': {
      if (typeof value !== 'string') {
        throw new Error(`Field "${field.name}" must be a string`);
      }
      const optionsList = field.options || [];
      if (optionsList.length > 0 && !optionsList.includes(value)) {
        throw new Error(`Field "${field.name}" must be one of: ${optionsList.join(', ')}`);
      }
      return value;
    }

    case 'repeater': {
      if (!Array.isArray(value)) {
        throw new Error(`Field "${field.name}" must be an array`);
      }
      const nestedFields = field.fields || [];
      return value.map((item, index) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw new Error(`Field "${field.name}" item ${index} must be an object`);
        }
        return normalizeEntryData(item, nestedFields, options);
      });
    }

    default:
      throw new Error(`Unknown field type "${field.type}"`);
  }
}

/**
 * @param {Record<string, unknown>} data
 * @param {import('./types').ContentFieldDefinition[]} fields
 * @param {{ sanitizeRichHtml?: (v: string) => string }} [options]
 * @returns {Record<string, unknown>}
 */
function normalizeEntryData(data, fields, options = {}) {
  const input = data && typeof data === 'object' ? data : {};
  /** @type {Record<string, unknown>} */
  const result = {};

  for (const field of fields) {
    const raw = Object.prototype.hasOwnProperty.call(input, field.name)
      ? input[field.name]
      : undefined;
    result[field.name] = normalizeFieldValue(raw, field, options);
  }

  return result;
}

/**
 * Map content field types to admin panel customField types.
 * @param {import('./types').ContentFieldDefinition} field
 * @returns {Object|null}
 */
function toAdminCustomField(field) {
  switch (field.type) {
    case 'rich-text':
      return { type: 'rich-text' };
    case 'image':
      return { type: 'file-upload' };
    case 'textarea':
      return { type: 'text' };
    case 'select':
      return { type: 'enum', options: field.options || [] };
    default:
      return null;
  }
}

module.exports = {
  FIELD_TYPES,
  isValidFieldType,
  normalizeFieldValue,
  normalizeEntryData,
  toAdminCustomField,
  defaultSanitizeRichHtml,
  assertSafeUrl,
};
