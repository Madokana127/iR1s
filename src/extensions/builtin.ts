export interface BuiltinExtensionDefinition {
  readonly description: string;
}

export type BuiltinExtensionsTable =
  | Readonly<Record<string, BuiltinExtensionDefinition>>
  | ReadonlyMap<string, BuiltinExtensionDefinition>;

/**
 * Built-in extensions table.
 * Intentionally empty in M4-2; M4-4 will register `translate` and `web_search`.
 */
export const BUILTIN_EXTENSIONS: Readonly<Record<string, BuiltinExtensionDefinition>> =
  Object.freeze({});

export function lookupBuiltinExtension(
  id: string,
  table: BuiltinExtensionsTable = BUILTIN_EXTENSIONS,
): BuiltinExtensionDefinition | undefined {
  if (table instanceof Map) {
    return (table as ReadonlyMap<string, BuiltinExtensionDefinition>).get(id);
  }
  const record = table as Readonly<Record<string, BuiltinExtensionDefinition>>;
  if (Object.hasOwn(record, id)) {
    return record[id];
  }
  return undefined;
}
