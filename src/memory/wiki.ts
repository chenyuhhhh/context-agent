/** Links between topic pages: `[[slug]]` or `[[slug|label]]`. */

const LINK = /\[\[([^\[\]|\n]+)(?:\|([^\[\]\n]+))?\]\]/g;

export function linksIn(body: string): string[] {
  return [...new Set([...body.matchAll(LINK)].map((match) => match[1]!.trim().toLowerCase()))];
}

export function backlinksTo(slug: string, pages: Readonly<Record<string, string>>): string[] {
  return Object.keys(pages).filter((other) => other !== slug && linksIn(pages[other]!).includes(slug)).sort();
}

export interface LinkRepair {
  page: string;
  from: string;
  /** Undefined when nothing matched and the link became plain text. */
  to?: string;
}

/**
 * Make every link resolve.
 *
 * Pages written in separate passes guess at each other's names. A guess that shares its words with
 * exactly one page is repointed; anything else becomes plain text, because a dead link costs the
 * reader a failed lookup every time it is followed.
 */
export function repairLinks(pages: Readonly<Record<string, string>>): { pages: Record<string, string>; repairs: LinkRepair[] } {
  const slugs = Object.keys(pages);
  const repairs: LinkRepair[] = [];
  const resolve = (target: string): string | undefined => {
    const normalized = target.toLowerCase().replace(/^topics\//, "").replace(/\.md$/, "").replace(/[^a-z0-9._-]+/g, "-");
    if (slugs.includes(normalized)) return normalized;
    const words = normalized.split(/[-_.]+/).filter(Boolean);
    if (words.length === 0) return undefined;
    const near = slugs.filter((slug) => {
      const own = slug.split(/[-_.]+/);
      return words.every((word) => own.includes(word)) || own.every((word) => words.includes(word));
    });
    return near.length === 1 ? near[0] : undefined;
  };
  const repaired: Record<string, string> = {};
  for (const [page, body] of Object.entries(pages)) {
    repaired[page] = body.replace(LINK, (whole, rawTarget: string, label?: string) => {
      const target = rawTarget.trim();
      const to = resolve(target);
      if (to === target) return whole;
      repairs.push({ page, from: target, ...(to ? { to } : {}) });
      if (!to) return label ?? target;
      return label ? `[[${to}|${label}]]` : `[[${to}]]`;
    });
  }
  return { pages: repaired, repairs };
}
