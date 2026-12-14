// Push-only service worker for /desk: intentionally omits fetch handlers and caching.

function normalizePushUrl(value) {
  if (typeof value !== 'string') return '/desk/assistant';
  const trimmed = value.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//')) return '/desk/assistant';
  return trimmed;
}

function parsePushPayload(event) {
  const fallbackTitle = 'Hub';
  if (!event.data) return { title: fallbackTitle, url: '/desk/assistant' };
  try {
    const parsed = event.data.json();
    const title = typeof parsed?.title === 'string' && parsed.title.trim() ? parsed.title.trim() : fallbackTitle;
    return { title, url: normalizePushUrl(parsed?.url) };
  } catch {
    try {
      const text = event.data.text().trim();
      return { title: text || fallbackTitle, url: '/desk/assistant' };
    } catch {
      return { title: fallbackTitle, url: '/desk/assistant' };
    }
  }
}

self.addEventListener('push', (event) => {
  const { title, url } = parsePushPayload(event);
  event.waitUntil(self.registration.showNotification(title, { data: { url } }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetPath = normalizePushUrl(event.notification.data?.url);
  const targetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clients) => {
      const existing = clients.find((client) => client.url.startsWith(self.location.origin));
      if (existing) {
        if ('navigate' in existing && existing.url !== targetUrl) {
          await existing.navigate(targetUrl).catch(() => {});
        }
        return existing.focus();
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});
