self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('push', (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch (e) {
    message = {};
  }
  event.waitUntil(self.registration.showNotification(message.title || 'AI factory', {
    body: message.body || '할 일을 확인해주세요.',
    tag: message.tag || 'todo',
    icon: '/icon-512.png',
    data: { url: message.url || '/#/inbox' },
  }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data.url, self.location.origin);
  if (target.origin !== self.location.origin) return;
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const page = pages[0];
    if (!page) return self.clients.openWindow(target.href);
    page.postMessage({ open: target.hash });
    return page.focus();
  })());
});
async function keepShared(request) {
  try {
    const form = await request.formData();
    const files = form.getAll('files').filter((file) => typeof file !== 'string' && file.size > 0).slice(0, 5);
    await caches.delete('factory-share');
    const cache = await caches.open('factory-share');
    await Promise.all(files.map((file, index) => cache.put('/share-data/' + index, new Response(file))));
    await cache.put('/share-data/meta', new Response(JSON.stringify({
      title: form.get('title'),
      text: form.get('text'),
      url: form.get('url'),
      files: files.map((file) => ({ name: file.name, type: file.type })),
    })));
    return Response.redirect('/#/new?shared=1', 303);
  } catch (e) {
    return Response.redirect('/#/new?shared=missed', 303);
  }
}
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method === 'POST' && url.origin === self.location.origin && url.pathname === '/share') event.respondWith(keepShared(event.request));
});
