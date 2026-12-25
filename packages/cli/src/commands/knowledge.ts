/**
 * Part 3 features 149-153 on the command line. None of these runs a command
 * on the server or changes the repo.
 *
 *   vigyl memory list|show|edit|forget [--layer short|episodic|semantic] [--team <id>]
 *       the layered memory (feature 149). Short-term notes live in the running
 *       daemon only: /notes in chat or the dashboard's /memory page shows them.
 *   vigyl knowledge add <path|url> | list | search <q> | ask <q> | remove <ref>
 *       knowledge ingestion (151); `ask` is one model call, charged like analyze.
 *   vigyl repo graph [--file <path>]
 *       CODEOWNERS, git history and the import graph (152).
 *   vigyl infra impact <node> [--json|--svg] | vigyl infra export [--svg]
 *       the infrastructure graph (153), from the catalog and the service map.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import {
  BillingManager,
  ConfigError,
  KnowledgeError,
  KnowledgeStore,
  LayeredMemory,
  SERVER_SCOPE,
  answerFromKnowledge,
  buildInfraGraph,
  buildRepoGraph,
  citation,
  createProvider,
  discoverServiceGraph,
  fileFacts,
  findNode,
  formatAnswer,
  formatFileFacts,
  formatGraphSummary,
  formatInfraImpact,
  formatInfraSummary,
  formatMemoryItems,
  impactOf,
  infraGraphJson,
  isMemoryLayer,
  knowledgeCredentials,
  layerOfId,
  loadCatalog,
  loadConfig,
  logger,
  renderInfraSvg,
  resolveLlm,
  teamScope,
  type InfraGraph,
  type LlmProvider,
  type MemoryLayer,
  type MemoryScope,
  type RepoGitRunner,
  type VigylConfig,
} from '@vigylx/daemon';

export interface KnowledgeCliDeps {
  loadConfig?: () => VigylConfig;
  /** The model for `knowledge ask`; tests pass a fake. */
  provider?: LlmProvider;
  /** Remote fetches for `knowledge add`; tests pass a fake. */
  fetcher?: ConstructorParameters<typeof KnowledgeStore>[0]['fetcher'];
  /** git for `repo graph`; tests pass a fake. */
  gitRunner?: RepoGitRunner;
  /** The service map for `infra`; tests pass a fixed one. */
  serviceMap?: Parameters<typeof buildInfraGraph>[0]['serviceMap'];
}

function config(deps: KnowledgeCliDeps): VigylConfig | undefined {
  try {
    return (deps.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

function stateDir(root: string): string {
  return path.join(root, '.vigyl');
}

// ---------------------------------------------------------------------------
// vigyl memory (layered)
// ---------------------------------------------------------------------------

export interface MemoryFlags {
  layer?: string;
  team?: string;
  field?: string;
}

function layered(cfg: VigylConfig): LayeredMemory {
  return new LayeredMemory({ stateDir: stateDir(cfg.workspace_root), teams: cfg.memory?.teams ?? [] });
}

function scopeFrom(cfg: VigylConfig, flags: MemoryFlags): MemoryScope | string {
  if (flags.team === undefined) return SERVER_SCOPE;
  const known = (cfg.memory?.teams ?? []).some((team) => team.id === flags.team);
  if (!known) return 'No team "' + flags.team + '" in memory.teams (vigyl.config.json).';
  return teamScope(flags.team);
}

function layerFrom(flags: MemoryFlags, id?: string): MemoryLayer | string {
  if (flags.layer === undefined) return id === undefined ? 'semantic' : layerOfId(id);
  return isMemoryLayer(flags.layer) ? flags.layer : '--layer is one of short, episodic, semantic.';
}

const SHORT_NOTE = 'Short-term notes live in the running daemon only: use /notes in chat, or the dashboard /memory page.';

export function memoryListLayered(flags: MemoryFlags, deps: KnowledgeCliDeps = {}): number {
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const scope = scopeFrom(cfg, flags);
  if (typeof scope === 'string') return fail(scope);
  if (flags.layer !== undefined && !isMemoryLayer(flags.layer)) return fail('--layer is one of short, episodic, semantic.');
  if (flags.layer === 'short') {
    console.log(SHORT_NOTE);
    return 0;
  }
  const memory = layered(cfg);
  const items = flags.layer === undefined
    ? [...memory.list(scope, 'episodic'), ...memory.list(scope, 'semantic')]
    : memory.list(scope, flags.layer);
  console.log(formatMemoryItems(items, scope));
  return 0;
}

export function memoryShow(id: string, flags: MemoryFlags, deps: KnowledgeCliDeps = {}): number {
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const scope = scopeFrom(cfg, flags);
  if (typeof scope === 'string') return fail(scope);
  const layer = layerFrom(flags, id);
  if (!isMemoryLayer(layer)) return fail(layer);
  if (layer === 'short') return fail(SHORT_NOTE);
  const item = layered(cfg).show(scope, id, layer);
  if (item === undefined) return fail('Nothing with id ' + id + ' in the ' + layer + ' layer of ' + scope.label + ' memory.');
  console.log('[' + item.layer + '] ' + item.id);
  console.log('  ' + item.text);
  if (item.detail !== undefined) console.log('  ' + item.detail);
  console.log('  at ' + item.at);
  return 0;
}

export function memoryEdit(id: string, text: string, flags: MemoryFlags, deps: KnowledgeCliDeps = {}): number {
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const scope = scopeFrom(cfg, flags);
  if (typeof scope === 'string') return fail(scope);
  const layer = layerFrom(flags, id);
  if (!isMemoryLayer(layer)) return fail(layer);
  if (layer === 'short') return fail(SHORT_NOTE);
  const field = flags.field;
  if (field !== undefined && field !== 'title' && field !== 'root_cause' && field !== 'fix') return fail('--field is one of title, root_cause, fix.');
  const result = layered(cfg).edit(scope, id, text, { layer, ...(field === undefined ? {} : { field }), by: 'cli' });
  if (!result.ok) return fail('Not changed: ' + result.reason + '.');
  console.log(chalk.green('✓ Changed ' + id + ': ' + result.item.text + (result.item.detail === undefined ? '' : ' (' + result.item.detail + ')')));
  return 0;
}

export function memoryForgetLayered(id: string, flags: MemoryFlags, deps: KnowledgeCliDeps = {}): number {
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const scope = scopeFrom(cfg, flags);
  if (typeof scope === 'string') return fail(scope);
  const layer = layerFrom(flags, id);
  if (!isMemoryLayer(layer)) return fail(layer);
  if (layer === 'short') return fail(SHORT_NOTE);
  if (!layered(cfg).forget(scope, id, layer)) return fail('Nothing with id ' + id + ' in the ' + layer + ' layer of ' + scope.label + ' memory.');
  console.log(chalk.green('✓ Forgot ' + id + ' (' + layer + ').'));
  return 0;
}

function fail(message: string): number {
  console.error(chalk.red('✗ ' + message));
  return 1;
}

// ---------------------------------------------------------------------------
// vigyl knowledge
// ---------------------------------------------------------------------------

function store(cfg: VigylConfig, deps: KnowledgeCliDeps): KnowledgeStore {
  return new KnowledgeStore({
    workspaceRoot: cfg.workspace_root,
    stateDir: stateDir(cfg.workspace_root),
    credentials: knowledgeCredentials(cfg),
    ...(deps.fetcher === undefined ? {} : { fetcher: deps.fetcher }),
  });
}

export async function knowledgeAdd(source: string, deps: KnowledgeCliDeps = {}): Promise<number> {
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  try {
    const result = await store(cfg, deps).add(source);
    for (const doc of result.docs) {
      console.log((doc.unchanged ? '= ' : chalk.green('+ ')) + doc.title + '  (' + doc.ref + ')  ' + doc.chunks + ' chunk(s)' + (doc.unchanged ? ', unchanged' : ''));
    }
    for (const skipped of result.skipped) console.log(chalk.yellow('skipped ' + skipped));
    console.log('Stored in ' + path.join(stateDir(cfg.workspace_root), 'knowledge') + ' (local only).');
    return 0;
  } catch (err) {
    return fail(err instanceof KnowledgeError ? err.message : 'Not added: ' + (err instanceof Error ? err.message : String(err)));
  }
}

export function knowledgeList(deps: KnowledgeCliDeps = {}): number {
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const docs = store(cfg, deps).list();
  if (docs.length === 0) {
    console.log('No knowledge yet. Add some: vigyl knowledge add docs/');
    return 0;
  }
  for (const doc of docs) console.log(doc.id + '  [' + doc.kind + '] ' + doc.title + '  (' + doc.ref + ')  ' + doc.chunks + ' chunk(s), added ' + doc.addedAt.slice(0, 10));
  return 0;
}

export function knowledgeSearch(question: string, deps: KnowledgeCliDeps = {}): number {
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const hits = store(cfg, deps).search(question, 5);
  if (hits.length === 0) {
    console.log('Nothing in the knowledge base matches.');
    return 0;
  }
  hits.forEach((hit, index) => {
    console.log((index + 1) + '. ' + citation(hit) + '  score ' + hit.score);
    console.log('   ' + hit.text.split(String.fromCharCode(10)).join(' ').slice(0, 200));
  });
  return 0;
}

export function knowledgeRemove(ref: string, deps: KnowledgeCliDeps = {}): number {
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const removed = store(cfg, deps).remove(ref);
  if (removed === 0) return fail('No source ' + ref + ' (vigyl knowledge list shows them).');
  console.log(chalk.green('✓ Removed ' + removed + ' source(s).'));
  return 0;
}

export async function knowledgeAsk(question: string, deps: KnowledgeCliDeps = {}): Promise<number> {
  if (question.trim() === '') return fail('Usage: vigyl knowledge ask "<question>"');
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  if (cfg.knowledge?.enabled === false) return fail('Knowledge is off (knowledge.enabled in vigyl.config.json).');
  const kb = store(cfg, deps);
  if (kb.search(question, 1).length === 0) {
    console.log('Nothing in the knowledge base matches, so no model was asked.');
    return 0;
  }
  const billing = new BillingManager({ stateDir: stateDir(cfg.workspace_root), billingUrl: cfg.billing.url, freeLimit: cfg.billing.free_command_limit });
  await billing.init();
  if (!billing.checkCommandAllowed().allowed) return fail('The monthly free command limit has been reached.');
  billing.recordCommand();
  const wasSilent = logger.silent;
  logger.silent = true;
  try {
    const llm = deps.provider ?? createProvider(resolveLlm(cfg, 'analyzer'), 'analyzer');
    const answer = await answerFromKnowledge(kb, question, llm);
    if (answer === undefined) {
      billing.refundCommand();
      return fail('The model gave no usable answer.');
    }
    console.log(formatAnswer(answer));
    return 0;
  } catch (err) {
    billing.refundCommand();
    return fail('No answer: ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    logger.silent = wasSilent;
  }
}

// ---------------------------------------------------------------------------
// vigyl repo graph
// ---------------------------------------------------------------------------

export async function repoGraph(flags: { file?: string }, deps: KnowledgeCliDeps = {}): Promise<number> {
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const catalog = loadCatalog(cfg.workspace_root);
  const graph = await buildRepoGraph(cfg.workspace_root, {
    ...(catalog.ok ? { services: catalog.catalog.services.values() } : {}),
    ...(deps.gitRunner === undefined ? {} : { runner: deps.gitRunner }),
  });
  if (flags.file !== undefined) {
    const facts = fileFacts(graph, flags.file);
    if (!graph.imports.files.includes(facts.file) && facts.history === undefined && !fs.existsSync(path.join(graph.root, facts.file))) {
      return fail(flags.file + ' is not in the workspace.');
    }
    console.log(formatFileFacts(facts));
    return 0;
  }
  console.log(formatGraphSummary(graph));
  return 0;
}

// ---------------------------------------------------------------------------
// vigyl infra
// ---------------------------------------------------------------------------

async function infraGraph(cfg: VigylConfig, deps: KnowledgeCliDeps): Promise<InfraGraph> {
  const catalog = loadCatalog(cfg.workspace_root);
  return buildInfraGraph({
    ...(catalog.ok ? { catalog: catalog.catalog } : {}),
    serviceMap: deps.serviceMap ?? (() => discoverServiceGraph(catalog.ok ? { catalog: catalog.catalog } : {})),
  });
}

export async function infraImpact(node: string, flags: { json?: boolean; svg?: boolean }, deps: KnowledgeCliDeps = {}): Promise<number> {
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const graph = await infraGraph(cfg, deps);
  const found = findNode(graph, node);
  if (found === undefined) return fail('No node "' + node + '" in the infrastructure graph. Try a service name, or an id such as database:orders (vigyl infra export lists them).');
  if ('ambiguous' in found) return fail('"' + node + '" could be ' + found.ambiguous.map((entry) => entry.id).join(', ') + '. Use the full id.');
  const result = impactOf(graph, found.id);
  if (result === undefined) return fail('Nothing found.');
  if (flags.json === true) console.log(JSON.stringify(result, null, 2));
  else if (flags.svg === true) console.log(renderInfraSvg(graph, result));
  else {
    console.log(formatInfraImpact(result));
    console.log(chalk.dim('DNS records from Cloudflare are added by the running daemon (/impact-of), not here.'));
  }
  return 0;
}

export async function infraExport(flags: { svg?: boolean }, deps: KnowledgeCliDeps = {}): Promise<number> {
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const graph = await infraGraph(cfg, deps);
  if (flags.svg === true) console.log(renderInfraSvg(graph));
  else if (process.stdout.isTTY === true) console.log(formatInfraSummary(graph) + String.fromCharCode(10) + infraGraphJson(graph));
  else console.log(infraGraphJson(graph));
  return 0;
}
