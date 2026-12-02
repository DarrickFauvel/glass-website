import { Router } from 'express';
import { Readable } from 'node:stream';
import { startSSE, patchSignals, patchElements, redirectClient } from '../middleware/datastar.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { hashPassword, verifyPassword } from '../services/auth.js';
import { eta } from '../eta.js';
import {
  findUserById,
  findUserByEmail,
  deleteUser,
  updateName,
  updateDisplayName,
  updateEmail,
  updatePassword,
  updateAvatarColor,
} from '../db/queries/users.js';
import { getUserReminderOffsets, setUserReminderOffsets } from '../db/queries/reminderOffsets.js';
import {
  getAvatar,
  getAvatarOriginal,
  getAvatarCropInfo,
  saveAvatar,
  recropAvatar,
  deleteAvatar,
} from '../db/queries/avatars.js';
import { createReminderConfirmationToken, createVerificationToken } from '../db/queries/tokens.js';
import { sendReminderConfirmationEmail, sendVerificationEmail } from '../services/email.js';
import { REMINDER_OFFSET_OPTIONS } from '../lib/reminderOffsets.js';

const SESSION_COOKIE = 'sid';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(email) {
  return String(email ?? '').trim().toLowerCase();
}

export const accountRouter = Router();

accountRouter.get('/account', requireAuth, async (req, res) => {
  const selectedOffsets = await getUserReminderOffsets(req.user.id);
  const reminderPrefsSignal = {
    saved: false,
    resent: false,
    pendingConfirmation: selectedOffsets.length > 0 && !req.user.reminder_confirmed_at,
    confirmed: selectedOffsets.length > 0 && Boolean(req.user.reminder_confirmed_at),
  };
  for (const option of REMINDER_OFFSET_OPTIONS) {
    reminderPrefsSignal[`d${option.days}`] = selectedOffsets.includes(option.days);
  }

  const avatarCrop = req.user.avatar_updated_at ? await getAvatarCropInfo(req.user.id) : { hasOriginal: false, crop: null };

  res.render('account/index', {
    user: req.user,
    avatarCrop,
    offsetOptions: REMINDER_OFFSET_OPTIONS,
    reminderPrefsSignalsJson: JSON.stringify({ reminderPrefs: reminderPrefsSignal }),
  });
});

// GDPR Art. 20 data portability — everything we hold on the account, as JSON.
accountRouter.get('/account/export', requireAuth, async (req, res) => {
  const { id, email, name, display_name, email_verified, reminder_confirmed_at, privacy_consent_at, created_at } =
    req.user;
  const reminderOffsetDays = await getUserReminderOffsets(req.user.id);
  const avatar = await getAvatar(req.user.id);
  const avatarOriginal = await getAvatarOriginal(req.user.id);
  const dataUrl = (mime, bytes) => `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
  res.setHeader('Content-Disposition', 'attachment; filename="glass-account-data.json"');
  res.json({
    id,
    email,
    name,
    displayName: display_name,
    avatarColor: req.user.avatar_color,
    avatarPhoto: avatar ? dataUrl(avatar.mime, avatar.image) : null,
    avatarPhotoOriginal: avatarOriginal ? dataUrl(avatarOriginal.original_mime, avatarOriginal.original) : null,
    avatarPhotoCrop: avatarOriginal?.crop ? JSON.parse(avatarOriginal.crop) : null,
    emailVerified: Boolean(email_verified),
    reminderOffsetDays,
    reminderConfirmedAt: reminder_confirmed_at,
    privacyConsentAt: privacy_consent_at,
    accountCreatedAt: created_at,
  });
});

accountRouter.post('/account/name', requireAuth, async (req, res) => {
  const name = String(req.body.accountName?.value ?? '').trim();

  if (!name) {
    startSSE(res);
    patchSignals(res, { accountName: { submitting: false, error: 'Please enter a name.' } });
    return res.end();
  }

  await updateName(req.user.id, name);

  startSSE(res);
  patchSignals(res, { accountName: { value: name, editing: false, submitting: false, error: '' } });
  res.end();
});

accountRouter.post('/account/display-name', requireAuth, async (req, res) => {
  const displayName = String(req.body.profileName?.value ?? '').trim();

  if (!displayName || displayName.length > 100) {
    startSSE(res);
    patchSignals(res, {
      profileName: { submitting: false, error: displayName ? 'Display name must be 100 characters or fewer.' : 'Please enter a name.' },
    });
    return res.end();
  }

  await updateDisplayName(req.user.id, displayName);

  startSSE(res);
  patchSignals(res, { profileName: { value: displayName, editing: false, submitting: false, error: '' } });
  res.end();
});

const AVATAR_TINT_COUNT = 6;

// The nav and the account header both show the member's avatar; every avatar
// change re-renders the two so the page never needs a reload.
function renderOwnAvatars(user, { avatarColor = user.avatar_color, avatarVersion = user.avatar_updated_at } = {}) {
  const common = { displayName: user.display_name, userId: user.id, avatarColor, avatarVersion };
  return {
    navHtml: eta.render('partials/avatar', { ...common, size: 'sm', id: 'avatar-nav' }),
    accountHtml: eta.render('partials/avatar', { ...common, size: 'lg', id: 'avatar-account-header' }),
  };
}

accountRouter.post('/account/avatar-color/:index', requireAuth, async (req, res) => {
  const index = Number(req.params.index);
  if (!Number.isInteger(index) || index < 0 || index >= AVATAR_TINT_COUNT) {
    return res.status(400).send('Invalid avatar color.');
  }

  await updateAvatarColor(req.user.id, index);

  const { navHtml, accountHtml } = renderOwnAvatars(req.user, { avatarColor: index });
  startSSE(res);
  patchElements(res, navHtml, { selector: '#avatar-nav', mode: 'outer' });
  patchElements(res, accountHtml, { selector: '#avatar-account-header', mode: 'outer' });
  res.end();
});

// ----- Profile photos -----
// The browser does all image work (public/js/main.js, "Avatar photo upload"):
// it scales the member's picture to at most 1600px, lets them pick a square
// crop, and draws that crop at 256px. Both are re-encoded, which drops EXIF
// data such as GPS. The server only accepts the two formats that encoder
// produces, checked by their magic bytes rather than the declared type.
const AVATAR_MAX_BYTES = 200 * 1024;
const ORIGINAL_MAX_BYTES = 1024 * 1024;
const ORIGINAL_MAX_SIDE = 1600;
// The whole multipart request: both images plus field overhead.
const UPLOAD_MAX_BYTES = AVATAR_MAX_BYTES + ORIGINAL_MAX_BYTES + 16 * 1024;
const NOT_AN_IMAGE = "That file isn't a supported image. Try a JPEG or PNG photo.";

function sniffImageType(buf) {
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return null;
}

/** A crop box {x, y, size} in the original's pixels, or null if malformed. */
function parseCrop(raw) {
  let crop;
  try {
    crop = JSON.parse(String(raw ?? ''));
  } catch {
    return null;
  }
  const { x, y, size } = crop ?? {};
  const ok = [x, y, size].every(Number.isFinite) && x >= 0 && y >= 0 && size >= 1 &&
    x + size <= ORIGINAL_MAX_SIDE + 1 && y + size <= ORIGINAL_MAX_SIDE + 1;
  return ok ? { x, y, size } : null;
}

/**
 * Reads a multipart/form-data body with the platform's own parser. Express
 * has none built in, and this avoids a dependency. Bodies without a declared
 * length or over the cap are refused before any of it is read; Node's HTTP
 * parser stops the body at the declared length.
 */
async function readFormData(req) {
  const length = Number(req.headers['content-length']);
  if (!Number.isFinite(length) || length > UPLOAD_MAX_BYTES) return { tooLarge: true };
  const request = new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': req.headers['content-type'] ?? '' },
    body: Readable.toWeb(req),
    duplex: 'half',
  });
  try {
    return { form: await request.formData() };
  } catch {
    return { form: null };
  }
}

async function fileBytes(form, name) {
  const file = form.get(name);
  if (!file || typeof file === 'string') return null;
  return Buffer.from(await file.arrayBuffer());
}

// Members only, matching the privacy page: avatars are visible to logged-in
// members and not to signed-out visitors. The ?v= version in every photo URL
// changes on upload, so the response can be cached for good.
accountRouter.get('/avatars/:userId', requireAuth, async (req, res) => {
  const avatar = await getAvatar(req.params.userId);
  if (!avatar) return res.status(404).end();
  res.set({
    'Content-Type': avatar.mime,
    'Cache-Control': 'private, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
  });
  res.send(Buffer.from(avatar.image));
});

// The member's own uncropped picture, for the re-crop dialog. Nobody else's.
accountRouter.get('/account/avatar/original', requireAuth, async (req, res) => {
  const avatar = await getAvatarOriginal(req.user.id);
  if (!avatar) return res.status(404).end();
  res.set({
    'Content-Type': avatar.original_mime,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
  });
  res.send(Buffer.from(avatar.original));
});

// Fields: `avatar` (the 256px square), `crop` (JSON), and `original` (the
// whole picture) when it's a new picture. Without `original` it's a re-crop
// of the picture already on file, which stays unchanged.
accountRouter.post('/account/avatar', requireAuth, async (req, res) => {
  const { form, tooLarge } = await readFormData(req);
  if (tooLarge) return res.status(413).json({ error: 'That photo is too large.' });
  if (!form) return res.status(400).json({ error: NOT_AN_IMAGE });

  const image = await fileBytes(form, 'avatar');
  const original = await fileBytes(form, 'original');
  if ((image && image.length > AVATAR_MAX_BYTES) || (original && original.length > ORIGINAL_MAX_BYTES)) {
    return res.status(413).json({ error: 'That photo is too large.' });
  }
  const mime = image && sniffImageType(image);
  if (!mime) return res.status(400).json({ error: NOT_AN_IMAGE });
  const crop = parseCrop(form.get('crop'));
  if (!crop) return res.status(400).json({ error: "Couldn't save that crop. Please try again." });

  let avatarVersion;
  if (original) {
    const originalMime = sniffImageType(original);
    if (!originalMime) return res.status(400).json({ error: NOT_AN_IMAGE });
    avatarVersion = await saveAvatar(req.user.id, { mime, image, originalMime, original, crop });
  } else {
    avatarVersion = await recropAvatar(req.user.id, { mime, image, crop });
    if (!avatarVersion) {
      return res.status(409).json({ error: 'Your photo has changed since this page loaded. Please reload and try again.' });
    }
  }

  res.json({ hasPhoto: true, hasOriginal: true, crop, ...renderOwnAvatars(req.user, { avatarVersion }) });
});

accountRouter.post('/account/avatar/delete', requireAuth, async (req, res) => {
  await deleteAvatar(req.user.id);
  res.json({ hasPhoto: false, hasOriginal: false, crop: null, ...renderOwnAvatars(req.user, { avatarVersion: null }) });
});

accountRouter.post('/account/email', requireAuth, async (req, res) => {
  const { newEmail, password } = req.body.changeEmail ?? {};
  const cleanEmail = normalizeEmail(newEmail);
  const fullUser = await findUserById(req.user.id);
  const valid = fullUser && (await verifyPassword(fullUser.password_hash, password ?? ''));

  let error;
  if (!valid) error = 'Current password is incorrect.';
  else if (!EMAIL_RE.test(cleanEmail)) error = 'Please enter a valid email address.';
  else if (cleanEmail === req.user.email) error = 'That is already your email address.';
  else if (await findUserByEmail(cleanEmail)) error = 'An account with that email already exists.';

  if (error) {
    startSSE(res);
    patchSignals(res, { changeEmail: { submitting: false, error } });
    return res.end();
  }

  await updateEmail(req.user.id, cleanEmail);
  const token = await createVerificationToken(req.user.id);
  await sendVerificationEmail(cleanEmail, token).catch((err) => {
    console.error('Failed to send verification email:', err);
  });

  // Several server-rendered elements (verified badge, unverified notice, the
  // reminder-confirmation copy that quotes the email) depend on the email —
  // reload rather than trying to patch them all individually client-side.
  startSSE(res);
  redirectClient(res, '/account');
  res.end();
});

accountRouter.post('/account/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword, confirmPassword } = req.body.changePassword ?? {};
  const fullUser = await findUserById(req.user.id);
  const valid = fullUser && (await verifyPassword(fullUser.password_hash, currentPassword ?? ''));

  let error;
  if (!valid) error = 'Current password is incorrect.';
  else if (!newPassword || newPassword.length < 8) error = 'New password must be at least 8 characters.';
  else if (newPassword !== confirmPassword) error = 'Passwords do not match.';

  if (error) {
    startSSE(res);
    patchSignals(res, { changePassword: { submitting: false, error, success: false } });
    return res.end();
  }

  const passwordHash = await hashPassword(newPassword);
  await updatePassword(fullUser.id, passwordHash);

  startSSE(res);
  patchSignals(res, {
    changePassword: {
      currentPassword: '',
      newPassword: '',
      confirmPassword: '',
      submitting: false,
      error: '',
      success: true,
    },
  });
  res.end();
});

accountRouter.post('/account/reminder-preferences', requireAuth, async (req, res) => {
  const prefs = req.body.reminderPrefs ?? {};
  const offsetDays = REMINDER_OFFSET_OPTIONS.filter((option) => Boolean(prefs[`d${option.days}`])).map(
    (option) => option.days,
  );

  const previousOffsets = await getUserReminderOffsets(req.user.id);
  await setUserReminderOffsets(req.user.id, offsetDays);

  // Double opt-in: going from no reminders to at least one only counts as a fresh
  // subscription (worth a confirmation email) the first time — a member who's
  // already confirmed can freely add/remove timings without re-confirming.
  const isFreshOptIn = offsetDays.length > 0 && previousOffsets.length === 0 && !req.user.reminder_confirmed_at;
  if (isFreshOptIn) {
    const token = await createReminderConfirmationToken(req.user.id);
    await sendReminderConfirmationEmail(req.user.email, token).catch((err) => {
      console.error('Failed to send reminder confirmation email:', err);
    });
  }

  startSSE(res);
  patchSignals(res, {
    reminderPrefs: {
      saved: true,
      pendingConfirmation: offsetDays.length > 0 && !req.user.reminder_confirmed_at,
      confirmed: offsetDays.length > 0 && Boolean(req.user.reminder_confirmed_at),
    },
  });
  res.end();
});

accountRouter.post('/account/resend-reminder-confirmation', requireAuth, async (req, res) => {
  const token = await createReminderConfirmationToken(req.user.id);
  await sendReminderConfirmationEmail(req.user.email, token).catch((err) => {
    console.error('Failed to send reminder confirmation email:', err);
  });

  startSSE(res);
  patchSignals(res, { reminderPrefs: { resent: true } });
  res.end();
});

accountRouter.post('/account/resend-verification', requireAuth, async (req, res) => {
  const token = await createVerificationToken(req.user.id);
  await sendVerificationEmail(req.user.email, token).catch((err) => {
    console.error('Failed to send verification email:', err);
  });

  startSSE(res);
  patchSignals(res, { emailVerify: { resent: true } });
  res.end();
});

// GDPR Art. 17 right to erasure — password-gated since this is irreversible.
accountRouter.post('/account/delete', requireAuth, async (req, res) => {
  const { password } = req.body.deleteAccount ?? {};
  const fullUser = await findUserById(req.user.id);
  const valid = fullUser && (await verifyPassword(fullUser.password_hash, password ?? ''));

  if (!valid) {
    startSSE(res);
    patchSignals(res, { deleteAccount: { submitting: false, error: 'Incorrect password.' } });
    return res.end();
  }

  await deleteUser(req.user.id);
  res.clearCookie(SESSION_COOKIE);

  startSSE(res);
  redirectClient(res, '/');
  res.end();
});
