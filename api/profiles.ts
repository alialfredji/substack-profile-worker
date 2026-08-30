import type { Pool } from 'pg';
import type { ProfileCard, ProfilePublication, ProfileQuery, ProfilesResponse } from './contracts.js';

interface ProfileRow {
  profile_id: string | null;
  username: string;
  full_name: string | null;
  description: string | null;
  subscriber_count: string | null;
  follower_count: string | null;
  publications: unknown;
  subscriber_count_visibility: ProfileCard['subscriberCountVisibility'];
  avatar_url: string | null;
  updated_at: Date;
  total: string;
}

function safeAvatar(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function publicationCards(value: unknown): ProfilePublication[] {
  if (!Array.isArray(value)) return [];
  const publications = new Map<string, ProfilePublication>();
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const subdomain = text(item.subdomain);
    const customDomain = text(item.custom_domain);
    const customUrl = customDomain && /^[\p{L}\p{N}.-]+$/u.test(customDomain) && customDomain.includes('.')
      ? safeAvatar(`https://${customDomain}`) : null;
    const url = customUrl ?? (subdomain && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(subdomain)
      ? `https://${subdomain.toLowerCase()}.substack.com/` : null);
    if (!url || publications.has(url)) continue;
    publications.set(url, {
      name: text(item.name) ?? subdomain ?? customDomain!, url,
      imageUrl: safeAvatar(text(item.logo_url)), heroText: text(item.hero_text),
    });
  }
  return [...publications.values()];
}

export async function listProfiles(database: Pick<Pool, 'query'>, query: ProfileQuery): Promise<ProfilesResponse> {
  const pageSize = query.pageSize ?? 10;
  const values: (number | string)[] = [];
  const conditions: string[] = [];
  const search = query.q?.trim().replace(/^@/, '').toLowerCase() ?? '';
  const terms = search.match(/[\p{L}\p{N}]+/gu) ?? [];
  let relevance = '';
  if (query.q?.trim()) {
    if (!terms.length) {
      conditions.push('false');
    } else {
      // Alphanumeric tokens only: punctuation never becomes tsquery syntax.
      // Prefix each word so incomplete typing still finds a match, including "AI".
      values.push(terms.map(term => `${term}:*`).join(' & '));
      const tsquery = `to_tsquery('simple', $${values.length})`;
      const keywordMatch = `search_document @@ ${tsquery}`;
      values.push(search);
      const nameQuery = `$${values.length}`;
      let nameMatch = 'false';
      let similarity = '0::real';
      if (terms.length === 1 && terms[0]!.length >= 3) {
        values.push(`%${search.replace(/[\\%_]/g, '\\$&')}%`);
        const pattern = `$${values.length}`;
        nameMatch = `(lower(username) LIKE ${pattern} OR lower(full_name) LIKE ${pattern}
          OR lower(username) OPERATOR(public.%) ${nameQuery} OR lower(full_name) OPERATOR(public.%) ${nameQuery})`;
        similarity = `greatest(public.similarity(lower(username), ${nameQuery}), public.similarity(lower(full_name), ${nameQuery}))`;
      }
      conditions.push(`(${keywordMatch} OR ${nameMatch})`);
      if (query.order === 'relevance') {
        relevance = `CASE WHEN lower(username) = ${nameQuery} OR lower(full_name) = ${nameQuery} THEN 3
          WHEN ${keywordMatch} THEN 2 ELSE 1 END DESC,
          ts_rank(search_document, ${tsquery}) DESC, ${similarity} DESC,`;
      }
    }
  }
  if (query.minSubscribers !== undefined) {
    values.push(query.minSubscribers);
    conditions.push(`subscriber_count >= $${values.length}`);
  }
  if (query.maxSubscribers !== undefined) {
    values.push(query.maxSubscribers);
    conditions.push(`subscriber_count <= $${values.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const order = query.order === 'asc' ? 'ASC' : 'DESC';
  values.push(pageSize, (query.page - 1) * pageSize);

  // One statement keeps the count and page on the same database snapshot.
  // Select only card fields, never transfer the large raw payload to the browser.
  // Materialize the limited page before JSON projection: otherwise PostgreSQL
  // can decompress every matching payload while sorting broad searches.
  const { rows } = await database.query<ProfileRow>(`
    WITH selected AS MATERIALIZED (
      SELECT profiles.* FROM profiles ${where}
      ORDER BY ${relevance} profiles.subscriber_count ${order} NULLS LAST, profiles.profile_id ASC
      LIMIT $${values.length - 1} OFFSET $${values.length}
    )
    SELECT page.*, totals.total
    FROM (SELECT count(*)::text AS total FROM profiles ${where}) totals
    LEFT JOIN LATERAL (
      SELECT profile_id::text, username, full_name, description,
        subscriber_count::text, payload->>'photo_url' AS avatar_url, updated_at,
        CASE WHEN jsonb_typeof(payload->'followerCount') = 'number'
          AND payload->>'followerCount' ~ '^[0-9]+$' THEN payload->>'followerCount' ELSE NULL END AS follower_count,
        (SELECT jsonb_agg(jsonb_build_object(
          'name', entry->'publication'->'name', 'subdomain', entry->'publication'->'subdomain',
          'custom_domain', entry->'publication'->'custom_domain', 'logo_url', entry->'publication'->'logo_url',
          'hero_text', entry->'publication'->'hero_text'))
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(payload->'publicationUsers') = 'array'
            THEN payload->'publicationUsers' ELSE '[]'::jsonb END) AS entry) AS publications,
        CASE
          WHEN jsonb_typeof(payload->'subscriberCount') = 'number' THEN 'public'
          WHEN payload->'subscriberCount' = 'null'::jsonb
            AND payload->>'subscriberCountString' = 'See subscribers' THEN 'hidden'
          ELSE 'unknown'
        END AS subscriber_count_visibility
      FROM selected AS profiles
      ORDER BY ${relevance} profiles.subscriber_count ${order} NULLS LAST, profiles.profile_id ASC
    ) page ON true
  `, values);

  const total = Number(rows[0]?.total ?? 0);
  const profiles: ProfileCard[] = rows.filter(row => row.profile_id !== null).map(row => ({
    id: row.profile_id!,
    username: row.username,
    name: row.full_name?.trim() || row.username,
    description: row.description?.trim() || null,
    subscriberCount: row.subscriber_count,
    followerCount: row.follower_count,
    publications: publicationCards(row.publications),
    subscriberCountVisibility: row.subscriber_count_visibility,
    avatarUrl: safeAvatar(row.avatar_url),
    profileUrl: `https://substack.com/@${encodeURIComponent(row.username)}`,
    updatedAt: row.updated_at.toISOString(),
  }));
  return { profiles, page: query.page, pageSize, total, totalPages: Math.ceil(total / pageSize) };
}
