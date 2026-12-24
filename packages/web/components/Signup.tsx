'use client';

import { useState, type FormEvent, type ReactNode } from 'react';
import { content } from '@/lib/content';

type SignupName = 'newsletter' | 'waitlist';

export function NetlifyForm({ name, children }: { name: SignupName | 'enterprise'; children: ReactNode }) {
  const s = content.signup;
  const copy = name === 'enterprise' ? content.enterprise.contact : s[name];
  const error = name === 'enterprise' ? content.enterprise.contact.error : s.error;
  const [status, setStatus] = useState<'idle' | 'pending' | 'error' | 'success'>('idle');

  const messages = { idle: '', pending: s.pending, success: copy.success, error };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (status === 'pending') return;
    const form = event.currentTarget;
    const body = new URLSearchParams();
    new FormData(form).forEach((value, key) => body.append(key, String(value)));
    setStatus('pending');
    try {
      const result = await fetch('/__forms.html', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
      });
      if (!result.ok) throw new Error();
      form.reset();
      setStatus('success');
    } catch {
      setStatus('error');
    }
  }

  return (
    <form name={name} data-netlify="true" data-netlify-honeypot="bot-field"
      method="post" action="/__forms.html" onSubmit={submit}>
      <input type="hidden" name="form-name" value={name} />
      <input hidden name="bot-field" autoComplete="off" tabIndex={-1} />
      {children}
      <button disabled={status === 'pending'}>{copy.submit}</button>
      <output aria-live="polite">{messages[status]}</output>
    </form>
  );
}

export function Signup({ name = 'waitlist' }: { name?: SignupName }) {
  const s = content.signup;
  const copy = s[name];
  return (
    <section id="waitlist" className="invitation">
      <div className="wrap">
        <h2>{copy.title} <span>{copy.subtitle}</span></h2>
        <NetlifyForm name={name}>
          <input type="email" name="email" autoComplete="email" required maxLength={254}
            aria-label={s.email} placeholder={s.placeholder} />
        </NetlifyForm>
      </div>
    </section>
  );
}
