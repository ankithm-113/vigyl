/**
 * `vigyl mcp scaffold <name>` — a new MCP server in a Vigyl checkout
 * (Month 11 foundation, guide 2.1).
 *
 * Writes packages/mcp-servers/src/<name>/index.ts and index.test.ts from
 * packages/mcp-servers/templates and adds the `vigyl-mcp-<name>` bin. The
 * template already has the parts every server needs: fenced results, risk tags
 * with a TOOL_RISKS table, a request timeout and a response size cap.
 *
 * It works only inside a checkout: an installed CLI has no sources to add to.
 */
import * as fs from 'fs';
import * as path from 'path';
import chalk from 'chalk';

const NL = String.fromCharCode(10);
const MCP_PACKAGE = '@vigylx/mcp-servers';

export const MCP_NAME_RULE =
  'A server name is 2 to 32 characters: lowercase letters, digits and single dashes, starting with a letter.';

/** Directory names in mcp-servers/src (or beside it) that are not servers. */
const RESERVED = new Set(['shared', 'templates', 'dist', 'test-dist', 'node_modules']);

export function validMcpName(name: string): boolean {
  if (name.length < 2 || name.length > 32) return false;
  for (let i = 0; i < name.length; i += 1) {
    const c = name.charCodeAt(i);
    const lower = c >= 97 && c <= 122;
    const digit = c >= 48 && c <= 57;
    const dash = c === 45;
    if (!lower && !digit && !dash) return false;
    if (i === 0 && !lower) return false;
    if (dash && (i === name.length - 1 || name.charCodeAt(i + 1) === 45)) return false;
  }
  return true;
}

export interface ScaffoldNames {
  /** demo-svc */
  name: string;
  /** demo_svc: tool name prefix */
  snake: string;
  /** DemoSvc: function and type names */
  pascal: string;
  /** DEMO_SVC: environment variable prefix */
  env: string;
  /** Demo Svc: for people */
  title: string;
}

export function scaffoldNames(name: string): ScaffoldNames {
  const words = name.split('-');
  const cap = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
  return {
    name,
    snake: words.join('_'),
    pascal: words.map(cap).join(''),
    env: words.join('_').toUpperCase(),
    title: words.map(cap).join(' '),
  };
}

export function renderTemplate(template: string, names: ScaffoldNames): string {
  return template
    .split('__NAME__').join(names.name)
    .split('__SNAKE__').join(names.snake)
    .split('__PASCAL__').join(names.pascal)
    .split('__ENV__').join(names.env)
    .split('__TITLE__').join(names.title);
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The checkout's root: the nearest directory, walking up from `start`, whose
 * package.json has workspaces that include packages/mcp-servers, which must be
 * the @vigylx/mcp-servers package.
 */
export function findVigylRoot(start: string): string | undefined {
  let dir = path.resolve(start);
  for (;;) {
    const root = readJson(path.join(dir, 'package.json'));
    const workspaces = root?.workspaces;
    if (Array.isArray(workspaces) && workspaces.some((w) => w === 'packages/*' || w === 'packages/mcp-servers')) {
      const pkg = readJson(path.join(dir, 'packages', 'mcp-servers', 'package.json'));
      if (pkg?.name === MCP_PACKAGE) return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export interface ScaffoldOptions {
  cwd?: string;
}

export function mcpScaffold(rawName: string | undefined, options: ScaffoldOptions = {}): number {
  const name = (rawName ?? '').trim();
  if (!validMcpName(name)) {
    console.error(chalk.red('✗ ' + MCP_NAME_RULE));
    return 1;
  }
  if (RESERVED.has(name)) {
    console.error(chalk.red('✗ "' + name + '" is a reserved name.'));
    return 1;
  }

  const root = findVigylRoot(options.cwd ?? process.cwd());
  if (root === undefined) {
    console.error(chalk.red('✗ Run this inside a Vigyl checkout (the repository with packages/mcp-servers).'));
    console.error(chalk.gray('  git clone https://github.com/ankithm-113/vigyl && cd vigyl && npm ci'));
    return 1;
  }

  const pkgDir = path.join(root, 'packages', 'mcp-servers');
  const srcDir = path.join(pkgDir, 'src');
  const target = path.join(srcDir, name);
  const bin = 'vigyl-mcp-' + name;
  const pkgFile = path.join(pkgDir, 'package.json');
  const pkgText = fs.readFileSync(pkgFile, 'utf8');
  const pkg = JSON.parse(pkgText) as { bin?: Record<string, string> };

  // Case-insensitive file systems (macOS, Windows) would treat Demo and demo as one.
  const existing = fs.readdirSync(srcDir).map((entry) => entry.toLowerCase());
  if (existing.includes(name) || path.dirname(target) !== srcDir) {
    console.error(chalk.red('✗ packages/mcp-servers/src/' + name + ' already exists.'));
    return 1;
  }
  if (pkg.bin && Object.prototype.hasOwnProperty.call(pkg.bin, bin)) {
    console.error(chalk.red('✗ packages/mcp-servers/package.json already has a ' + bin + ' bin.'));
    return 1;
  }

  const names = scaffoldNames(name);
  const files: Array<[string, string]> = [];
  for (const [template, out] of [
    ['server.ts.tmpl', 'index.ts'],
    ['server.test.ts.tmpl', 'index.test.ts'],
  ] as const) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(pkgDir, 'templates', template), 'utf8');
    } catch {
      console.error(chalk.red('✗ The template packages/mcp-servers/templates/' + template + ' is missing.'));
      return 1;
    }
    const rendered = renderTemplate(text, names);
    if (/__[A-Z]+__/.test(rendered)) {
      console.error(chalk.red('✗ The template ' + template + ' has a placeholder this version does not fill.'));
      return 1;
    }
    files.push([out, rendered]);
  }

  try {
    fs.mkdirSync(target);
    for (const [out, text] of files) fs.writeFileSync(path.join(target, out), text, { flag: 'wx' });
    pkg.bin = { ...(pkg.bin ?? {}), [bin]: 'dist/' + name + '/index.js' };
    const ending = pkgText.endsWith(NL) ? NL : '';
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + ending);
  } catch (err) {
    fs.rmSync(target, { recursive: true, force: true });
    console.error(chalk.red('✗ Could not write the server: ' + (err as Error).message));
    return 1;
  }

  console.log(chalk.green('✓ Created packages/mcp-servers/src/' + name + '/index.ts and index.test.ts'));
  console.log(chalk.green('✓ Added the ' + bin + ' bin to packages/mcp-servers/package.json'));
  console.log('');
  console.log('  Next:');
  console.log(chalk.cyan('    npm test -w ' + MCP_PACKAGE));
  console.log('  Replace the example tool, give each tool a risk in TOOL_RISKS, then add it to vigyl.config.json:');
  console.log(chalk.gray('    { "name": "' + name + '", "command": "' + bin + '",'));
  console.log(
    chalk.gray(
      '      "env": { "' + names.env + '_URL": "${' + names.env + '_URL}", "' + names.env + '_TOKEN": "${' + names.env + '_TOKEN}" } }',
    ),
  );
  return 0;
}
