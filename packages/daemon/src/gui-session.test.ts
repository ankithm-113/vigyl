/**
 * Part 3, feature 162: the computer-use controller with a fake driver. The
 * allow-list, the step cap, the approval on anything that changes, and the
 * recording, none of which a driver can skip.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import {
  GuiApprovalStoreGate,
  GuiSession,
  classify,
  urlAllowed,
  type GateAnswer,
  type GuiAction,
  type GuiApprovalGate,
  type GuiDriver,
  type GuiElementInfo,
  type GuiLocation,
  type GuiStepSubject,
} from './gui-session';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function stateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-gui-'));
}

/** A desktop with a few elements; records what it was asked to do. */
class FakeDesktop implements GuiDriver {
  readonly kind: 'desktop' | 'browser';
  performed: GuiAction[] = [];
  where: GuiLocation;
  elements = new Map<string, GuiElementInfo>();
  afterPerform?: (action: GuiAction) => void;
  closed = false;

  constructor(kind: 'desktop' | 'browser' = 'desktop', where: GuiLocation = { app: 'Legacy Admin' }) {
    this.kind = kind;
    this.where = where;
  }

  async location(): Promise<GuiLocation> {
    return { ...this.where };
  }
  async screenshot(): Promise<Buffer> {
    return PNG;
  }
  async describe(target: string): Promise<GuiElementInfo | undefined> {
    return this.elements.get(target);
  }
  async perform(action: GuiAction): Promise<{ text?: string }> {
    this.performed.push(action);
    this.afterPerform?.(action);
    return action.kind === 'read_text' ? { text: 'Queue depth: 4' } : {};
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

/** A gate that answers as told and remembers what it was asked. */
function gate(answer: GateAnswer): GuiApprovalGate & { asked: GuiStepSubject[] } {
  const asked: GuiStepSubject[] = [];
  return {
    asked,
    async request(subject) {
      asked.push(subject);
      return answer;
    },
  };
}

const ALLOW = { apps: ['Legacy Admin'], urls: ['https://dash.example.com/app/'] };

describe('the allow-list', () => {
  it('matches an origin and a path prefix, never a look-alike host', () => {
    assert.equal(urlAllowed('https://dash.example.com/app/orders', ALLOW), true);
    assert.equal(urlAllowed('https://dash.example.com/app', ALLOW), true);
    assert.equal(urlAllowed('https://dash.example.com/admin', ALLOW), false);
    assert.equal(urlAllowed('https://dash.example.com.evil.net/app/', ALLOW), false);
    assert.equal(urlAllowed('http://dash.example.com/app/', ALLOW), false);
    assert.equal(urlAllowed('https://user:pw@dash.example.com/app/', ALLOW), false);
    assert.equal(urlAllowed('javascript:alert(1)', ALLOW), false);
  });

  it('refuses to switch to an app that is not on the list, without asking anyone', async () => {
    const driver = new FakeDesktop();
    const g = gate('approved');
    const session = new GuiSession({ driver, allow: ALLOW, maxSteps: 5, gate: g, stateDir: stateDir(), owner: 'dev-1' });
    const out = await session.step({ kind: 'focus_app', app: 'Terminal' });
    assert.equal(out.ok, false);
    assert.equal(out.ok === false && out.code, 'not_allowed');
    assert.equal(driver.performed.length, 0);
    assert.equal(g.asked.length, 0);
  });

  it('closes the session when the app in front is not on the list', async () => {
    const driver = new FakeDesktop('desktop', { app: 'Finder' });
    const session = new GuiSession({ driver, allow: ALLOW, maxSteps: 5, gate: gate('approved'), stateDir: stateDir() });
    const out = await session.step({ kind: 'screenshot' });
    assert.equal(out.ok === false && out.code, 'left_allow_list');
    assert.equal(session.isClosed, true);
    assert.equal(driver.closed, true);
    assert.equal(driver.performed.length, 0);
  });

  it('closes the session when a step lands outside the list', async () => {
    const driver = new FakeDesktop();
    driver.elements.set('#open', { role: 'button', inForm: false, submits: false, label: 'Open shell' });
    driver.afterPerform = () => {
      driver.where = { app: 'Terminal' };
    };
    const session = new GuiSession({ driver, allow: ALLOW, maxSteps: 5, gate: gate('approved'), stateDir: stateDir() });
    const out = await session.step({ kind: 'click', target: '#open' });
    assert.equal(out.ok === false && out.code, 'left_allow_list');
    assert.equal(session.isClosed, true);
    const next = await session.step({ kind: 'screenshot' });
    assert.equal(next.ok === false && next.code, 'closed');
  });
});

describe('the step cap', () => {
  it('counts every attempt, refused ones too, and closes at the cap', async () => {
    const driver = new FakeDesktop();
    const session = new GuiSession({ driver, allow: ALLOW, maxSteps: 3, gate: gate('denied'), stateDir: stateDir() });
    assert.equal((await session.step({ kind: 'screenshot' })).ok, true);
    assert.equal((await session.step({ kind: 'focus_app', app: 'Terminal' })).ok, false);
    assert.equal((await session.step({ kind: 'read_text' })).ok, true);
    const fourth = await session.step({ kind: 'screenshot' });
    assert.equal(fourth.ok === false && fourth.code, 'step_cap');
    assert.equal(session.isClosed, true);
    assert.equal(session.stepCount, 3);
  });
});

describe('approval on anything that changes', () => {
  it('classifies only the closed read list, allowed navigation and plain allowed links as reads', () => {
    assert.equal(classify('desktop', { kind: 'screenshot' }, undefined, ALLOW), 'read');
    assert.equal(classify('desktop', { kind: 'scroll', dy: 100 }, undefined, ALLOW), 'read');
    assert.equal(classify('desktop', { kind: 'click', target: 'x' }, { role: 'link', inForm: false, submits: false, label: 'x', href: 'https://dash.example.com/app/a' }, ALLOW), 'change');
    assert.equal(classify('browser', { kind: 'click', target: 'a' }, { role: 'link', inForm: false, submits: false, label: 'a', href: 'https://dash.example.com/app/a' }, ALLOW), 'read');
    assert.equal(classify('browser', { kind: 'click', target: 'b' }, { role: 'button', inForm: true, submits: true, label: 'Save' }, ALLOW), 'change');
    assert.equal(classify('browser', { kind: 'click', target: 'c' }, { role: 'button', inForm: false, submits: false, label: 'Delete' }, ALLOW), 'change');
    assert.equal(classify('browser', { kind: 'click', target: 'd' }, undefined, ALLOW), 'change');
    assert.equal(classify('browser', { kind: 'type', target: 'e', text: 'x' }, undefined, ALLOW), 'change');
    assert.equal(classify('browser', { kind: 'key', key: 'Enter' }, undefined, ALLOW), 'change');
    assert.equal(classify('browser', { kind: 'navigate', url: 'https://other.example.com/' }, undefined, ALLOW), 'change');
    assert.equal(classify('browser', { kind: 'bogus' as never }, undefined, ALLOW), 'change');
  });

  it('asks before a submit and does not click when it is denied', async () => {
    const driver = new FakeDesktop();
    driver.elements.set('#save', { role: 'button', inForm: true, submits: true, label: 'Save settings' });
    const g = gate('denied');
    const session = new GuiSession({ driver, allow: ALLOW, maxSteps: 5, gate: g, stateDir: stateDir(), owner: 'dev-1' });
    const out = await session.step({ kind: 'click', target: '#save' });
    assert.equal(out.ok === false && out.code, 'denied');
    assert.equal(driver.performed.length, 0);
    assert.equal(g.asked.length, 1);
    assert.match(g.asked[0]?.summary ?? '', new RegExp('Save settings'));
    assert.match(g.asked[0]?.summary ?? '', new RegExp('submits'));
  });

  it('clicks once approved', async () => {
    const driver = new FakeDesktop();
    driver.elements.set('#save', { role: 'button', inForm: true, submits: true, label: 'Save' });
    const session = new GuiSession({ driver, allow: ALLOW, maxSteps: 5, gate: gate('approved'), stateDir: stateDir() });
    const out = await session.step({ kind: 'click', target: '#save' });
    assert.equal(out.ok, true);
    assert.equal(out.ok && out.verdict, 'change');
    assert.deepEqual(driver.performed.map((a) => a.kind), ['click']);
  });

  it('an expired approval runs nothing', async () => {
    const driver = new FakeDesktop();
    const session = new GuiSession({ driver, allow: ALLOW, maxSteps: 5, gate: gate('expired'), stateDir: stateDir() });
    const out = await session.step({ kind: 'type', text: 'hello' });
    assert.equal(out.ok === false && out.code, 'expired');
    assert.equal(driver.performed.length, 0);
  });

  it('reads without asking', async () => {
    const driver = new FakeDesktop();
    const g = gate('denied');
    const session = new GuiSession({ driver, allow: ALLOW, maxSteps: 5, gate: g, stateDir: stateDir() });
    const out = await session.step({ kind: 'read_text' });
    assert.equal(out.ok && out.text, 'Queue depth: 4');
    assert.equal(g.asked.length, 0);
  });

  it('the store gate only lets the session owner approve, once', async () => {
    const store = new GuiApprovalStoreGate(60);
    const driver = new FakeDesktop();
    driver.elements.set('#go', { role: 'button', inForm: false, submits: false, label: 'Go' });
    const session = new GuiSession({ driver, allow: ALLOW, maxSteps: 5, gate: store, stateDir: stateDir(), owner: 'dev-1' });
    const running = session.step({ kind: 'click', target: '#go' });
    // Wait for the approval to be created.
    for (let i = 0; i < 50 && store.pending().length === 0; i++) await new Promise((r) => setImmediate(r));
    const pending = store.pending()[0];
    assert.ok(pending);
    assert.equal(store.approve(pending.id, 'someone-else'), false);
    assert.equal(driver.performed.length, 0);
    assert.equal(store.approve(pending.id, 'dev-1'), true);
    assert.equal(store.approve(pending.id, 'dev-1'), false);
    const out = await running;
    assert.equal(out.ok, true);
    assert.equal(driver.performed.length, 1);
  });

  it('the store gate expires a step nobody answered', async () => {
    const store = new GuiApprovalStoreGate(0);
    const driver = new FakeDesktop();
    const session = new GuiSession({ driver, allow: ALLOW, maxSteps: 5, gate: store, stateDir: stateDir(), owner: 'dev-1' });
    const out = await session.step({ kind: 'key', key: 'Enter' });
    assert.equal(out.ok === false && out.code, 'expired');
    assert.equal(driver.performed.length, 0);
  });
});

describe('the recording', () => {
  it('keeps a screenshot before and after each step and never the typed text', async () => {
    const dir = stateDir();
    const driver = new FakeDesktop();
    driver.elements.set('#pw', { role: 'input', inForm: true, submits: false, label: 'Password' });
    const session = new GuiSession({ driver, allow: ALLOW, maxSteps: 5, gate: gate('approved'), stateDir: dir });
    await session.step({ kind: 'screenshot' });
    await session.step({ kind: 'type', target: '#pw', text: 'correct horse battery' });
    const files = fs.readdirSync(session.recorder.dir).sort();
    assert.deepEqual(files, ['001-after.png', '001-before.png', '002-after.png', '002-before.png', 'steps.jsonl']);
    const steps = session.recorder.steps();
    assert.equal(steps.length, 2);
    assert.equal(steps[1]?.textLength, 'correct horse battery'.length);
    const raw = fs.readFileSync(path.join(session.recorder.dir, 'steps.jsonl'), 'utf8');
    assert.equal(raw.includes('horse'), false);
    assert.ok(session.recorder.dir.startsWith(path.join(dir, 'recordings', 'gui')));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(session.recorder.dir, '001-before.png')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(session.recorder.dir).mode & 0o777, 0o700);
    }
  });

  it('records refused and denied steps too', async () => {
    const driver = new FakeDesktop();
    const session = new GuiSession({ driver, allow: ALLOW, maxSteps: 5, gate: gate('denied'), stateDir: stateDir() });
    await session.step({ kind: 'focus_app', app: 'Terminal' });
    await session.step({ kind: 'key', key: 'Enter' });
    assert.deepEqual(session.recorder.steps().map((s) => s.outcome), ['refused', 'denied']);
  });
});
