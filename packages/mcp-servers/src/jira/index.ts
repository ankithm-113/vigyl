#!/usr/bin/env node
/** Jira MCP server: JQL search and issues with their last comments, plus approved create, comment and transition. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { multiline } from '../shared/ci-http';
import { ConfigError, VendorError, createJsonApi, num, runMain, str, strings, text, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import { basicAuth } from '../shared/http-json';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-jira';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);

export const MAX_RESULTS = 50;
export const MAX_COMMENTS = 5;
export const MAX_JQL = 1000;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  jira_search: 'read',
  jira_issue: 'read',
  jira_create_issue: 'write',
  jira_add_comment: 'write',
  jira_transition: 'write',
});

/** Only these fields are asked for, so a search never pulls custom fields or reporter details. */
export const SEARCH_FIELDS = ['summary', 'status', 'assignee', 'priority', 'issuetype', 'created', 'updated'];

const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,49}$/;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,49}-[0-9]{1,10}$/;
const issueKey = z.string().regex(ISSUE_KEY);
const body = z.string().min(1).max(20_000).refine(multiline);

const searchSchema = z.object({
  jql: text(1, MAX_JQL),
  limit: z.number().int().min(1).max(MAX_RESULTS).default(20),
});
const issueSchema = z.object({ issue_key: issueKey });
const createSchema = z.object({
  project: z.string().regex(PROJECT_KEY),
  issue_type: text(1, 60),
  summary: text(1, 255),
  description: body.optional(),
});
const commentSchema = z.object({ issue_key: issueKey, body });
const transitionSchema = z.object({ issue_key: issueKey, transition_id: z.string().regex(/^[0-9]{1,10}$/) });

const KEY_HELP = 'issue_key is a key such as OPS-123 (upper case)';

export interface JiraSite {
  /** The site origin, plus a context path for Data Center. */
  base: string;
  /** Jira Cloud (*.atlassian.net): REST v3 with ADF text; anything else is Data Center: REST v2 with plain text. */
  cloud: boolean;
}

/**
 * JIRA_URL is https://<site>.atlassian.net for Cloud, or the https URL of a
 * Data Center instance (which may have a context path such as /jira). The
 * credentials go there, so plain http, credentials in the URL, a query or a
 * fragment are refused at start.
 */
export function jiraSite(raw: string | undefined): JiraSite {
  const value = raw?.trim() ?? '';
  if (!value) throw new ConfigError('JIRA_URL is not set. Use https://<site>.atlassian.net or your Data Center https URL.');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError('JIRA_URL is not a URL. Use https://<site>.atlassian.net or your Data Center https URL.');
  }
  if (url.protocol !== 'https:') throw new ConfigError('JIRA_URL must use https.');
  if (url.username || url.password || url.search || url.hash) {
    throw new ConfigError('JIRA_URL must not contain credentials, a query or a fragment.');
  }
  let path = url.pathname;
  while (path.endsWith('/')) path = path.slice(0, -1);
  const cloud = url.hostname.endsWith('.atlassian.net');
  if (cloud && path) throw new ConfigError('JIRA_URL for Jira Cloud is the site only, such as https://<site>.atlassian.net.');
  return { base: url.origin + path, cloud };
}

export type JiraApi = JsonApi & { readonly cloud: boolean };

/**
 * Cloud authenticates with JIRA_EMAIL + JIRA_API_TOKEN (basic). Data Center
 * takes JIRA_PAT as a bearer token, or the same basic pair.
 */
export function createJiraApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JiraApi {
  const site = jiraSite(env.JIRA_URL);
  const email = env.JIRA_EMAIL?.trim() ?? '';
  const token = env.JIRA_API_TOKEN?.trim() ?? '';
  const pat = env.JIRA_PAT?.trim() ?? '';
  let credentials: Array<{ name: string; value: string }>;
  let authorization: string;
  let authHint: string;
  if (pat && !site.cloud) {
    credentials = [{ name: 'JIRA_PAT', value: pat }];
    authorization = 'Bearer ' + pat;
    authHint = 'Check JIRA_PAT.';
  } else {
    if (pat && !token) throw new ConfigError('JIRA_PAT is for Data Center; Jira Cloud uses JIRA_EMAIL and JIRA_API_TOKEN.');
    credentials = [{ name: 'JIRA_EMAIL', value: email }, { name: 'JIRA_API_TOKEN', value: token }];
    authorization = basicAuth(email, token);
    authHint = 'Check JIRA_EMAIL and JIRA_API_TOKEN.';
  }
  const apiPath = '/rest/api/' + (site.cloud ? '3' : '2');
  const api = createJsonApi({
    vendor: 'Jira',
    base: site.base + apiPath,
    credentials,
    headers: { Authorization: authorization },
    authHint,
    hooks: { ...hooks, baseUrl: hooks.baseUrl === undefined ? undefined : hooks.baseUrl + apiPath },
  });
  return Object.assign(api, { cloud: site.cloud }) as JiraApi;
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;

/** Plain text to an Atlassian Document: blank lines split paragraphs, single line breaks stay hard breaks. */
export function toAdf(input: string): Obj {
  const content: Obj[] = [];
  let current: Obj[] = [];
  const flush = (): void => {
    if (current.length > 0) content.push({ type: 'paragraph', content: current });
    current = [];
  };
  for (const line of input.split(CR).join('').split(NL)) {
    if (line.trim() === '') {
      flush();
      continue;
    }
    if (current.length > 0) current.push({ type: 'hardBreak' });
    current.push({ type: 'text', text: line });
  }
  flush();
  return { type: 'doc', version: 1, content };
}

const BLOCKS = new Set(['paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote', 'rule', 'tableRow', 'panel']);

/** An Atlassian Document (or Data Center's plain string) back to bounded plain text. */
export function fromAdf(value: unknown, max = 4000): string {
  if (typeof value === 'string') return value.slice(0, max);
  const out: string[] = [];
  let size = 0;
  const push = (s: string): void => {
    out.push(s);
    size += s.length;
  };
  const walk = (node: unknown, depth: number): void => {
    if (size > max || depth > 40 || !node || typeof node !== 'object') return;
    const n = node as Obj;
    const attrs = obj(n.attrs);
    if (n.type === 'text' && typeof n.text === 'string') return push(n.text);
    if (n.type === 'hardBreak') return push(NL);
    if ((n.type === 'mention' || n.type === 'emoji') && typeof attrs.text === 'string') return push(attrs.text);
    if (n.type === 'inlineCard' && typeof attrs.url === 'string') return push(attrs.url);
    if (Array.isArray(n.content)) for (const child of n.content) walk(child, depth + 1);
    if (BLOCKS.has(String(n.type))) push(NL);
  };
  walk(value, 0);
  return out.join('').trim().slice(0, max);
}

/** Display names only: account ids and email addresses are left out. */
const person = (value: unknown): string | undefined => str(obj(value).displayName, 100);

function issueView(value: unknown): Obj {
  const i = obj(value);
  const f = obj(i.fields);
  return {
    key: str(i.key, 70),
    summary: str(f.summary, 300),
    status: str(obj(f.status).name, 60),
    status_category: str(obj(obj(f.status).statusCategory).name, 30),
    type: str(obj(f.issuetype).name, 60),
    priority: str(obj(f.priority).name, 30),
    assignee: person(f.assignee),
    created: str(f.created, 40),
    updated: str(f.updated, 40),
  };
}

function transitionsOf(value: unknown): Array<{ id?: string; name?: string; to?: string }> {
  const list = obj(value).transitions;
  return (Array.isArray(list) ? list : []).slice(0, 50).map((t) => ({
    id: str(obj(t).id, 10),
    name: str(obj(t).name, 100),
    to: str(obj(obj(t).to).name, 60),
  }));
}

export function registerJiraTools(server: McpServer, api: JiraApi): void {
  const tool = toolRegistrar(server, 'Jira', TOOL_RISKS);
  const docText = (value: string): unknown => (api.cloud ? toAdf(value) : value);

  tool('jira_search', {
    title: 'Search Jira issues',
    description: 'Search issues with JQL (up to ' + MAX_JQL + ' characters; default 20 results, max ' + MAX_RESULTS + '). Returns key, summary, status, type, priority, assignee name and dates only.',
    schema: searchSchema,
    invalid: 'Invalid search: jql is 1-' + MAX_JQL + ' printable characters on one line, limit 1-' + MAX_RESULTS + '.',
  }, async ({ jql, limit }) => {
    // Cloud retired POST /search for /search/jql; Data Center still has /search.
    const res = obj(await api<unknown>('POST', api.cloud ? '/search/jql' : '/search', {
      body: { jql, maxResults: limit, fields: SEARCH_FIELDS },
    }));
    const issues = Array.isArray(res.issues) ? res.issues : [];
    return dataResult('jira issues', { total: num(res.total), issues: issues.slice(0, limit).map(issueView) });
  });

  tool('jira_issue', {
    title: 'Get a Jira issue',
    description: 'Show one issue: summary, status, assignee name, description, the last ' + MAX_COMMENTS + ' comments and the transitions available now.',
    schema: issueSchema,
    invalid: 'Invalid issue: ' + KEY_HELP + '.',
  }, async ({ issue_key }) => {
    const path = '/issue/' + issue_key;
    const issue = obj(await api<unknown>('GET', path, {
      query: { fields: [...SEARCH_FIELDS, 'description', 'labels', 'project'].join(',') },
    }));
    const comments = obj(await api<unknown>('GET', path + '/comment', { query: { orderBy: '-created', maxResults: MAX_COMMENTS } }));
    const transitions = await api<unknown>('GET', path + '/transitions');
    const list = Array.isArray(comments.comments) ? comments.comments : [];
    const f = obj(issue.fields);
    return dataResult('jira issue', {
      ...issueView(issue),
      project: str(obj(f.project).key, 50),
      labels: strings(f.labels, 20, 100),
      description: fromAdf(f.description),
      comments: list.slice(0, MAX_COMMENTS).map((c) => ({
        author: person(obj(c).author),
        created: str(obj(c).created, 40),
        body: fromAdf(obj(c).body, 2000),
      })),
      transitions: transitionsOf(transitions),
    });
  });

  tool('jira_create_issue', {
    title: 'Create a Jira issue',
    description: 'Create an issue in a project (key such as OPS) with an issue type name (such as Bug or Task), a summary and an optional description. Requires approval.',
    schema: createSchema,
    invalid: 'Invalid issue: project is an upper-case project key, issue_type 1-60 characters, summary 1-255 characters on one line, description up to 20000 characters.',
  }, async ({ project, issue_type, summary, description }) => {
    const fields: Obj = { project: { key: project }, issuetype: { name: issue_type }, summary };
    if (description !== undefined) fields.description = docText(description);
    const res = obj(await api<unknown>('POST', '/issue', { body: { fields } }));
    const key = str(res.key, 70);
    if (!key) throw new VendorError('Jira did not return the new issue key.');
    return dataResult('jira issue created', { key, id: str(res.id, 20) });
  });

  tool('jira_add_comment', {
    title: 'Comment on a Jira issue',
    description: 'Add a comment to an issue. Requires approval.',
    schema: commentSchema,
    invalid: 'Invalid comment: ' + KEY_HELP + '; body 1-20000 characters.',
  }, async ({ issue_key, body: comment }) => {
    const res = obj(await api<unknown>('POST', '/issue/' + issue_key + '/comment', { body: { body: docText(comment) } }));
    return dataResult('jira comment added', { issue_key, comment_id: str(res.id, 20) });
  });

  tool('jira_transition', {
    title: 'Move a Jira issue',
    description: 'Move an issue through its workflow with a transition id from jira_issue. The id is checked against the transitions available now. Requires approval.',
    schema: transitionSchema,
    invalid: 'Invalid transition: ' + KEY_HELP + '; transition_id is the numeric id listed by jira_issue.',
  }, async ({ issue_key, transition_id }) => {
    const path = '/issue/' + issue_key + '/transitions';
    const available = transitionsOf(await api<unknown>('GET', path));
    const chosen = available.find((t) => t.id === transition_id);
    if (!chosen) {
      const ids = available.map((t) => t.id).filter((id): id is string => !!id && /^[0-9]+$/.test(id));
      throw new VendorError('Transition ' + transition_id + ' is not available for ' + issue_key + ' now. Available ids: ' +
        (ids.length ? ids.join(', ') : 'none') + '. See jira_issue.');
    }
    await api<unknown>('POST', path, { body: { transition: { id: transition_id } } });
    return dataResult('jira issue moved', { issue_key, transition_id, transition: chosen.name, to: chosen.to });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerJiraTools(server, createJiraApi()));
}
