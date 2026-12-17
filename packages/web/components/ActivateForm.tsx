'use client';

import { useEffect, useId, useState, type FormEvent } from 'react';
import { billingUrl } from '@/lib/config';
import { content, PLAN_NAMES } from '@/lib/content';
import { activateCommand, checkLicense, formatValidUntil, normaliseKeyInput, type CheckResult } from '@/lib/license';

type State = { kind: 'idle' } | { kind: 'checking' } | { kind: 'done'; key: string; result: CheckResult };

export function ActivateForm() {
  const s = content.activate;
  const inputId = useId();
  const statusId = useId();
  const [key, setKey] = useState('');
  const [visible, setVisible] = useState(false);
  const [state, setState] = useState<State>({ kind: 'idle' });
  // Until hydration the button stays disabled, so the form cannot be
  // submitted natively before the handler exists.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (state.kind === 'checking') return;
    const typed = normaliseKeyInput(key);
    setState({ kind: 'checking' });
    const result = await checkLicense(typed, billingUrl('/license/validate'), (url, init) => fetch(url, init));
    setState({ kind: 'done', key: typed, result });
  }

  return (
    <div className="mt-8 max-w-2xl">
      {/* No action, no method that carries data, and the input has no name:
          even a native submit could not put the key in a URL. */}
      <form onSubmit={onSubmit} noValidate>
        <label htmlFor={inputId} className="block font-mono text-sm">
          {s.keyLabel}
        </label>
        <div className="mt-2 flex min-w-0 gap-2">
          <input
            id={inputId}
            type={visible ? 'text' : 'password'}
            value={key}
            onChange={(e) => setKey(e.target.value)}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            aria-describedby={statusId}
            className="min-w-0 flex-1 rounded border border-border bg-surface px-3 py-2 font-mono text-sm text-fg placeholder:text-muted focus:border-fg"
          />
          <button
            type="button"
            onClick={() => setVisible((v) => !v)}
            aria-controls={inputId}
            aria-pressed={visible}
            className="shrink-0 rounded border border-border px-3 py-2 font-mono text-sm text-muted hover:border-fg hover:text-fg"
          >
            {visible ? s.hide : s.show}
          </button>
        </div>
        <button
          type="submit"
          disabled={!ready || state.kind === 'checking'}
          className="mt-4 rounded bg-fg px-4 py-2 font-mono text-sm font-semibold text-bg hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
        >
          {state.kind === 'checking' ? s.checking : s.submit}
        </button>
      </form>

      <noscript>
        <p className="mt-4 text-sm text-muted">{s.noscript}</p>
      </noscript>

      <p className="mt-4 text-sm leading-relaxed text-muted">{s.privacy}</p>

      <div id={statusId} aria-live="polite" className="mt-8">
        {state.kind === 'done' ? <Result keyText={state.key} result={state.result} /> : null}
      </div>
    </div>
  );
}

function Result({ keyText, result }: { keyText: string; result: CheckResult }) {
  const s = content.activate;
  if (result.kind !== 'valid') {
    const message =
      result.kind === 'bad-shape'
        ? s.errors.badShape
        : result.kind === 'invalid'
          ? s.errors.invalid
          : result.kind === 'network'
            ? s.errors.network
            : result.kind === 'timeout'
              ? s.errors.timeout
              : s.errors.unexpected;
    return (
      <p role="alert" className="rounded border border-border bg-surface p-4 text-sm leading-relaxed">
        {message}
      </p>
    );
  }

  const until = formatValidUntil(result.validUntil) ?? result.validUntil;
  return (
    <div className="rounded border border-fg bg-surface p-5">
      <h2 className="text-lg font-semibold">{s.result.heading}</h2>
      <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
        <dt className="text-muted">{s.result.plan}</dt>
        <dd>{PLAN_NAMES[result.plan]}</dd>
        <dt className="text-muted">{s.result.seats}</dt>
        <dd>{result.seats}</dd>
        <dt className="text-muted">{s.result.validUntil}</dt>
        <dd>{until}</dd>
      </dl>
      <p className="mt-6 font-mono text-xs text-muted">{s.result.commandLabel}</p>
      <pre className="mt-2 overflow-x-auto rounded border border-border bg-bg p-3 font-mono text-sm">
        <code>{activateCommand(keyText)}</code>
      </pre>
      <p className="mt-6 text-sm text-muted">{s.result.usage}</p>
      <pre className="mt-2 overflow-x-auto rounded border border-border bg-bg p-3 font-mono text-sm">
        <code>{s.result.usageCommand}</code>
      </pre>
    </div>
  );
}
