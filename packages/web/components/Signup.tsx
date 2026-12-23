'use client';

import { useState, type FormEvent } from 'react';
import { content } from '@/lib/content';

export function Signup({ name = 'waitlist' }: { name?: 'newsletter' | 'waitlist' }) {
  const s = content.signup;
  const copy = s[name];
  const [status, setStatus] = useState<'idle' | 'pending' | 'error' | 'success'>('idle');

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
    <section id="waitlist" className="invitation">
      <div className="wrap">
        <h2>{copy.title} <span>{copy.subtitle}</span></h2>
        <form name={name} data-netlify="true" data-netlify-honeypot="bot-field"
          method="post" action="/__forms.html" onSubmit={submit}>
          <input type="hidden" name="form-name" value={name} />
          <input hidden name="bot-field" autoComplete="off" tabIndex={-1} />
          <input type="email" name="email" autoComplete="email" required maxLength={254}
            aria-label={s.email} placeholder={s.placeholder} />
          <button disabled={status === 'pending'}>{copy.submit}</button>
          <output aria-live="polite">{status === 'idle' ? null : status === 'success' ? copy.success : s[status]}</output>
        </form>
      </div>
    </section>
  );
}
