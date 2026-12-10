export interface BuiltinExtensionDefinition {
  readonly description: string;
}

export type BuiltinExtensionsTable =
  | Readonly<Record<string, BuiltinExtensionDefinition>>
  | ReadonlyMap<string, BuiltinExtensionDefinition>;

/**
 * Built-in extensions table. M4-4 registers `translate`; `web_search` follows in a later block.
 * Built-in extensions ship with the host, so they need no manifest approval record.
 */
export const BUILTIN_EXTENSIONS: Readonly<Record<string, BuiltinExtensionDefinition>> =
  Object.freeze({
    translate: { description: '把给定文本翻译成目标语言（调用 LLM，只做翻译）' },
    'web-search': { description: '联网搜索并返回标题、链接与摘要（需配置 search 节）' },
  });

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
