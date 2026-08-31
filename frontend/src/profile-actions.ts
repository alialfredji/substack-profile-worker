export function messageUrl(id: string, name: string): string | null {
  if (!/^[1-9]\d*$/.test(id)) return null;
  let slug = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
    .replace(/\s+/g, '-').replace(/&/g, '-and-').replace(/[^\w-]+/g, '')
    .replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (!slug) return null;
  if (slug.length > 32) {
    const boundary = slug.indexOf('-', 32);
    if (boundary !== -1) slug = slug.slice(0, boundary);
  }
  slug = slug.slice(0, 48);
  return `https://open.substack.com/chat/dm/user/${id}-${slug}`;
}
