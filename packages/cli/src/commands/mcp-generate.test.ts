/**
 * `vigyl mcp generate` (Month 16, feature 54): the OpenAPI model, and an end
 * to end run that generates a server into a throwaway checkout, compiles it
 * and runs the generated server's own test, then deletes it.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import { baseUrlProblem, generateFromText, mcpGenerate, parseAuth, zodSource } from './mcp-generate';
import { SpecError, buildSpecModel, parseSpecText, snakeName, templateProblem } from './openapi';

const NL = String.fromCharCode(10);
const PACKAGES = path.resolve(__dirname, '..', '..', '..');
const REPO = path.dirname(PACKAGES);

/** A small Petstore-like spec. */
const PETSTORE = {
  openapi: '3.0.3',
  info: { title: 'Pet Store', version: '1.0.0' },
  servers: [{ url: 'https://{region}.pets.example.com/v1', variables: { region: { default: 'eu' } } }],
  paths: {
    '/pets': {
      get: {
        operationId: 'listPets',
        summary: 'List pets',
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer' } },
          { name: 'tags', in: 'query', schema: { type: 'array', items: { type: 'string' } } },
          { $ref: '#/components/parameters/TraceId' },
        ],
      },
      post: {
        operationId: 'createPet',
        summary: 'Create a pet',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/NewPet' } } } },
      },
    },
    '/pets/{petId}': {
      parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' }, description: 'The pet id' }],
      get: { operationId: 'getPetById', summary: 'One pet' },
      put: {
        operationId: 'get_pet_by_id',
        summary: 'Replace a pet (its operationId collides with getPetById on purpose)',
        requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } },
      },
      delete: { operationId: 'deletePet', summary: 'Delete a pet' },
    },
    '/health': { head: { summary: 'Health check' } },
    '/pets/{petId}/photo': {
      post: { operationId: 'uploadPhoto', requestBody: { required: true, content: { 'image/png': {} } } },
    },
  },
  components: {
    parameters: { TraceId: { name: 'X-Trace-Id', in: 'header', schema: { type: 'string' } } },
    schemas: {
      NewPet: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' }, kind: { type: 'string', enum: ['cat', 'dog'] }, category: { $ref: '#/components/schemas/Category' } },
      },
      Pet: { allOf: [{ $ref: '#/components/schemas/NewPet' }], type: 'object', properties: { id: { type: 'integer' } } },
      Category: { type: 'object', properties: { label: { type: 'string', nullable: true } } },
    },
  },
};

/** The same spec in YAML. */
const PETSTORE_YAML = [
  '# The Petstore fixture, as YAML',
  'openapi: 3.0.3',
  'info:',
  '  title: Pet Store',
  "  version: '1.0.0'",
  'servers:',
  '  - url: https://{region}.pets.example.com/v1',
  '    variables:',
  '      region: { default: eu }',
  'paths:',
  '  /pets:',
  '    get:',
  '      operationId: listPets',
  '      summary: List pets',
  '      parameters:',
  '        - name: limit',
  '          in: query',
  '          schema: { type: integer }',
  '        - name: tags',
  '          in: query',
  '          schema:',
  '            type: array',
  '            items: { type: string }',
  "        - $ref: '#/components/parameters/TraceId'",
  '    post:',
  '      operationId: createPet',
  '      summary: Create a pet',
  '      requestBody:',
  '        required: true',
  '        content:',
  '          application/json:',
  '            schema:',
  "              $ref: '#/components/schemas/NewPet'",
  "  '/pets/{petId}':",
  '    parameters:',
  '    - name: petId',
  '      in: path',
  '      required: true',
  '      schema: { type: string }',
  '      description: >-',
  '        The pet',
  '        id',
  '    get: { operationId: getPetById, summary: One pet }',
  '    put:',
  '      operationId: get_pet_by_id',
  '      summary: "Replace a pet (its operationId collides with getPetById on purpose)"',
  '      requestBody:',
  '        content:',
  '          application/json:',
  '            schema:',
  "              $ref: '#/components/schemas/Pet'",
  '    delete:',
  '      operationId: deletePet',
  '      summary: Delete a pet',
  '  /health:',
  '    head:',
  '      summary: Health check',
  '  /pets/{petId}/photo:',
  '    post:',
  '      operationId: uploadPhoto',
  '      requestBody:',
  '        required: true',
  '        content:',
  "          image/png: {}",
  'components:',
  '  parameters:',
  '    TraceId: { name: X-Trace-Id, in: header, schema: { type: string } }',
  '  schemas:',
  '    NewPet:',
  '      type: object',
  '      required: [name]',
  '      properties:',
  '        name: { type: string }',
  '        kind: { type: string, enum: [cat, dog] }',
  "        category: { $ref: '#/components/schemas/Category' }",
  '    Pet:',
  "      allOf: [{ $ref: '#/components/schemas/NewPet' }]",
  '      type: object',
  '      properties:',
  '        id: { type: integer }',
  '    Category:',
  '      type: object',
  '      properties:',
  '        label: { type: string, nullable: true }',
].join(NL);

function model(spec: Record<string, unknown>, prefix = 'pets_') {
  return buildSpecModel(spec, { prefix });
}

describe('OpenAPI model', () => {
  const petstore = model(PETSTORE);

  it('makes one tool per operation, with the risk of its HTTP method', () => {
    const risks = Object.fromEntries(petstore.operations.map((op) => [op.tool, op.method + ':' + op.risk]));
    assert.deepEqual(risks, {
      pets_list_pets: 'GET:read',
      pets_create_pet: 'POST:write',
      pets_get_pet_by_id: 'GET:read',
      pets_get_pet_by_id_2: 'PUT:write',
      pets_delete_pet: 'DELETE:destructive',
      pets_head_health: 'HEAD:read',
    });
  });

  it('skips a required non-JSON body, and says so', () => {
    assert.ok(petstore.operations.every((op) => op.path !== '/pets/{petId}/photo'));
    assert.ok(petstore.notes.some((note) => note.includes('POST /pets/{petId}/photo') && note.includes('not JSON')));
  });

  it('resolves $refs in parameters and bodies, and merges path-level parameters', () => {
    const list = petstore.operations.find((op) => op.tool === 'pets_list_pets')!;
    assert.deepEqual(list.params.map((p) => p.in + ':' + p.name), ['query:limit', 'query:tags', 'header:X-Trace-Id']);
    const create = petstore.operations.find((op) => op.tool === 'pets_create_pet')!;
    const properties = create.body!.schema['properties'] as Record<string, Record<string, unknown>>;
    assert.equal(properties['category']!['type'], 'object');
    assert.ok(!JSON.stringify(create.body).includes('$ref'));
    const del = petstore.operations.find((op) => op.tool === 'pets_delete_pet')!;
    assert.deepEqual(del.params.map((p) => p.key), ['petId']);
    assert.equal(del.params[0]!.required, true);
  });

  it('reads the YAML copy into the same model', () => {
    const fromYaml = model(parseSpecText(PETSTORE_YAML, 'petstore.yaml'));
    assert.deepEqual(fromYaml, petstore);
  });

  it('takes the first server, with its variables filled in', () => {
    assert.equal(petstore.server, 'https://eu.pets.example.com/v1');
  });

  it('refuses a $ref cycle instead of unrolling it', () => {
    const spec = {
      openapi: '3.1.0',
      paths: { '/nodes': { post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } } } } } },
      components: { schemas: { Node: { type: 'object', properties: { children: { type: 'array', items: { $ref: '#/components/schemas/Node' } } } } } },
    };
    assert.throws(() => model(spec), (err: unknown) => err instanceof SpecError && /cycle/.test(err.message) && /Node/.test(err.message));
  });

  it('refuses external refs, Swagger 2 and specs with nothing to do', () => {
    const external = { openapi: '3.0.0', paths: { '/a': { get: { parameters: [{ $ref: 'other.yaml#/p' }] } } } };
    assert.throws(() => model(external), /Only local/);
    assert.throws(() => model({ swagger: '2.0', paths: {} }), /Swagger 2.0/);
    assert.throws(() => model({ openapi: '3.0.0', paths: {} }), /no operations/);
  });

  it('skips path templates that would leave the base path', () => {
    for (const bad of ['/a/../admin', '/a?x=1', '/a/%2e%2e', '/a b']) assert.notEqual(templateProblem(bad), '', bad);
    const spec = { openapi: '3.0.0', paths: { '/ok': { get: {} }, '/x/../y': { get: {} } } };
    const result = model(spec);
    assert.deepEqual(result.operations.map((op) => op.path), ['/ok']);
  });

  it('makes names safe and unique', () => {
    assert.equal(snakeName('listPetsByID'), 'list_pets_by_id');
    assert.equal(snakeName('get /pets/{petId}'), 'get_pets_pet_id');
    const spec = {
      openapi: '3.0.0',
      paths: {
        '/a': { get: { operationId: 'Fetch-Thing' }, post: { operationId: 'fetch_thing' }, put: { operationId: 'FETCH THING' } },
        '/b/{id}': { get: { parameters: [{ name: 'id', in: 'path' }, { name: 'id', in: 'query' }] } },
      },
    };
    const result = model(spec, '');
    assert.deepEqual(result.operations.map((op) => op.tool), ['fetch_thing', 'fetch_thing_2', 'fetch_thing_3', 'get_b_id']);
    assert.deepEqual(result.operations[3]!.params.map((p) => p.key), ['id', 'query_id']);
  });

  it('leaves out header parameters a tool may not set', () => {
    const spec = { openapi: '3.0.0', paths: { '/a': { get: { parameters: [{ name: 'Authorization', in: 'header' }, { name: 'X-Ok', in: 'header' }] } } } };
    assert.deepEqual(model(spec).operations[0]!.params.map((p) => p.name), ['X-Ok']);
  });
});

describe('generator options', () => {
  it('parses --auth into variable names only', () => {
    assert.deepEqual(parseAuth('bearer:PETS_TOKEN'), { kind: 'bearer', env: 'PETS_TOKEN' });
    assert.deepEqual(parseAuth('header:X-Api-Key:PETS_KEY'), { kind: 'header', header: 'X-Api-Key', env: 'PETS_KEY' });
    assert.deepEqual(parseAuth('basic:PETS_USER:PETS_PASS'), { kind: 'basic', userEnv: 'PETS_USER', passEnv: 'PETS_PASS' });
    for (const bad of ['bearer:lowercase', 'bearer', 'header:Host:X', 'basic:ONLY', 'token:X']) assert.throws(() => parseAuth(bad), /--auth/, bad);
  });

  it('allows https base URLs and http only on loopback', () => {
    assert.equal(baseUrlProblem('https://api.example.com/v1'), '');
    assert.equal(baseUrlProblem('http://127.0.0.1:8080'), '');
    assert.notEqual(baseUrlProblem('http://api.example.com'), '');
    assert.notEqual(baseUrlProblem('https://user:pw@api.example.com'), '');
    assert.throws(() => generateFromText(JSON.stringify(PETSTORE), 'p.json', { name: 'pets', baseUrl: 'http://api.example.com' }), /--base-url/);
  });

  it('turns JSON schemas into zod', () => {
    assert.equal(zodSource({ type: 'string', enum: ['a', 'b'] }), 'z.enum(["a","b"])');
    assert.equal(zodSource({ type: ['integer', 'null'] }), 'z.number().int().nullable()');
    assert.equal(zodSource({ type: 'object', properties: { a: { type: 'boolean' } }, required: ['a'], additionalProperties: false }), 'z.strictObject({ ["a"]: z.boolean() })');
    assert.equal(zodSource({ oneOf: [{ type: 'string' }] }), 'z.unknown()');
  });

  it('reports SERVER_VERSION and no version of its own', () => {
    const { files } = generateFromText(JSON.stringify(PETSTORE), 'p.json', { name: 'pets' });
    assert.ok(files.index.includes("import { SERVER_VERSION } from '../shared/version';"));
    assert.ok(files.index.includes('const VERSION = SERVER_VERSION;'));
    assert.ok(!files.index.includes('1.0.0'), 'the spec version must not become the server version');
  });
});

// ---------------------------------------------------------------------------
// End to end: generate, compile, run the generated test, delete
// ---------------------------------------------------------------------------

const scratch: string[] = [];
after(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fakeCheckout(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-mcp-generate-'));
  scratch.push(root);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'vigyl', workspaces: ['packages/*'] }));
  const pkg = path.join(root, 'packages', 'mcp-servers');
  fs.mkdirSync(path.join(pkg, 'src'), { recursive: true });
  fs.cpSync(path.join(PACKAGES, 'mcp-servers', 'src', 'shared'), path.join(pkg, 'src', 'shared'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@vigylx/mcp-servers', bin: {} }, null, 2) + NL);
  // The real dependencies, so the generated code compiles against the real SDK and zod.
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'junction');
  return root;
}

function quiet<T>(fn: () => T): { value: T; out: string } {
  const log = console.log;
  const error = console.error;
  let out = '';
  console.log = (...args: unknown[]) => {
    out += args.join(' ') + NL;
  };
  console.error = (...args: unknown[]) => {
    out += args.join(' ') + NL;
  };
  try {
    return { value: fn(), out };
  } finally {
    console.log = log;
    console.error = error;
  }
}

describe('vigyl mcp generate, end to end', () => {
  it('refuses to run outside a Vigyl checkout', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-mcp-generate-out-'));
    scratch.push(dir);
    fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify(PETSTORE));
    const { value, out } = quiet(() => mcpGenerate('spec.json', { name: 'pets', cwd: dir }));
    assert.equal(value, 1);
    assert.match(out, /Vigyl checkout/);
  });

  it('generates from JSON and YAML, compiles, and passes the generated tests and the risk checks', () => {
    const root = fakeCheckout();
    fs.writeFileSync(path.join(root, 'petstore.json'), JSON.stringify(PETSTORE, null, 2));
    fs.writeFileSync(path.join(root, 'petstore.yaml'), PETSTORE_YAML);

    const json = quiet(() => mcpGenerate('petstore.json', { name: 'petstore', prefix: 'pets_', auth: 'bearer:PETSTORE_TOKEN', cwd: root }));
    assert.equal(json.value, 0, json.out);
    const yaml = quiet(() => mcpGenerate('petstore.yaml', { name: 'petyaml', prefix: 'pets_', auth: 'header:X-Api-Key:PETYAML_KEY', cwd: root }));
    assert.equal(yaml.value, 0, yaml.out);

    // It names the destructive tools and adds them to nothing.
    assert.match(json.out, /Destructive tools/);
    assert.match(json.out, /pets_delete_pet +DELETE [/]pets[/][{]petId[}]/);
    assert.match(json.out, /nothing was added to any list/);
    assert.match(json.out, /POST [/]pets[/][{]petId[}][/]photo/);

    const pkg = path.join(root, 'packages', 'mcp-servers');
    const bins = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).bin as Record<string, string>;
    assert.deepEqual(bins, { 'vigyl-mcp-petstore': 'dist/petstore/index.js', 'vigyl-mcp-petyaml': 'dist/petyaml/index.js' });

    // The same spec in either format gives the same tools and risks.
    const risksOf = (dir: string): string => {
      const text = fs.readFileSync(path.join(pkg, 'src', dir, 'index.ts'), 'utf8');
      return text.slice(text.indexOf('export const TOOL_RISKS'), text.indexOf('const TOOLS'));
    };
    assert.equal(risksOf('petstore'), risksOf('petyaml'));

    // A second run with the same name is refused.
    const again = quiet(() => mcpGenerate('petstore.json', { name: 'petstore', cwd: root }));
    assert.equal(again.value, 1);
    assert.match(again.out, /already exists/);

    const tsconfig = path.join(pkg, 'tsconfig.generated.json');
    fs.writeFileSync(
      tsconfig,
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'commonjs',
          moduleResolution: 'node',
          lib: ['ES2022'],
          strict: true,
          noUncheckedIndexedAccess: true,
          noImplicitOverride: true,
          esModuleInterop: true,
          skipLibCheck: true,
          types: ['node'],
          rootDir: 'src',
          outDir: 'out',
        },
        include: ['src/petstore/*.ts', 'src/petyaml/*.ts'],
      }),
    );
    // A child of a test run must not inherit the runner's context, or it reports to the parent instead of stdout.
    const env: Record<string, string | undefined> = { ...process.env };
    delete env['NODE_TEST_CONTEXT'];
    const tsc = spawnSync(process.execPath, [require.resolve('typescript/lib/tsc.js'), '-p', tsconfig], { encoding: 'utf8', timeout: 180_000, env });
    assert.equal(tsc.status, 0, 'tsc: ' + tsc.stdout + tsc.stderr);
    assert.ok(fs.existsSync(path.join(pkg, 'out', 'petstore', 'index.test.js')), 'tsc wrote no output');

    const run = spawnSync(
      process.execPath,
      ['--test', '--test-reporter=tap', path.join(pkg, 'out', 'petstore', 'index.test.js'), path.join(pkg, 'out', 'petyaml', 'index.test.js')],
      { encoding: 'utf8', timeout: 120_000, cwd: pkg, env },
    );
    assert.equal(run.status, 0, 'generated tests: ' + run.stdout + run.stderr);
    assert.match(run.stdout, /# fail 0/);
    assert.doesNotMatch(run.stdout, /# pass 0/);

    // The checks tool-risks.test.ts makes, on the compiled server.
    const risk = require(path.join(pkg, 'out', 'shared', 'risk')) as {
      isRisk: (r: unknown) => boolean;
      riskAnnotations: (r: string) => Record<string, unknown>;
      riskLabel: (r: string) => string;
    };
    const server = require(path.join(pkg, 'out', 'petstore', 'index')) as Record<string, unknown>;
    const risks = server['TOOL_RISKS'] as Record<string, string>;
    const registers = Object.keys(server).filter((key) => /^register[A-Za-z0-9]*Tools$/.test(key));
    assert.deepEqual(registers, ['registerPetstoreTools']);
    const tools: Array<{ name: string; config: { description: string; annotations?: unknown } }> = [];
    (server['registerPetstoreTools'] as (s: unknown, api: unknown) => void)(
      { registerTool: (name: string, config: { description: string }) => tools.push({ name, config }) },
      async () => assert.fail('registration called the API'),
    );
    assert.equal(tools.length, 6);
    for (const tool of tools) {
      const r = risks[tool.name]!;
      assert.ok(risk.isRisk(r), tool.name);
      assert.deepEqual(tool.config.annotations, risk.riskAnnotations(r));
      assert.ok(tool.config.description.startsWith(risk.riskLabel(r)));
    }

    // Path values are encoded one segment at a time: ../ and ? stay inside it.
    const build = server['buildRequest'] as (tool: string, args: Record<string, unknown>) => { path: string; query: Record<string, string> };
    assert.equal(build('pets_get_pet_by_id', { petId: '../../admin?drop=1' }).path, '/pets/..%2F..%2Fadmin%3Fdrop%3D1');
    assert.throws(() => build('pets_delete_pet', { petId: '..' }), /must not be empty/);
    assert.deepEqual(build('pets_list_pets', { limit: 5, tags: ['a', 'b'] }).query, { limit: '5', tags: 'a,b' });
  });
});
