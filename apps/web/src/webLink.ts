/** Only link to absolute web addresses without embedded credentials. */
export function webLink(value?: string | null, httpsOnly = false): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.username || url.password) return;
    if (url.protocol === 'https:' || (!httpsOnly && url.protocol === 'http:')) return url.href;
  } catch {
    return;
  }
}
