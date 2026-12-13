import { getDatabase, runInTransaction } from "../database";
import type { CachedProfileRow, UpsertProfileInput } from "../types";
import { assertAccountId, buildPlaceholders, nowIso } from "../utils";

export async function upsertProfile(
  accountId: string,
  profile: UpsertProfileInput
): Promise<void> {
  await upsertProfiles(accountId, [profile]);
}

export async function upsertProfiles(
  accountId: string,
  profiles: UpsertProfileInput[]
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  if (profiles.length === 0) return;

  const defaultSyncedAt = nowIso();

  await runInTransaction(async (db) => {
    for (const p of profiles) {
      await db.runAsync(
        `INSERT INTO cached_profiles (
          account_id, id, full_name, email, avatar_url, created_at, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (account_id, id) DO UPDATE SET
          full_name = excluded.full_name,
          email = excluded.email,
          avatar_url = excluded.avatar_url,
          created_at = COALESCE(excluded.created_at, cached_profiles.created_at),
          synced_at = excluded.synced_at;`,
        [
          scopedId,
          p.id,
          p.full_name,
          p.email,
          p.avatar_url ?? null,
          p.created_at ?? null,
          p.synced_at ?? defaultSyncedAt
        ]
      );
    }
  });
}

export async function getProfileById(
  accountId: string,
  profileId: string
): Promise<CachedProfileRow | null> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getFirstAsync<CachedProfileRow>(
    `SELECT account_id, id, full_name, email, avatar_url, created_at, synced_at
     FROM cached_profiles
     WHERE account_id = ? AND id = ?;`,
    [scopedId, profileId]
  );
}

export async function getProfilesByIds(
  accountId: string,
  profileIds: string[]
): Promise<CachedProfileRow[]> {
  const scopedId = assertAccountId(accountId);
  if (profileIds.length === 0) return [];

  const db = await getDatabase();
  const placeholders = buildPlaceholders(profileIds.length);

  return db.getAllAsync<CachedProfileRow>(
    `SELECT account_id, id, full_name, email, avatar_url, created_at, synced_at
     FROM cached_profiles
     WHERE account_id = ? AND id IN (${placeholders});`,
    [scopedId, ...profileIds]
  );
}

export async function getAllProfilesForAccount(
  accountId: string
): Promise<CachedProfileRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedProfileRow>(
    `SELECT account_id, id, full_name, email, avatar_url, created_at, synced_at
     FROM cached_profiles
     WHERE account_id = ?;`,
    [scopedId]
  );
}
