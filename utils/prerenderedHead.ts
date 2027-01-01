/**
 * The build puts each page's title, description, canonical and social tags into
 * the document head, marked `data-prerendered` (scripts/prerender.mjs), so they
 * are there without JavaScript. Once <SEO> mounts, React adds its own set. Drop
 * every marked tag that now has a twin, so the page names each of them once.
 * A marked tag React reused instead has no twin and stays.
 */
export function dropPrerenderedHead(doc: Document): void {
  for (const tag of doc.head.querySelectorAll('[data-prerendered]')) {
    const attribute = ['name', 'property', 'rel'].find(name => tag.hasAttribute(name));
    const selector = tag.tagName.toLowerCase()
      + (attribute ? `[${attribute}="${tag.getAttribute(attribute)}"]` : '');
    if (doc.head.querySelectorAll(selector).length > 1) tag.remove();
  }
}
