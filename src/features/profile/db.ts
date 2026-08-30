import type { Profile as SubstackProfile } from '@alialf/substack-api';

export interface Profile {
  profileId: number;
  username: string;
  fullName: string;
  subscriberCount: number | null;
  description: string | null;
  payload: SubstackProfile;
}

// CREATE IF NOT EXISTS will not alter an existing table; schema changes need migrations.
export const profileSchema = `
  CREATE TABLE IF NOT EXISTS profiles (
    profile_id BIGINT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    full_name TEXT,
    subscriber_count BIGINT,
    description TEXT,
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT profiles_subscriber_count_nonnegative
      CHECK (subscriber_count IS NULL OR subscriber_count >= 0)
  );
`;
