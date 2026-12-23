import type { searchIndex } from './index';

export type Index = typeof searchIndex;

export function search(index: Index, query: string) {
  const phrase = query.toLowerCase().trim();
  if (!phrase) return [];
  const words = phrase.split(/ +/);
  return index.flatMap(({ href, title, label, passages }) => {
    const name = title.toLowerCase();
    const topic = label.toLowerCase();
    let best = -1;
    let heading = '';
    let anchor = '';
    for (const part of passages) {
      const section = part.heading.toLowerCase();
      let score = name === phrase ? 100 : 0;
      for (const word of words) {
        if (name.includes(word)) score += 10;
        else if (section.includes(word)) score += 5;
        else if (topic.includes(word)) score += 2;
        else if (part.text.includes(word)) score += 1;
        else { score = -1; break; }
      }
      if (score > best) {
        best = score;
        heading = part.heading;
        anchor = part.id;
      }
    }
    return best < 0 ? [] : [{ title, detail: heading || label, score: best, href: anchor ? href + '#' + anchor : href }];
  }).sort((a, b) => b.score - a.score);
}
