/* Lana kiosk: lets the tablet install the kiosk as a full-screen app. Always goes to the network (prices and bookings must be live). */
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', function () {});
