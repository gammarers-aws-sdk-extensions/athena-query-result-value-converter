import type { ColumnInfo } from '@aws-sdk/client-athena';
import {
  AthenaQueryResultValueConverter,
  AthenaQueryResultValueConverterArgumentError,
  AthenaQueryResultValueConverterUnparseableValueError,
} from '../src';

const { convert } = AthenaQueryResultValueConverter;

const makeColumn = (type: string): ColumnInfo => ({
  Name: 'value',
  Type: type,
});

const parse = (value: string, type: string) => convert(value, 'value', makeColumn(type), {
  compositeValue: 'parse',
});

describe('json and composite cell values', () => {
  it.each([
    ['{"id":1}', { id: 1 }],
    ['[1, true, null]', [1, true, null]],
    ['1.5', 1.5],
    ['"hello"', 'hello'],
    ['true', true],
    ['false', false],
    ['null', null],
    ['  {"ok": true}  ', { ok: true }],
  ] as const)('should parse json text %s', (value, expected) => {
    expect(convert(value, 'payload', makeColumn('json'), {
      unparseableValueBehavior: 'throw',
    })).toEqual(expected);
  });

  it('should omit prototype-pollution keys from json', () => {
    expect(convert(
      '{"a":1,"__proto__":{"admin":true},"prototype":{"x":1},"constructor":{"prototype":{"admin":true}},"label":"ok"}',
      'payload',
      makeColumn('json'),
    )).toEqual({ a: 1, label: 'ok' });
    expect(convert('[{"__proto__":{"admin":true},"a":1}]', 'payload', makeColumn('json')))
      .toEqual([{ a: 1 }]);
    expect(convert('{"constructor":"Object","name":"ada"}', 'payload', makeColumn('json')))
      .toEqual({ constructor: 'Object', name: 'ada' });
  });

  it('should keep json that is not JSON text', () => {
    expect(convert('{a=1}', 'payload', makeColumn('json'))).toBe('{a=1}');
    expect(convert('', 'payload', makeColumn('json'))).toBe('');
    expect(convert('   ', 'payload', makeColumn('json'))).toBe('   ');
  });

  it('should apply unparseable behavior to invalid json', () => {
    expect(convert('{', 'payload', makeColumn('json'), {
      unparseableValueBehavior: 'null',
    })).toBeNull();
    expect(() => convert('{', 'payload', makeColumn('json'), {
      unparseableValueBehavior: 'throw',
    })).toThrow(AthenaQueryResultValueConverterUnparseableValueError);
  });

  it('should keep a null json cell as null', () => {
    expect(convert(null, 'payload', makeColumn('json'), {
      unparseableValueBehavior: 'throw',
    })).toBeNull();
  });

  it.each([
    'array',
    'array(integer)',
    'array<string>',
    'Array(Integer)',
  ] as const)('should split %s into strings when compositeValue is parse', (type) => {
    expect(parse('[1, true, null]', type)).toEqual(['1', 'true', 'null']);
  });

  it.each([
    'array',
    'map',
    'row',
    'struct',
  ] as const)('should keep %s text when compositeValue is omitted', (type) => {
    expect(convert('[1, 2]', 'value', makeColumn(type))).toBe('[1, 2]');
  });

  it('should keep composite text when compositeValue is text', () => {
    expect(convert('[a, b]', 'tags', makeColumn('array'), {
      compositeValue: 'text',
    })).toBe('[a, b]');
  });

  it('should split an unquoted comma inside an array element', () => {
    expect(parse('[a, b,c]', 'array(varchar)')).toEqual(['a', 'b', 'c']);
    expect(parse('[ a , b ]', 'array')).toEqual(['a', 'b']);
    expect(parse('[a,,b]', 'array')).toEqual(['a', '', 'b']);
  });

  it('should parse empty and nested arrays', () => {
    expect(parse('[]', 'array')).toEqual([]);
    expect(parse('[ ]', 'array')).toEqual([]);
    expect(parse('[[]]', 'array')).toEqual([[]]);
    expect(parse('[1, [2, 3]]', 'array')).toEqual(['1', ['2', '3']]);
    expect(parse('[{a=1, b=2}]', 'array')).toEqual([{ a: '1', b: '2' }]);
  });

  it.each([
    'map',
    'map(varchar, integer)',
    'map<string,int>',
  ] as const)('should parse %s pairs', (type) => {
    expect(parse('{a=1, b=2}', type)).toEqual({ a: '1', b: '2' });
  });

  it('should parse nested map values and the first top-level equals', () => {
    expect(parse('{ids=[1, 2], name=Ann}', 'map')).toEqual({
      ids: ['1', '2'],
      name: 'Ann',
    });
    expect(parse('{a={b=1}}', 'map')).toEqual({ a: { b: '1' } });
    expect(parse('{a=b=c}', 'map')).toEqual({ a: 'b=c' });
    expect(parse('{{a=1}=b}', 'map')).toEqual({ '{a=1}': 'b' });
    expect(parse('{a=1, a=2}', 'map')).toEqual({ a: '2' });
    expect(parse('{}', 'map')).toEqual({});
    expect(parse('{ }', 'map')).toEqual({});
  });

  it.each([
    ['row', '{name=Ann, city=Tokyo}'],
    ['row(x integer, y varchar)', '{name=Ann, city=Tokyo}'],
    ['struct', '{ name = Ann , city = Tokyo }'],
    ['struct<name:varchar,city:varchar>', '{name=Ann, city=Tokyo}'],
    ['struct <name:varchar>', '{name=Ann, city=Tokyo}'],
  ] as const)('should parse named %s text', (type, value) => {
    expect(parse(value, type)).toEqual({ name: 'Ann', city: 'Tokyo' });
  });

  it('should parse positional rows and keep a mixed row positional', () => {
    expect(parse('{1, Ann}', 'row')).toEqual(['1', 'Ann']);
    expect(parse('{1, {a=2}}', 'row')).toEqual(['1', { a: '2' }]);
    expect(parse('{a=1, 2}', 'struct')).toEqual(['a=1', '2']);
    expect(parse('{}', 'row')).toEqual({});
  });

  it.each([
    ['array', '1, 2'],
    ['array', '[1, 2'],
    ['array', '[1]]'],
    ['array', '[[1]'],
    ['array', '[[1]x]'],
    ['array', '  [1'],
    ['map', '1'],
    ['map', '{1'],
    ['map', '{1}}'],
    ['map', '{a}'],
    ['map', '{=1}'],
    ['map', '{a=[1]x}'],
    ['map', '{a=[1}'],
    ['map', '{"a":1}'],
    ['row', '[1]'],
    ['row', '{[1]x}'],
    ['struct', 'Ann'],
  ] as const)('should keep unparseable %s text %s', (type, value) => {
    expect(parse(value, type)).toBe(value);
  });

  it('should apply unparseable behavior when composite text does not match', () => {
    expect(convert('[1', 'tags', makeColumn('array'), {
      compositeValue: 'parse',
      unparseableValueBehavior: 'null',
    })).toBeNull();
    expect(() => convert('[1', 'tags', makeColumn('array'), {
      compositeValue: 'parse',
      unparseableValueBehavior: 'throw',
    })).toThrow(AthenaQueryResultValueConverterUnparseableValueError);
    expect(parse('[1, 2]', 'array')).toEqual(['1', '2']);
  });

  it('should keep a null composite cell as null', () => {
    expect(convert(null, 'tags', makeColumn('array'), {
      compositeValue: 'parse',
      unparseableValueBehavior: 'throw',
    })).toBeNull();
  });

  it('should leave non-composite columns on their own rules', () => {
    expect(parse('A', 'varchar(10)')).toBe('A');
    expect(parse('A', 'rowdy')).toBe('A');
    expect(parse('7', 'integer')).toBe(7);
  });

  it('should throw when compositeValue is unknown', () => {
    // CompositeValueKind accepts only 'text' | 'parse'.
    // 'json' is outside that type and is passed to lock the runtime rejection.
    const compositeValue = 'json' as 'text';
    expect(() => convert('1', 'value', makeColumn('integer'), {
      compositeValue,
    })).toThrow(AthenaQueryResultValueConverterArgumentError);
    expect(() => convert(null, 'value', makeColumn('json'), {
      compositeValue,
    })).toThrow("compositeValue must be 'text' or 'parse'");
  });
});
