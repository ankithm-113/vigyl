#!/usr/bin/env node
/** Linear MCP server: issue search and issues with their last comments, plus approved create, comment and state change. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { multiline } from '../shared/ci-http';
import { VendorError, createJsonApi, graphql, num, runMain, str, strings, text, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-linear';
const VERSION = SERVER_VERSION;

export const LINEAR_BASE = 'https://api.linear.app';
export const GRAPHQL_PATH = '/graphql';
export const MAX_RESULTS = 50;
export const MAX_COMMENTS = 5;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  linear_search_issues: 'read',
  linear_issue: 'read',
  linear_create_issue: 'write',
  linear_comment: 'write',
  linear_update_state: 'write',
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IDENTIFIER = /^[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}$/;
const issueRef = z.string().max(36).refine((v) => IDENTIFIER.test(v) || UUID.test(v));
const uuid = z.string().regex(UUID);
const body = z.string().min(1).max(20_000).refine(multiline);

const searchSchema = z.object({
  term: text(1, 200),
  limit: z.number().int().min(1).max(MAX_RESULTS).default(20),
});
const issueSchema = z.object({ issue: issueRef });
const createSchema = z.object({
  team: z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/),
  title: text(1, 255),
  description: body.optional(),
  priority: z.number().int().min(0).max(4).optional(),
});
const commentSchema = z.object({ issue: issueRef, body });
const stateSchema = z.object({ issue: issueRef, state_id: uuid });

const ISSUE_HELP = 'issue is an identifier such as ENG-123 or the issue UUID';

/** Personal API keys go in Authorization as they are (no Bearer prefix), never in the URL. */
export function createLinearApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const key = env.LINEAR_API_KEY?.trim() ?? '';
  return createJsonApi({
    vendor: 'Linear',
    base: LINEAR_BASE,
    credentials: [{ name: 'LINEAR_API_KEY', value: key }],
    headers: { Authorization: key },
    authHint: 'Check LINEAR_API_KEY.',
    hooks,
  });
}

// Every value travels in GraphQL variables; no query is ever built from input.
const ISSUE_FIELDS = 'id identifier title priority priorityLabel url createdAt updatedAt state { id name type } assignee { displayName } team { key }';

export const SEARCH_QUERY = 'query VigylSearch($term: String!, $first: Int!) { searchIssues(term: $term, first: $first) { nodes { ' +
  ISSUE_FIELDS + ' } } }';
export const ISSUE_QUERY = 'query VigylIssue($id: String!) { issue(id: $id) { ' + ISSUE_FIELDS + ' description ' +
  'labels(first: 20) { nodes { name } } team { key name states(first: 50) { nodes { id name type } } } ' +
  'comments(first: 50) { nodes { body createdAt user { displayName } } } } }';
export const TEAM_QUERY = 'query VigylTeam($key: String!) { teams(filter: { key: { eq: $key } }, first: 1) { nodes { id key } } }';
export const CREATE_MUTATION = 'mutation VigylCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier url title } } }';
export const COMMENT_MUTATION = 'mutation VigylComment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }';
export const UPDATE_MUTATION = 'mutation VigylState($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { identifier state { name } } } }';

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;
const nodes = (value: unknown): unknown[] => (Array.isArray(obj(value).nodes) ? (obj(value).nodes as unknown[]) : []);
/** Display names only: user ids and email addresses are left out. */
const person = (value: unknown): string | undefined => str(obj(value).displayName, 100);

function issueView(value: unknown): Obj {
  const i = obj(value);
  return {
    identifier: str(i.identifier, 30),
    title: str(i.title, 300),
    state: str(obj(i.state).name, 60),
    state_type: str(obj(i.state).type, 30),
    priority: str(i.priorityLabel, 30) ?? num(i.priority),
    assignee: person(i.assignee),
    team: str(obj(i.team).key, 20),
    created: str(i.createdAt, 40),
    updated: str(i.updatedAt, 40),
    url: str(i.url, 300),
  };
}

export function registerLinearTools(server: McpServer, api: JsonApi): void {
  const tool = toolRegistrar(server, 'Linear', TOOL_RISKS);
  const gql = <T>(query: string, variables: Record<string, unknown>): Promise<T> => graphql<T>(api, GRAPHQL_PATH, query, variables);

  const loadIssue = async (issue: string): Promise<Obj> => {
    const res = await gql<{ issue?: unknown }>(ISSUE_QUERY, { id: issue });
    const found = obj(res.issue);
    if (!str(found.id)) throw new VendorError('Linear has no issue ' + issue + '.');
    return found;
  };
  const succeeded = (payload: unknown, what: string): Obj => {
    const p = obj(payload);
    if (p.success !== true) throw new VendorError('Linear did not ' + what + '.');
    return p;
  };

  tool('linear_search_issues', {
    title: 'Search Linear issues',
    description: 'Search issues by text (default 20, max ' + MAX_RESULTS + '). Returns identifier, title, state, priority, assignee name and dates.',
    schema: searchSchema,
    invalid: 'Invalid search: term is 1-200 printable characters, limit 1-' + MAX_RESULTS + '.',
  }, async ({ term, limit }) => {
    const res = await gql<{ searchIssues?: unknown }>(SEARCH_QUERY, { term, first: limit });
    return dataResult('linear issues', nodes(res.searchIssues).slice(0, limit).map(issueView));
  });

  tool('linear_issue', {
    title: 'Get a Linear issue',
    description: 'Show one issue: title, state, assignee name, description, labels, the last ' + MAX_COMMENTS + ' comments and the workflow states of its team (ids for linear_update_state).',
    schema: issueSchema,
    invalid: 'Invalid issue: ' + ISSUE_HELP + '.',
  }, async ({ issue }) => {
    const i = await loadIssue(issue);
    const comments = nodes(i.comments)
      .map(obj)
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
      .slice(0, MAX_COMMENTS);
    return dataResult('linear issue', {
      ...issueView(i),
      description: str(i.description, 4000),
      labels: strings(nodes(i.labels).map((l) => obj(l).name), 20, 100),
      comments: comments.map((c) => ({ author: person(c.user), created: str(c.createdAt, 40), body: str(c.body, 2000) })),
      team_states: nodes(obj(i.team).states).map((s) => ({ id: str(obj(s).id, 36), name: str(obj(s).name, 60), type: str(obj(s).type, 30) })),
    });
  });

  tool('linear_create_issue', {
    title: 'Create a Linear issue',
    description: 'Create an issue in a team (key such as ENG) with a title, optional description and priority (0 none, 1 urgent to 4 low). Requires approval.',
    schema: createSchema,
    invalid: 'Invalid issue: team is an upper-case team key, title 1-255 characters on one line, description up to 20000 characters, priority 0-4.',
  }, async ({ team, title, description, priority }) => {
    const teams = await gql<{ teams?: unknown }>(TEAM_QUERY, { key: team });
    const teamId = str(obj(nodes(teams.teams)[0]).id, 36);
    if (!teamId || !UUID.test(teamId)) throw new VendorError('Linear has no team with the key ' + team + '.');
    const input: Obj = { teamId, title };
    if (description !== undefined) input.description = description;
    if (priority !== undefined) input.priority = priority;
    const res = await gql<{ issueCreate?: unknown }>(CREATE_MUTATION, { input });
    const created = obj(succeeded(res.issueCreate, 'create the issue').issue);
    return dataResult('linear issue created', { identifier: str(created.identifier, 30), title: str(created.title, 300), url: str(created.url, 300) });
  });

  tool('linear_comment', {
    title: 'Comment on a Linear issue',
    description: 'Add a comment (Markdown) to an issue. Requires approval.',
    schema: commentSchema,
    invalid: 'Invalid comment: ' + ISSUE_HELP + '; body 1-20000 characters.',
  }, async ({ issue, body: comment }) => {
    const found = await loadIssue(issue);
    const res = await gql<{ commentCreate?: unknown }>(COMMENT_MUTATION, { input: { issueId: found.id, body: comment } });
    const created = obj(succeeded(res.commentCreate, 'add the comment').comment);
    return dataResult('linear comment added', { issue: str(found.identifier, 30), comment_id: str(created.id, 36) });
  });

  tool('linear_update_state', {
    title: 'Change a Linear issue state',
    description: 'Move an issue to a workflow state of its team, by a state id from linear_issue. The id is checked against the team first. Requires approval.',
    schema: stateSchema,
    invalid: 'Invalid state change: ' + ISSUE_HELP + '; state_id is a state UUID listed by linear_issue.',
  }, async ({ issue, state_id }) => {
    const found = await loadIssue(issue);
    const state = nodes(obj(found.team).states).map(obj).find((s) => s.id === state_id);
    if (!state) throw new VendorError('State ' + state_id + ' is not a workflow state of the team of ' + issue + '. See linear_issue.');
    const res = await gql<{ issueUpdate?: unknown }>(UPDATE_MUTATION, { id: found.id, input: { stateId: state_id } });
    const updated = obj(succeeded(res.issueUpdate, 'change the state').issue);
    return dataResult('linear issue updated', { issue: str(updated.identifier, 30) ?? str(found.identifier, 30), state: str(obj(updated.state).name, 60) });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerLinearTools(server, createLinearApi()));
}
