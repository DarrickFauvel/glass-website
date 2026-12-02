import { getDb } from '../client.js';

/** @returns {Promise<{ mime: string, image: ArrayBuffer, updated_at: string } | null>} */
export async function getAvatar(userId) {
  const result = await getDb().execute({
    sql: 'SELECT mime, image, updated_at FROM user_avatars WHERE user_id = ?',
    args: [userId],
  });
  return result.rows[0] ?? null;
}

/** Inserts or replaces the member's photo and returns its new version stamp. */
export async function setAvatar(userId, mime, image) {
  const result = await getDb().execute({
    sql: `INSERT INTO user_avatars (user_id, mime, image, updated_at)
          VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
          ON CONFLICT(user_id) DO UPDATE SET mime = excluded.mime, image = excluded.image, updated_at = excluded.updated_at
          RETURNING updated_at`,
    args: [userId, mime, image],
  });
  return result.rows[0].updated_at;
}

export async function deleteAvatar(userId) {
  await getDb().execute({ sql: 'DELETE FROM user_avatars WHERE user_id = ?', args: [userId] });
}
