import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { LlmProvider } from './llm';
import {
  acceptablePolish,
  buildEntries,
  classifyMessage,
  fetchPullRequests,
  generateReleaseNotes,
  parseRange,
  renderMarkdown,
  type Commit,
  type GitRunner,
} from './release-notes';

const NL = String.fromCharCode(10);
const US = String.fromCharCode(31);
const RS = String.fromCharCode(30);

/** What `git log --format=%H%x1f%s%x1f%b%x1f%an%x1e` prints for these commits. */
function gitOutput(commits: Commit[]): string {
  return commits.map((c) => c.sha + US + c.subject + US + c.body + US + c.author + RS).join(NL);
}

const sha = (n: number): string => String(n).padStart(40, 'a');

const FIXTURE: Commit[] = [
  { sha: sha(1), subject: 'Merge pull request #12 from acme/login', body: 'feat(auth): sign in with SSO', author: 'ann' },
  { sha: sha(2), subject: 'feat(auth): add the SAML button', body: '', author: 'ann' },
  { sha: sha(3), subject: 'fix: stop the crash on empty carts (#14)', body: '', author: 'bo' },
  { sha: sha(4), subject: 'refactor!: drop the v1 API', body: '', author: 'cy' },
  { sha: sha(5), subject: 'chore(deps): bump left-pad', body: 'BREAKING CHANGE: needs Node 22', author: 'dependabot' },
  { sha: sha(6), subject: "Merge branch 'main' into feature", body: '', author: 'ann' },
  { sha: sha(7), subject: 'Update the README', body: '', author: 'di' },
  { sha: sha(8), subject: 'Tidy the logger (#15)', body: '', author: 'ed' },
];

function fakeGit(commits: Commit[]): { git: GitRunner; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    git: async (args) => {
      calls.push([...args]);
      return { code: 0, stdout: gitOutput(commits), stderr: '' };
    },
  };
}

describe('release notes', () => {
  it('reads a plain range only', () => {
    assert.deepEqual(parseRange('v1.2.0..v1.3.0'), { from: 'v1.2.0', to: 'v1.3.0' });
    assert.deepEqual(parseRange('v1.2.0..'), { from: 'v1.2.0', to: 'HEAD' });
    for (const bad of ['--upload-pack=x..HEAD', 'a..b..c', 'v1 ..v2', 'v1...v2', '-x..y', 'a..b;rm']) assert.equal(parseRange(bad), undefined, bad);
  });

  it('classifies conventional commits, the ! and the BREAKING CHANGE footer', () => {
    assert.deepEqual(classifyMessage('feat(ui): dark mode'), { group: 'feat', type: 'feat', scope: 'ui', text: 'dark mode' });
    assert.equal(classifyMessage('fix!: new config format').group, 'breaking');
    assert.equal(classifyMessage('docs: typo', 'BREAKING CHANGE: none really').group, 'breaking');
    assert.deepEqual(classifyMessage('Update the README'), { group: 'other', text: 'Update the README' });
  });

  it('groups from git alone: PR merges, squashes, breaking, and no merge-branch noise', async () => {
    const { git, calls } = fakeGit(FIXTURE);
    const notes = await generateReleaseNotes({ workspace: '/repo', range: 'v1.0.0..v1.1.0', git });
    assert.deepEqual(calls[0]!.slice(-2), ['--end-of-options', 'v1.0.0..v1.1.0']);
    const byGroup = (g: string) => notes.entries.filter((e) => e.group === g).map((e) => e.pr ?? e.sha);
    assert.deepEqual(byGroup('feat'), [12, sha(2).slice(0, 7)]);
    assert.deepEqual(byGroup('fix'), [14]);
    assert.deepEqual(byGroup('breaking'), [sha(4).slice(0, 7), sha(5).slice(0, 7)]);
    assert.deepEqual(byGroup('other'), [sha(7).slice(0, 7), 15]);
    assert.equal(notes.entries.find((e) => e.pr === 12)?.text, 'sign in with SSO');
    const md = renderMarkdown(notes);
    assert.ok(md.startsWith('# Release notes: v1.0.0..v1.1.0'));
    assert.ok(md.indexOf('## Breaking changes') < md.indexOf('## Features'));
    assert.ok(md.includes('- **auth:** sign in with SSO (#12 by ann)'));
    assert.ok(!md.includes('Merge branch'));
    assert.ok(!md.includes('Draft'));
  });

  it('PR labels lift a change into a group; titles come from the forge', async () => {
    const pulls = new Map([
      [15, { number: 15, title: 'Tidy the logger', labels: ['bug'], author: 'ed', url: 'https://github.com/acme/shop/pull/15' }],
      [14, { number: 14, title: 'fix: stop the crash on empty carts', labels: ['breaking-change'], author: 'bo' }],
    ]);
    const entries = buildEntries(FIXTURE, pulls);
    assert.equal(entries.find((e) => e.pr === 15)?.group, 'fix');
    assert.equal(entries.find((e) => e.pr === 15)?.url, 'https://github.com/acme/shop/pull/15');
    assert.equal(entries.find((e) => e.pr === 14)?.group, 'breaking');
  });

  it('fetches PR facts from GitHub with the token in a header, skipping any it cannot read', async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
      if (String(url).endsWith('/14')) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify({ title: 'feat: x', labels: [{ name: 'enhancement' }], user: { login: 'ann' }, html_url: 'https://github.com/acme/shop/pull/12' }), { status: 200 });
    }) as typeof fetch;
    const token = ['test', 'value', String(process.pid)].join('-');
    const pulls = await fetchPullRequests({ kind: 'github', repo: 'acme/shop', token }, [12, 14, 12], fetcher);
    assert.deepEqual([...pulls.keys()], [12]);
    assert.equal(seen.length, 2);
    assert.equal(seen[0]!.url, 'https://api.github.com/repos/acme/shop/pulls/12');
    assert.equal(seen[0]!.auth, 'Bearer ' + token);
    await assert.rejects(fetchPullRequests({ kind: 'github', repo: '../x' }, [1], fetcher), /owner[/]repo/);
  });

  it('polish rewords only; any fact the model adds is thrown away, and the notes say draft', async () => {
    const { git } = fakeGit(FIXTURE.slice(2, 4));
    const llm: LlmProvider = {
      name: 'openai',
      model: 'test-model',
      structured: async () => ({
        parsed: { entries: [
          { id: 'e1', text: 'Fixed a crash when the cart is empty' },
          { id: 'e2', text: 'Removed the v1 API, see #99 and https://example.com' },
          { id: 'e9', text: 'An entry nobody asked for' },
        ] },
        stopReason: 'end',
        totalTokens: 10,
      }),
    } as unknown as LlmProvider;
    const notes = await generateReleaseNotes({ workspace: '/repo', range: 'a..b', git, llm });
    assert.equal(notes.polishedBy, 'openai:test-model');
    assert.deepEqual(notes.entries.map((e) => e.text), ['Fixed a crash when the cart is empty', 'drop the v1 API']);
    assert.deepEqual(notes.entries.map((e) => e.pr ?? e.sha), [14, sha(4).slice(0, 7)], 'references come from git');
    assert.equal(notes.entries.length, 2, 'the model cannot add an entry');
    assert.match(renderMarkdown(notes), /Draft: the wording was polished by a model/);
    assert.equal(acceptablePolish('x', 'thanks @someone'), false);
    assert.equal(acceptablePolish('x', 'line' + NL + 'break'), false);
  });

  it('says why git failed', async () => {
    const git: GitRunner = async () => ({ code: 128, stdout: '', stderr: "fatal: bad revision 'v9..v10'" + NL });
    await assert.rejects(generateReleaseNotes({ workspace: '/repo', range: 'v9..v10', git }), /git log failed: fatal: bad revision/);
  });
});
