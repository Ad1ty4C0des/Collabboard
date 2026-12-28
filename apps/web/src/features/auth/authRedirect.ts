export function safeNextPath(raw: string | null): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) {
    return '/';
  }
  return raw;
}

export function withNextParam(path: string, rawNext: string | null): string {
  const safe = safeNextPath(rawNext);
  return safe === '/' ? path : `${path}?next=${encodeURIComponent(safe)}`;
}
