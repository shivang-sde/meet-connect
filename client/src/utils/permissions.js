// ─────────────────────────────────────────────────────────────
// src/utils/permissions.js  —  Does the signed-in user have a permission?
// ─────────────────────────────────────────────────────────────
// Keys come from the server's permission catalog ('tickets.edit' …) and
// arrive with the user (login / /auth/me). The server always checks too;
// this only decides what the screens show.
// ─────────────────────────────────────────────────────────────

export const can = (user, key) => !!user?.permissions?.includes(key);
export const canAny = (user, keys) => keys.some((k) => can(user, k));
