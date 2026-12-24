import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { YamlError, parseYaml } from './yaml-lite';

const NL = String.fromCharCode(10);
const TAB = String.fromCharCode(9);
const BACKSLASH = String.fromCharCode(92);
const y = (...lines: string[]): string => lines.join(NL);

describe('YAML subset', () => {
  it('reads nested mappings, lists and plain scalars', () => {
    assert.deepEqual(
      parseYaml(
        y(
          '---',
          'openapi: 3.0.3',
          'info:',
          '  title: Pet Store   # a comment',
          '  version: 1',
          'flags:',
          '  on: true',
          '  off: false',
          '  none: ~',
          '  empty:',
          '  ratio: 0.5',
          '  big: -12',
          'tags:',
          '  - pets',
          '  - "store"',
        ),
      ),
      {
        openapi: '3.0.3',
        info: { title: 'Pet Store', version: 1 },
        flags: { on: true, off: false, none: null, empty: null, ratio: 0.5, big: -12 },
        tags: ['pets', 'store'],
      },
    );
  });

  it('reads "- key: value" items, lists at the key indent, and quoted keys', () => {
    assert.deepEqual(
      parseYaml(
        y(
          'parameters:',
          '- name: petId',
          '  in: path',
          '  required: true',
          '- name: limit',
          '  in: query',
          'responses:',
          "  '200':",
          '    description: ok',
          '  "/pets/{petId}": x',
        ),
      ),
      {
        parameters: [
          { name: 'petId', in: 'path', required: true },
          { name: 'limit', in: 'query' },
        ],
        responses: { '200': { description: 'ok' }, '/pets/{petId}': 'x' },
      },
    );
  });

  it('reads one-line flow collections', () => {
    assert.deepEqual(parseYaml(y('required: [id, "name"]', 'empty: []', 'obj: {a: 1, b: [x, y], c: {}}')), {
      required: ['id', 'name'],
      empty: [],
      obj: { a: 1, b: ['x', 'y'], c: {} },
    });
  });

  it('reads quoted scalars with escapes', () => {
    const value = parseYaml(y("a: 'it''s # not a comment'", 'b: "tab' + BACKSLASH + 't' + BACKSLASH + 'u00e9 ' + BACKSLASH + '"q' + BACKSLASH + '""')) as Record<string, string>;
    assert.equal(value['a'], "it's # not a comment");
    assert.equal(value['b'], 'tab' + TAB + 'é "q"');
  });

  it('reads literal and folded block scalars with chomping', () => {
    const value = parseYaml(
      y('lit: |', '  line one', '    indented', '', '  line three', 'fold: >-', '  folded', '  together', 'keep: |+', '  kept', '', 'next: 1'),
    ) as Record<string, unknown>;
    assert.equal(value['lit'], 'line one' + NL + '  indented' + NL + NL + 'line three' + NL);
    assert.equal(value['fold'], 'folded together');
    assert.equal(value['keep'], 'kept' + NL + NL);
    assert.equal(value['next'], 1);
  });

  it('keeps __proto__ as data', () => {
    const value = parseYaml(y('__proto__:', '  polluted: true')) as Record<string, unknown>;
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.deepEqual(Object.keys(value), ['__proto__']);
  });

  it('refuses what it does not support, by name, and asks for JSON', () => {
    const cases: Array<[string, RegExp]> = [
      [y('a: &anchor 1'), /anchors/],
      [y('a: 1', 'b: *anchor'), /aliases/],
      [y('a: !!str 1'), /tags/],
      [y('? complex', ': value'), /complex keys/],
      [y('a: 1', '---', 'b: 2'), /several documents/],
      [y('a:', TAB + 'b: 1'), /tabs/],
      [y('a: "open', '  close"'), /does not end on its line/],
      [y('a: [1,', '  2]'), /does not close/],
      [y('a: 1', 'a: 2'), /appears twice/],
      [y('a: plain', '  continued'), /unexpected indentation|spans lines/],
    ];
    for (const [text, pattern] of cases) {
      assert.throws(() => parseYaml(text), (err: unknown) => {
        assert.ok(err instanceof YamlError, text);
        assert.match(err.message, pattern);
        assert.match(err.message, /Convert the file to JSON/);
        return true;
      });
    }
  });
});
