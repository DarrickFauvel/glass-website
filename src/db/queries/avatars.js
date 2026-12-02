import { getDb } from '../client.js';

/** The square avatar everyone sees. */
export async function getAvatar(userId) {
  const result = await getDb().execute({
    sql: 'SELECT mime, image, updated_at FROM user_avatars WHERE user_id = ?',
    args: [userId],
  });
  return result.rows[0] ?? null;
}

/** The member's own uncropped picture and current crop, for re-cropping. */
export async function getAvatarOriginal(userId) {
  const result = await getDb().execute({
    sql: 'SELECT original_mime, original, crop FROM user_avatars WHERE user_id = ? AND original IS NOT NULL',
    args: [userId],
  });
  return result.rows[0] ?? null;
}

/** Whether the member can re-crop, and where the crop sits now. No image bytes. */
export async function getAvatarCropInfo(userId) {
  const result = await getDb().execute({
    sql: 'SELECT crop, original IS NOT NULL AS has_original FROM user_avatars WHERE user_id = ?',
    args: [userId],
  });
  const row = result.rows[0];
  return { hasOriginal: Boolean(row?.has_original), crop: row?.crop ? JSON.parse(row.crop) : null };
}

/** A new picture: stores the square avatar, the original and the crop together. Returns the new version. */
export async function saveAvatar(userId, { mime, image, originalMime, original, crop }) {
  const result = await getDb().execute({
    sql: `INSERT INTO user_avatars (user_id, mime, image, original_mime, original, crop, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
          ON CONFLICT(user_id) DO UPDATE SET mime = excluded.mime, image = excluded.image,
            original_mime = excluded.original_mime, original = excluded.original,
            crop = excluded.crop, updated_at = excluded.updated_at
          RETURNING updated_at`,
    args: [userId, mime, image, originalMime, original, JSON.stringify(crop)],
  });
  return result.rows[0].updated_at;
}

/**
 * A new crop of the picture already on file: replaces only the square avatar
 * and the crop, leaving the original untouched. Returns the new version, or
 * null when there is no original to re-crop.
 */
export async function recropAvatar(userId, { mime, image, crop }) {
  const result = await getDb().execute({
    sql: `UPDATE user_avatars SET mime = ?, image = ?, crop = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE user_id = ? AND original IS NOT NULL
          RETURNING updated_at`,
    args: [mime, image, JSON.stringify(crop), userId],
  });
  return result.rows[0]?.updated_at ?? null;
}

export async function deleteAvatar(userId) {
  await getDb().execute({ sql: 'DELETE FROM user_avatars WHERE user_id = ?', args: [userId] });
}
