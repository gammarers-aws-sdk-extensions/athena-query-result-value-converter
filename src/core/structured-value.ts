import { quietParse } from 'quiet-json-parser';
import { AthenaQueryResultValueConverterArgumentError } from './errors';

/**
 * A JSON value, or a composite value split from Athena display text.
 *
 * `json` uses JSON types, including numbers, booleans, and `null`.
 * Scalars inside `array`, `map`, `row`, and `struct` stay strings.
 */
export type AthenaStructuredValue =
  | null
  | boolean
  | number
  | string
  | AthenaStructuredValue[]
  | { [key: string]: AthenaStructuredValue };

/**
 * Athena column type written as `json`, including `CAST(... AS JSON)`.
 */
export const JSON_TYPE = 'json' as const;

/**
 * Type names for Athena composite display text.
 *
 * Engine v2 uses `struct`. Engine v3 uses `row`. Parameter lists may follow
 * the name, as in `array(integer)` or `struct<name:varchar>`.
 */
const COMPOSITE_TYPE = Object.freeze({
  ARRAY: 'array',
  MAP: 'map',
  ROW: 'row',
  STRUCT: 'struct',
} as const);

/**
 * How a caller wants `array`, `map`, `row`, and `struct` cells returned.
 *
 * - `'text'` keeps the original Athena display string
 * - `'parse'` splits that string. A comma at bracket depth 0 is an element
 *   boundary, including a comma inside an unquoted string
 */
export const COMPOSITE_VALUE = Object.freeze({
  TEXT: 'text',
  PARSE: 'parse',
} as const);

export type CompositeTypeName = typeof COMPOSITE_TYPE[keyof typeof COMPOSITE_TYPE];

export type CompositeValueKind = typeof COMPOSITE_VALUE[keyof typeof COMPOSITE_VALUE];

/**
 * Composite cells stay as Athena's original text unless the caller opts in.
 */
export const DEFAULT_COMPOSITE_VALUE: CompositeValueKind = COMPOSITE_VALUE.TEXT;

const BRACE_KIND = Object.freeze({
  MAP: 'map',
  ROW: 'row',
} as const);

type BraceKind = typeof BRACE_KIND[keyof typeof BRACE_KIND];

type FieldPair = {
  readonly key: string;
  readonly value: string;
};

/**
 * Rejects a `compositeValue` other than `'text'` or `'parse'`.
 *
 * @param compositeValue - Caller-supplied composite representation.
 * @returns The same representation when it is `'text'` or `'parse'`.
 * @throws {@link AthenaQueryResultValueConverterArgumentError} When the value is not one of those two.
 */
export const requireCompositeValue = (compositeValue: string): CompositeValueKind => {
  if (compositeValue === COMPOSITE_VALUE.TEXT || compositeValue === COMPOSITE_VALUE.PARSE) {
    return compositeValue;
  }
  throw new AthenaQueryResultValueConverterArgumentError(
    "compositeValue must be 'text' or 'parse'",
  );
};

/**
 * Reads `array`, `map`, `row`, or `struct`, with or without a parameter list.
 *
 * @param normalizedType - Lowercased Athena column type.
 * @returns The composite type name, or `undefined` when the type is not composite.
 */
export const matchCompositeType = (normalizedType: string): CompositeTypeName | undefined => {
  const opener = normalizedType.search(/[<(]/);
  const name = (opener < 0 ? normalizedType : normalizedType.slice(0, opener)).trim();
  if (name === COMPOSITE_TYPE.ARRAY) return COMPOSITE_TYPE.ARRAY;
  if (name === COMPOSITE_TYPE.MAP) return COMPOSITE_TYPE.MAP;
  if (name === COMPOSITE_TYPE.ROW) return COMPOSITE_TYPE.ROW;
  if (name === COMPOSITE_TYPE.STRUCT) return COMPOSITE_TYPE.STRUCT;
  return undefined;
};

/**
 * Fallback for {@link quietParse}. JSON `null` is a successful value, so failure cannot use `null`.
 */
const UNPARSED_JSON: unique symbol = Symbol('unparsed-json');

/**
 * Parses a `json` cell with {@link quietParse}.
 *
 * `null` is a successful JSON null. `undefined` means the text is empty or not JSON.
 * `__proto__` and `prototype` keys are omitted. A `constructor` key is omitted when
 * its value is an object that contains `prototype`.
 * `CAST(... AS JSON)` is this type in Athena metadata.
 *
 * @param value - Raw cell text.
 * @returns The parsed JSON value, or `undefined` when the text is not JSON.
 */
export const parseJsonText = (value: string): AthenaStructuredValue | undefined => {
  const parsed = quietParse<AthenaStructuredValue | typeof UNPARSED_JSON>(value, {
    fallback: UNPARSED_JSON,
  });
  if (parsed === UNPARSED_JSON) return undefined;
  return parsed;
};

/**
 * Splits `array`, `map`, `row`, or `struct` display text.
 *
 * Element types are not in `ColumnInfo`, so scalars stay strings.
 * Returns `null` when the text is not usable for `compositeType`.
 *
 * @param value - Raw cell text.
 * @param compositeType - Composite type name from {@link matchCompositeType}.
 * @returns A string, array, or object, or `null` when the text does not match.
 */
export const parseCompositeText = (
  value: string,
  compositeType: CompositeTypeName,
): AthenaStructuredValue | null => {
  const trimmed = value.trim();
  if (compositeType === COMPOSITE_TYPE.ARRAY) return asComposite(parseArray(trimmed));
  if (compositeType === COMPOSITE_TYPE.MAP) return asComposite(parseBrace(trimmed, BRACE_KIND.MAP));
  return asComposite(parseBrace(trimmed, BRACE_KIND.ROW));
};

/**
 * Turns a missing parse into `null` so callers can use the same check as other cell parsers.
 *
 * @param parsed - Structured value, or `undefined` when the text did not match.
 * @returns The value, or `null` when `parsed` is missing.
 */
const asComposite = (parsed: AthenaStructuredValue | undefined): AthenaStructuredValue | null => {
  if (parsed === undefined) return null;
  return parsed;
};

/**
 * Finds the first `=` that is not inside nested brackets.
 *
 * `=` inside `[...]` or `{...}` belongs to the nested value, as in `{a=1}=b`.
 *
 * @param field - One comma-separated field.
 * @returns The index of the separator, or `-1` when the field has none.
 */
const indexOfTopLevelEquals = (field: string): number => {
  let depth = 0;
  for (let index = 0; index < field.length; index++) {
    const char = field[index];
    if (char === '[' || char === '{') {
      depth += 1;
      continue;
    }
    if (char === ']' || char === '}') {
      depth -= 1;
      continue;
    }
    if (char === '=' && depth === 0) return index;
  }
  return -1;
};

/**
 * Reads a `key=value` field. The value may itself contain `=`.
 *
 * @param field - One comma-separated field.
 * @returns The key and value text, or `undefined` when there is no top-level `=`.
 */
const readPair = (field: string): FieldPair | undefined => {
  const index = indexOfTopLevelEquals(field);
  if (index < 0) return undefined;
  return {
    key: field.slice(0, index),
    value: field.slice(index + 1),
  };
};

/**
 * Splits on commas at bracket depth 0.
 *
 * Athena does not quote strings inside array, map, or row text.
 * A comma inside a value is also a boundary. Example: `[a, b,c]` is `a`, `b`, `c`.
 *
 * @param inner - Text inside one pair of brackets, without those brackets.
 * @returns Field texts, or `undefined` when brackets do not match.
 */
const splitTopLevel = (inner: string): string[] | undefined => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < inner.length; index++) {
    const char = inner[index];
    if (char === '[' || char === '{') {
      depth += 1;
      continue;
    }
    if (char === ']' || char === '}') {
      if (depth === 0) return undefined;
      depth -= 1;
      continue;
    }
    if (char === ',' && depth === 0) {
      parts.push(inner.slice(start, index));
      start = index + 1;
    }
  }
  if (depth !== 0) return undefined;
  parts.push(inner.slice(start));
  return parts;
};

/**
 * Returns the fields inside a `[...]` or `{...}` wrapper.
 *
 * @param wrapped - Text that already includes the outer brackets.
 * @returns Field texts. An empty wrapper is an empty list. `undefined` means the brackets do not match.
 */
const splitInner = (wrapped: string): string[] | undefined => {
  const inner = wrapped.slice(1, -1).trim();
  if (inner.length === 0) return [];
  return splitTopLevel(inner);
};

/**
 * Parses one element. Nested `[...]` and `{...}` use the array and row rules.
 *
 * @param token - Raw element text.
 * @returns The element, or `undefined` when a nested wrapper does not match.
 */
const parseNested = (token: string): AthenaStructuredValue | undefined => {
  const trimmed = token.trim();
  if (trimmed.startsWith('[')) return parseArray(trimmed);
  if (trimmed.startsWith('{')) return parseBrace(trimmed, BRACE_KIND.ROW);
  return trimmed;
};

/**
 * Parses `[...]` display text into an array of strings and nested values.
 *
 * @param text - Trimmed cell or element text.
 * @returns The array, or `undefined` when the text is not a closed array.
 */
const parseArray = (text: string): AthenaStructuredValue[] | undefined => {
  if (!text.startsWith('[') || !text.endsWith(']')) return undefined;
  const parts = splitInner(text);
  if (parts == null) return undefined;

  const values: AthenaStructuredValue[] = [];
  for (const part of parts) {
    const parsed = parseNested(part);
    if (parsed === undefined) return undefined;
    values.push(parsed);
  }
  return values;
};

/**
 * Parses `{...}` as a map (every field is `key=value`) or as a row.
 *
 * @param text - Trimmed cell or element text.
 * @param brace - `map` requires a pair in every field. `row` allows positional fields.
 * @returns The object or positional array, or `undefined` when the text does not match.
 */
const parseBrace = (text: string, brace: BraceKind): AthenaStructuredValue | undefined => {
  if (!text.startsWith('{') || !text.endsWith('}')) return undefined;
  const parts = splitInner(text);
  if (parts == null) return undefined;
  if (brace === BRACE_KIND.MAP) return mapFromParts(parts);
  return rowFromParts(parts);
};

/**
 * Builds an object from `key=value` fields.
 *
 * @param parts - Fields inside one `{...}`.
 * @returns The object, or `undefined` when a field is not a pair or the value does not parse.
 */
const mapFromParts = (parts: readonly string[]): { [key: string]: AthenaStructuredValue } | undefined => {
  const result: { [key: string]: AthenaStructuredValue } = {};
  for (const part of parts) {
    const pair = readPair(part);
    if (pair == null) return undefined;
    const key = pair.key.trim();
    if (key.length === 0) return undefined;
    const parsed = parseNested(pair.value);
    if (parsed === undefined) return undefined;
    result[key] = parsed;
  }
  return result;
};

/**
 * Builds a named object when every field has `=`, and a positional array otherwise.
 *
 * `{a=1, 2}` stays `['a=1', '2']`. The `=` is not a separator unless every field has one.
 *
 * @param parts - Fields inside one `{...}`.
 * @returns The object or array, or `undefined` when a nested value does not parse.
 */
const rowFromParts = (parts: readonly string[]): AthenaStructuredValue | undefined => {
  if (parts.every((part) => readPair(part) != null)) return mapFromParts(parts);

  const values: AthenaStructuredValue[] = [];
  for (const part of parts) {
    const parsed = parseNested(part);
    if (parsed === undefined) return undefined;
    values.push(parsed);
  }
  return values;
};
