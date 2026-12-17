'use client';

import { useEffect, useRef, useState } from 'react';
import { content } from '@/lib/content';

export function Hero() {
  const film = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [available, setAvailable] = useState(false);
  const s = content.hero;

  useEffect(() => {
    const video = film.current!;
    if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) setAvailable(true);
    const preference = matchMedia('(prefers-reduced-motion: reduce)');
    function update() {
      if (preference.matches) video.pause();
      else void video.play().catch(() => setPlaying(false));
    }
    update();
    preference.addEventListener('change', update);
    return () => preference.removeEventListener('change', update);
  }, []);

  return (
    <section className="opening">
      <div className="hero">
        <video ref={film} muted playsInline loop preload="metadata" aria-hidden="true"
          src="/media/orbit-word.mp4" poster="/media/signal.jpg"
          onCanPlay={() => setAvailable(true)} onError={() => setAvailable(false)}
          onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} />
        {available && <button type="button" className="playback" aria-label={playing ? s.pause : s.play}
          onClick={() => playing ? film.current?.pause() : void film.current?.play().catch(() => setPlaying(false))}>
          {playing ? 'Ⅱ' : '▶'}
        </button>}
        <div className="wrap">
          <h1>{s.heading[0]}<br />{s.heading[1]}</h1>
          <div className="pitch">
            <p>{content.meta.description}</p>
            <div className="flex flex-wrap gap-3">
              <a className="button" href={s.primary.href}>{s.primary.label}</a>
              <a className="button outline-button" href={s.secondary.href}>{s.secondary.label}</a>
            </div>
          </div>
        </div>
      </div>
      <div className="ticker">
        {[0, 1].map((i) => (
          <ul key={i} aria-hidden={i === 1}>
            {s.tools.map((tool) => <li key={tool}>{tool}</li>)}
          </ul>
        ))}
      </div>
    </section>
  );
}
