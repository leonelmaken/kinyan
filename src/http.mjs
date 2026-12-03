// Un seul client HTTP pour tous les traducteurs : délai, JSON, en-têtes. Aucune règle « métier » ici.
// Règle : une coupure réseau ou un délai dépassé LÈVE une erreur. C'est au traducteur de dire « inconnu »
// (markUnknown) pour un envoi d'argent, ou « on ne sait pas lire » pour une simple lecture. Jamais « échec ».
export function httpClient({ baseUrl = '', headers = {}, fetchImpl = fetch, timeoutMs = 20000 } = {}) {
  const root = baseUrl.replace(/\/$/, '');
  return async function call(method, path, { body, headers: extra = {} } = {}) {
    const url = /^https?:\/\//.test(path) ? path : root + path;
    const h = { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(typeof headers === 'function' ? await headers() : headers), ...extra };
    const r = await fetchImpl(url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs) });
    let json = null; try { json = await r.json(); } catch { }
    return { status: r.status, json, ok: r.status >= 200 && r.status < 300 };
  };
}
