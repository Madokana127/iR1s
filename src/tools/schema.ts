export type ToolSchemaValidationResult =
  { readonly ok: true } | { readonly ok: false; readonly error: string };

export const MAX_TOOL_PARAMETER_SCHEMA_DEPTH = 16;
export const STRICT_TOOL_PROPERTY_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const MAX_SCHEMA_ERROR_NAME_CHARS = 64;

export interface ValidateToolParametersSchemaOptions {
  readonly allowPattern?: boolean;
  readonly strictPropertyNames?: boolean;
  readonly pathLabel?: string;
}

interface ResolvedSchemaValidationOptions {
  readonly allowPattern: boolean;
  readonly strictPropertyNames: boolean;
}

const SCHEMA_NAME_CONTROL_AND_IGNORABLE_PATTERN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

function formatUntrustedNameForError(name: string): string {
  const cleaned = name.toWellFormed().replace(SCHEMA_NAME_CONTROL_AND_IGNORABLE_PATTERN, '');
  const chars = Array.from(cleaned);
  const truncated =
    chars.length > MAX_SCHEMA_ERROR_NAME_CHARS
      ? `${chars.slice(0, MAX_SCHEMA_ERROR_NAME_CHARS - 3).join('')}...`
      : cleaned;
  return JSON.stringify(truncated);
}

export const SUPPORTED_TOOL_SCHEMA_TYPES = [
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
] as const;

export type SupportedToolSchemaType = (typeof SUPPORTED_TOOL_SCHEMA_TYPES)[number];

export const VALIDATED_TOOL_SCHEMA_KEYWORDS = [
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'minItems',
  'maxItems',
  'enum',
  'const',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
] as const;

export type ValidatedToolSchemaKeyword = (typeof VALIDATED_TOOL_SCHEMA_KEYWORDS)[number];

export const METADATA_TOOL_SCHEMA_KEYWORDS = ['description', 'title', 'default'] as const;

export const SUPPORTED_TOOL_SCHEMA_KEYWORDS = [
  ...VALIDATED_TOOL_SCHEMA_KEYWORDS,
  ...METADATA_TOOL_SCHEMA_KEYWORDS,
] as const;

export const SUPPORTED_SCHEMA_TYPE_SET: ReadonlySet<string> = new Set(SUPPORTED_TOOL_SCHEMA_TYPES);

export const SUPPORTED_SCHEMA_KEYWORD_SET: ReadonlySet<string> = new Set(
  SUPPORTED_TOOL_SCHEMA_KEYWORDS,
);

const FORBIDDEN_ARG_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasSchemaKeyword(
  schema: Record<string, unknown>,
  key: ValidatedToolSchemaKeyword,
): boolean {
  return key in schema;
}

function readSchemaKeyword(
  schema: Record<string, unknown>,
  key: ValidatedToolSchemaKeyword,
): unknown {
  return schema[key];
}

function isValidJsonDataValue(value: unknown, depth = 0): boolean {
  if (depth > MAX_TOOL_PARAMETER_SCHEMA_DEPTH) {
    return false;
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return true;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every((item) => isValidJsonDataValue(item, depth + 1));
  }
  if (isPlainRecord(value)) {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_ARG_KEYS.has(key)) {
        return false;
      }
      if (!isValidJsonDataValue(value[key], depth + 1)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function areSchemaValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!areSchemaValuesEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA);
    const keysB = Object.keys(recB);
    if (keysA.length !== keysB.length) {
      return false;
    }
    for (const k of keysA) {
      if (!Object.hasOwn(recB, k) || !areSchemaValuesEqual(recA[k], recB[k])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

const SCHEMA_TYPE_VALIDATORS: Record<SupportedToolSchemaType, (value: unknown) => boolean> = {
  object: isPlainRecord,
  array: Array.isArray,
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  integer: (value) =>
    typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value),
  boolean: (value) => typeof value === 'boolean',
  null: (value) => value === null,
};

function matchesSchemaType(value: unknown, expectedType: string): boolean {
  if (!SUPPORTED_SCHEMA_TYPE_SET.has(expectedType)) {
    return false;
  }
  return SCHEMA_TYPE_VALIDATORS[expectedType as SupportedToolSchemaType](value);
}

function validateValueAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  pathLabel: string,
): ToolSchemaValidationResult {
  if (
    hasSchemaKeyword(schema, 'const') &&
    !areSchemaValuesEqual(value, readSchemaKeyword(schema, 'const'))
  ) {
    return { ok: false, error: `${pathLabel} does not match expected constant` };
  }

  const rawEnum = readSchemaKeyword(schema, 'enum');
  if (Array.isArray(rawEnum)) {
    const matched = rawEnum.some((candidate) => areSchemaValuesEqual(value, candidate));
    if (!matched) {
      return { ok: false, error: `${pathLabel} must be one of the allowed enum values` };
    }
  }

  const rawType = readSchemaKeyword(schema, 'type');
  if (typeof rawType === 'string') {
    if (!matchesSchemaType(value, rawType)) {
      return { ok: false, error: `${pathLabel} must be of type "${rawType}"` };
    }
  } else if (Array.isArray(rawType)) {
    const allowedTypes = rawType.filter((item): item is string => typeof item === 'string');
    if (allowedTypes.length > 0 && !allowedTypes.some((t) => matchesSchemaType(value, t))) {
      return {
        ok: false,
        error: `${pathLabel} must match one of types: ${allowedTypes.join(', ')}`,
      };
    }
  }

  if (typeof value === 'string') {
    const minLen = readSchemaKeyword(schema, 'minLength');
    if (typeof minLen === 'number' && Array.from(value).length < minLen) {
      return { ok: false, error: `${pathLabel} length must be >= ${minLen}` };
    }
    const maxLen = readSchemaKeyword(schema, 'maxLength');
    if (typeof maxLen === 'number' && Array.from(value).length > maxLen) {
      return { ok: false, error: `${pathLabel} length must be <= ${maxLen}` };
    }
    const pattern = readSchemaKeyword(schema, 'pattern');
    if (typeof pattern === 'string') {
      try {
        const re = new RegExp(pattern, 'u');
        if (!re.test(value)) {
          return { ok: false, error: `${pathLabel} does not match required pattern` };
        }
      } catch {
        return { ok: false, error: `${pathLabel} has invalid schema pattern` };
      }
    }
  }

  if (typeof value === 'number') {
    const min = readSchemaKeyword(schema, 'minimum');
    if (typeof min === 'number' && value < min) {
      return { ok: false, error: `${pathLabel} must be >= ${min}` };
    }
    const max = readSchemaKeyword(schema, 'maximum');
    if (typeof max === 'number' && value > max) {
      return { ok: false, error: `${pathLabel} must be <= ${max}` };
    }
    const exMin = readSchemaKeyword(schema, 'exclusiveMinimum');
    if (typeof exMin === 'number' && value <= exMin) {
      return { ok: false, error: `${pathLabel} must be > ${exMin}` };
    }
    const exMax = readSchemaKeyword(schema, 'exclusiveMaximum');
    if (typeof exMax === 'number' && value >= exMax) {
      return { ok: false, error: `${pathLabel} must be < ${exMax}` };
    }
  }

  if (Array.isArray(value)) {
    const minItems = readSchemaKeyword(schema, 'minItems');
    if (typeof minItems === 'number' && value.length < minItems) {
      return { ok: false, error: `${pathLabel} must have at least ${minItems} item(s)` };
    }
    const maxItems = readSchemaKeyword(schema, 'maxItems');
    if (typeof maxItems === 'number' && value.length > maxItems) {
      return { ok: false, error: `${pathLabel} must have at most ${maxItems} item(s)` };
    }
    const itemsSchema = readSchemaKeyword(schema, 'items');
    if (isPlainRecord(itemsSchema)) {
      for (let i = 0; i < value.length; i += 1) {
        const itemRes = validateValueAgainstSchema(value[i], itemsSchema, `${pathLabel}[${i}]`);
        if (!itemRes.ok) {
          return itemRes;
        }
      }
    }
  }

  if (isPlainRecord(value)) {
    const rawRequired = readSchemaKeyword(schema, 'required');
    const requiredSet = new Set<string>();
    if (Array.isArray(rawRequired)) {
      for (const reqKey of rawRequired) {
        if (typeof reqKey !== 'string') {
          continue;
        }
        requiredSet.add(reqKey);
        if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
          return { ok: false, error: `${pathLabel} is missing required property "${reqKey}"` };
        }
      }
    }

    const rawProps = readSchemaKeyword(schema, 'properties');
    const props = isPlainRecord(rawProps) ? rawProps : undefined;
    const rawAdditional = readSchemaKeyword(schema, 'additionalProperties');

    for (const key of Object.keys(value)) {
      if (FORBIDDEN_ARG_KEYS.has(key)) {
        return { ok: false, error: `${pathLabel} contains forbidden property "${key}"` };
      }

      const propVal = value[key];
      if (props !== undefined && Object.hasOwn(props, key)) {
        if (propVal === undefined && !requiredSet.has(key)) {
          continue;
        }
        const propSchema = props[key];
        if (isPlainRecord(propSchema)) {
          const propRes = validateValueAgainstSchema(propVal, propSchema, `${pathLabel}.${key}`);
          if (!propRes.ok) {
            return propRes;
          }
        }
        continue;
      }

      if (rawAdditional === false || (props !== undefined && rawAdditional === undefined)) {
        return { ok: false, error: `${pathLabel} contains unexpected property "${key}"` };
      }

      if (isPlainRecord(rawAdditional)) {
        const extraRes = validateValueAgainstSchema(propVal, rawAdditional, `${pathLabel}.${key}`);
        if (!extraRes.ok) {
          return extraRes;
        }
      }
    }
  }

  return { ok: true };
}

function validateSchemaNode(
  node: unknown,
  pathLabel: string,
  depth: number,
  requireObjectAtRoot: boolean,
  options: ResolvedSchemaValidationOptions,
): string | null {
  if (depth > MAX_TOOL_PARAMETER_SCHEMA_DEPTH) {
    return `${pathLabel} 嵌套层级超过上限 (${MAX_TOOL_PARAMETER_SCHEMA_DEPTH})`;
  }
  if (!isPlainRecord(node)) {
    return `${pathLabel} 必须是 JSON Schema 对象`;
  }

  for (const key of Object.keys(node)) {
    if (FORBIDDEN_ARG_KEYS.has(key)) {
      return `${pathLabel} 包含禁止的键名 ${formatUntrustedNameForError(key)}`;
    }
    if (!SUPPORTED_SCHEMA_KEYWORD_SET.has(key)) {
      return `${pathLabel}.${formatUntrustedNameForError(key)} 不是工具参数校验器支持的 JSON Schema 关键字`;
    }
  }

  if ('type' in node) {
    const rawType = node['type'];
    if (typeof rawType === 'string') {
      if (!SUPPORTED_SCHEMA_TYPE_SET.has(rawType)) {
        return `${pathLabel}.type 不支持 ${formatUntrustedNameForError(rawType)}`;
      }
      if (requireObjectAtRoot && rawType !== 'object') {
        return `${pathLabel}.type 顶层必须允许 "object"`;
      }
    } else if (Array.isArray(rawType)) {
      if (rawType.length === 0) {
        return `${pathLabel}.type 数组不能为空`;
      }
      const seenTypes = new Set<string>();
      for (let i = 0; i < rawType.length; i += 1) {
        const entry: unknown = rawType[i];
        if (typeof entry !== 'string' || !SUPPORTED_SCHEMA_TYPE_SET.has(entry)) {
          return `${pathLabel}.type[${i}] 不是受支持的 JSON Schema 类型`;
        }
        if (seenTypes.has(entry)) {
          return `${pathLabel}.type 包含重复类型 ${formatUntrustedNameForError(entry)}`;
        }
        seenTypes.add(entry);
      }
      if (requireObjectAtRoot && !seenTypes.has('object')) {
        return `${pathLabel}.type 顶层必须包含 "object"`;
      }
    } else {
      return `${pathLabel}.type 必须是类型名或类型名数组`;
    }
  }

  if ('description' in node && typeof node['description'] !== 'string') {
    return `${pathLabel}.description 必须是字符串`;
  }
  if ('title' in node && typeof node['title'] !== 'string') {
    return `${pathLabel}.title 必须是字符串`;
  }
  if ('default' in node && !isValidJsonDataValue(node['default'])) {
    return `${pathLabel}.default 包含非法 JSON 值`;
  }
  if ('const' in node && !isValidJsonDataValue(node['const'])) {
    return `${pathLabel}.const 包含非法 JSON 值`;
  }

  if ('enum' in node) {
    const rawEnum = node['enum'];
    if (!Array.isArray(rawEnum) || rawEnum.length === 0) {
      return `${pathLabel}.enum 必须是非空数组`;
    }
    for (let i = 0; i < rawEnum.length; i += 1) {
      if (!isValidJsonDataValue(rawEnum[i])) {
        return `${pathLabel}.enum[${i}] 包含非法 JSON 值`;
      }
    }
  }

  const minLength = node['minLength'];
  const maxLength = node['maxLength'];
  if (minLength !== undefined) {
    if (typeof minLength !== 'number' || !Number.isInteger(minLength) || minLength < 0) {
      return `${pathLabel}.minLength 必须是非负整数`;
    }
  }
  if (maxLength !== undefined) {
    if (typeof maxLength !== 'number' || !Number.isInteger(maxLength) || maxLength < 0) {
      return `${pathLabel}.maxLength 必须是非负整数`;
    }
  }
  if (typeof minLength === 'number' && typeof maxLength === 'number' && minLength > maxLength) {
    return `${pathLabel}.minLength 不能大于 maxLength`;
  }

  if ('pattern' in node) {
    if (!options.allowPattern) {
      return `${pathLabel}.pattern 在扩展清单中不允许使用（正则回溯可能卡死宿主进程），请改用 enum 或 minLength/maxLength 约束`;
    }
    const pattern = node['pattern'];
    if (typeof pattern !== 'string' || pattern.length > 512) {
      return `${pathLabel}.pattern 必须是长度不超过 512 的字符串`;
    }
    try {
      new RegExp(pattern, 'u');
    } catch {
      return `${pathLabel}.pattern 不是合法的 Unicode 正则表达式`;
    }
  }

  const minimum = node['minimum'];
  const maximum = node['maximum'];
  const exclusiveMinimum = node['exclusiveMinimum'];
  const exclusiveMaximum = node['exclusiveMaximum'];
  for (const [key, val] of [
    ['minimum', minimum],
    ['maximum', maximum],
    ['exclusiveMinimum', exclusiveMinimum],
    ['exclusiveMaximum', exclusiveMaximum],
  ] as const) {
    if (val !== undefined && (typeof val !== 'number' || !Number.isFinite(val))) {
      return `${pathLabel}.${key} 必须是有限数字`;
    }
  }
  if (typeof minimum === 'number' && typeof maximum === 'number' && minimum > maximum) {
    return `${pathLabel}.minimum 不能大于 maximum`;
  }
  if (
    typeof exclusiveMinimum === 'number' &&
    typeof exclusiveMaximum === 'number' &&
    exclusiveMinimum >= exclusiveMaximum
  ) {
    return `${pathLabel}.exclusiveMinimum 必须小于 exclusiveMaximum`;
  }

  const minItems = node['minItems'];
  const maxItems = node['maxItems'];
  if (minItems !== undefined) {
    if (typeof minItems !== 'number' || !Number.isInteger(minItems) || minItems < 0) {
      return `${pathLabel}.minItems 必须是非负整数`;
    }
  }
  if (maxItems !== undefined) {
    if (typeof maxItems !== 'number' || !Number.isInteger(maxItems) || maxItems < 0) {
      return `${pathLabel}.maxItems 必须是非负整数`;
    }
  }
  if (typeof minItems === 'number' && typeof maxItems === 'number' && minItems > maxItems) {
    return `${pathLabel}.minItems 不能大于 maxItems`;
  }

  if ('items' in node) {
    const itemsErr = validateSchemaNode(
      node['items'],
      `${pathLabel}.items`,
      depth + 1,
      false,
      options,
    );
    if (itemsErr !== null) {
      return itemsErr;
    }
  }

  if ('required' in node) {
    const rawRequired = node['required'];
    if (!Array.isArray(rawRequired)) {
      return `${pathLabel}.required 必须是字符串数组`;
    }
    const seenRequired = new Set<string>();
    for (let i = 0; i < rawRequired.length; i += 1) {
      const reqKey: unknown = rawRequired[i];
      if (typeof reqKey !== 'string' || reqKey.length === 0) {
        return `${pathLabel}.required[${i}] 必须是非空字符串`;
      }
      if (FORBIDDEN_ARG_KEYS.has(reqKey)) {
        return `${pathLabel}.required[${i}] 包含禁止的键名 ${formatUntrustedNameForError(reqKey)}`;
      }
      if (options.strictPropertyNames && !STRICT_TOOL_PROPERTY_NAME_PATTERN.test(reqKey)) {
        return `${pathLabel}.required[${i}] 属性名 ${formatUntrustedNameForError(reqKey)} 格式无效（必须匹配 ${STRICT_TOOL_PROPERTY_NAME_PATTERN.source}）`;
      }
      if (seenRequired.has(reqKey)) {
        return `${pathLabel}.required 包含重复属性 ${formatUntrustedNameForError(reqKey)}`;
      }
      seenRequired.add(reqKey);
    }
  }

  if ('properties' in node) {
    const rawProps = node['properties'];
    if (!isPlainRecord(rawProps)) {
      return `${pathLabel}.properties 必须是对象`;
    }
    for (const propName of Object.keys(rawProps)) {
      if (FORBIDDEN_ARG_KEYS.has(propName)) {
        return `${pathLabel}.properties 包含禁止的键名 ${formatUntrustedNameForError(propName)}`;
      }
      if (propName.length === 0) {
        return `${pathLabel}.properties 键名不能为空字符串`;
      }
      if (options.strictPropertyNames && !STRICT_TOOL_PROPERTY_NAME_PATTERN.test(propName)) {
        return `${pathLabel}.properties 属性名 ${formatUntrustedNameForError(propName)} 格式无效（必须匹配 ${STRICT_TOOL_PROPERTY_NAME_PATTERN.source}）`;
      }
      const safePropSegment = STRICT_TOOL_PROPERTY_NAME_PATTERN.test(propName)
        ? propName
        : formatUntrustedNameForError(propName);
      const propErr = validateSchemaNode(
        rawProps[propName],
        `${pathLabel}.properties.${safePropSegment}`,
        depth + 1,
        false,
        options,
      );
      if (propErr !== null) {
        return propErr;
      }
    }
  }

  if ('additionalProperties' in node) {
    const rawAdditional = node['additionalProperties'];
    if (typeof rawAdditional !== 'boolean') {
      if (!isPlainRecord(rawAdditional)) {
        return `${pathLabel}.additionalProperties 必须是布尔值或 JSON Schema 对象`;
      }
      const addErr = validateSchemaNode(
        rawAdditional,
        `${pathLabel}.additionalProperties`,
        depth + 1,
        false,
        options,
      );
      if (addErr !== null) {
        return addErr;
      }
    }
  }

  return null;
}

/**
 * Validates that a tool `parameters` schema conforms to the conservative JSON Schema subset
 * handled by `validateToolArguments` (`src/tools/schema.ts`), so incompatible schemas are
 * rejected at manifest parse time rather than failing late during tool calls.
 */
export function validateToolParametersSchema(
  parameters: unknown,
  options: ValidateToolParametersSchemaOptions = {},
): ToolSchemaValidationResult {
  const resolvedOptions: ResolvedSchemaValidationOptions = {
    allowPattern: options.allowPattern ?? true,
    strictPropertyNames: options.strictPropertyNames ?? false,
  };
  const pathLabel = options.pathLabel ?? 'parameters';
  const err = validateSchemaNode(parameters, pathLabel, 0, true, resolvedOptions);
  if (err !== null) {
    return { ok: false, error: err };
  }
  return { ok: true };
}

/**
 * Validates raw tool call arguments against a conservative JSON Schema subset
 * (`object`, `string`, `number`, `integer`, `boolean`, `array`, `enum`, `required`,
 * `additionalProperties`).
 */
export function validateToolArguments(
  schema: Record<string, unknown>,
  args: unknown,
): ToolSchemaValidationResult {
  if (!isPlainRecord(args)) {
    return { ok: false, error: 'Tool arguments must be a plain JSON object' };
  }
  const effectiveSchema = hasSchemaKeyword(schema, 'type') ? schema : { ...schema, type: 'object' };
  return validateValueAgainstSchema(args, effectiveSchema, 'args');
}
