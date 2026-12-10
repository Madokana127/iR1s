export type ToolSchemaValidationResult =
  { readonly ok: true } | { readonly ok: false; readonly error: string };

const FORBIDDEN_ARG_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function matchesSchemaType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case 'object':
      return isPlainRecord(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return false;
  }
}

function validateValueAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  pathLabel: string,
): ToolSchemaValidationResult {
  if ('const' in schema && !areSchemaValuesEqual(value, schema['const'])) {
    return { ok: false, error: `${pathLabel} does not match expected constant` };
  }

  const rawEnum = schema['enum'];
  if (Array.isArray(rawEnum)) {
    const matched = rawEnum.some((candidate) => areSchemaValuesEqual(value, candidate));
    if (!matched) {
      return { ok: false, error: `${pathLabel} must be one of the allowed enum values` };
    }
  }

  const rawType = schema['type'];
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
    const minLen = schema['minLength'];
    if (typeof minLen === 'number' && Array.from(value).length < minLen) {
      return { ok: false, error: `${pathLabel} length must be >= ${minLen}` };
    }
    const maxLen = schema['maxLength'];
    if (typeof maxLen === 'number' && Array.from(value).length > maxLen) {
      return { ok: false, error: `${pathLabel} length must be <= ${maxLen}` };
    }
    const pattern = schema['pattern'];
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
    const min = schema['minimum'];
    if (typeof min === 'number' && value < min) {
      return { ok: false, error: `${pathLabel} must be >= ${min}` };
    }
    const max = schema['maximum'];
    if (typeof max === 'number' && value > max) {
      return { ok: false, error: `${pathLabel} must be <= ${max}` };
    }
    const exMin = schema['exclusiveMinimum'];
    if (typeof exMin === 'number' && value <= exMin) {
      return { ok: false, error: `${pathLabel} must be > ${exMin}` };
    }
    const exMax = schema['exclusiveMaximum'];
    if (typeof exMax === 'number' && value >= exMax) {
      return { ok: false, error: `${pathLabel} must be < ${exMax}` };
    }
  }

  if (Array.isArray(value)) {
    const minItems = schema['minItems'];
    if (typeof minItems === 'number' && value.length < minItems) {
      return { ok: false, error: `${pathLabel} must have at least ${minItems} item(s)` };
    }
    const maxItems = schema['maxItems'];
    if (typeof maxItems === 'number' && value.length > maxItems) {
      return { ok: false, error: `${pathLabel} must have at most ${maxItems} item(s)` };
    }
    const itemsSchema = schema['items'];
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
    const rawRequired = schema['required'];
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

    const rawProps = schema['properties'];
    const props = isPlainRecord(rawProps) ? rawProps : undefined;
    const rawAdditional = schema['additionalProperties'];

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
  const effectiveSchema = 'type' in schema ? schema : { ...schema, type: 'object' };
  return validateValueAgainstSchema(args, effectiveSchema, 'args');
}
