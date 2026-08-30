export const PAGE_SIZES = [10, 20, 30, 40, 50] as const;

export interface ProfilePublication {
  name: string;
  url: string;
  imageUrl: string | null;
  heroText: string | null;
}

export interface ProfileCard {
  id: string;
  username: string;
  name: string;
  description: string | null;
  subscriberCount: string | null;
  followerCount: string | null;
  publications: ProfilePublication[];
  subscriberCountVisibility: 'hidden' | 'public' | 'unknown';
  avatarUrl: string | null;
  profileUrl: string;
  updatedAt: string;
}

export interface ProfilesResponse {
  profiles: ProfileCard[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface ProfileQuery {
  page: number;
  pageSize?: number;
  order: 'asc' | 'desc' | 'relevance';
  q?: string;
  minSubscribers?: number;
  maxSubscribers?: number;
}

export type QueueName = 'profile' | 'discovery';
export type QueueStatus = 'unavailable' | 'stale' | 'paused' | 'idle' | 'scheduled' | 'processing' | 'progress-observed' | 'waiting' | 'possibly-stalled';

export interface QueueHealth {
  name: QueueName;
  capturedAt: string | null;
  counts: { ready: number; deferred: number; active: number; failed: number } | null;
  status: QueueStatus;
  rateLimited: number;
  nextRetryAt: string | null;
  oldestActiveAt: string | null;
  overdueActive: number;
  lastCompletedAt: string | null;
  history: { capturedAt: string; ready: number }[];
}

export interface QueueHealthResponse {
  observedAt: string;
  slowObservedAt: string;
  staleAfterSeconds: number;
  progress: { newProfiles: number; perMinute: number; lastSavedAt: string | null; totalProfiles: number };
  discoveryPaused: boolean;
  queues: QueueHealth[];
  failures: { jobId: string; queue: QueueName; code: string; stage: string; attempts: number; failedAt: string }[];
}
