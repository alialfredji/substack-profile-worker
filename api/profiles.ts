import type { Pool } from 'pg';
import type { ProfileCard, ProfileQuery, ProfilesResponse } from './contracts.js';

interface ProfileRow {
  profile_id: string | null;
  username: string;
  full_name: string | null;
  description: string | null;
  subscriber_count: string | null;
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

export async function listProfiles(database: Pick<Pool, 'query'>, query: ProfileQuery): Promise<ProfilesResponse> {
  const pageSize = query.pageSize ?? 10;
  const values: number[] = [];
  const conditions: string[] = [];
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
  const { rows } = await database.query<ProfileRow>(`
    SELECT page.*, totals.total
    FROM (SELECT count(*)::text AS total FROM profiles ${where}) totals
    LEFT JOIN LATERAL (
      SELECT profile_id::text, username, full_name, description,
        subscriber_count::text, payload->>'photo_url' AS avatar_url, updated_at,
        CASE
          WHEN jsonb_typeof(payload->'subscriberCount') = 'number' THEN 'public'
          WHEN payload->'subscriberCount' = 'null'::jsonb
            AND payload->>'subscriberCountString' = 'See subscribers' THEN 'hidden'
          ELSE 'unknown'
        END AS subscriber_count_visibility
      FROM profiles ${where}
      ORDER BY profiles.subscriber_count ${order} NULLS LAST, profiles.profile_id ASC
      LIMIT $${values.length - 1} OFFSET $${values.length}
    ) page ON true
  `, values);

  const total = Number(rows[0]?.total ?? 0);
  const profiles: ProfileCard[] = rows.filter(row => row.profile_id !== null).map(row => ({
    id: row.profile_id!,
    username: row.username,
    name: row.full_name?.trim() || row.username,
    description: row.description?.trim() || null,
    subscriberCount: row.subscriber_count,
    subscriberCountVisibility: row.subscriber_count_visibility,
    avatarUrl: safeAvatar(row.avatar_url),
    profileUrl: `https://substack.com/@${encodeURIComponent(row.username)}`,
    updatedAt: row.updated_at.toISOString(),
  }));
  return { profiles, page: query.page, pageSize, total, totalPages: Math.ceil(total / pageSize) };
}
