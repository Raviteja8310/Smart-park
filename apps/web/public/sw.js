// Makes SmartPark installable and shows push notifications. Nothing is cached, so pages are never stale.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('push', (event) => {
  event.waitUntil(self.registration.showNotification('SmartPark', {
    body: 'You have a new notification.', icon: '/assets/branding/app-icon.png', tag: 'smartpark'
  }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window' }).then((clients) => (clients[0] ? clients[0].focus() : self.clients.openWindow('/'))));
});
