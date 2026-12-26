/* Lana Inbox service worker: lets phones install the page as an app, and shows the alerts.
   A push carries no text: on a push this asks the Inbox what is new (with the staff key the page saved here) and shows it. */
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', function () {});

var CH = { line: 'LINE', fb: 'Facebook', ig: 'Instagram', wa: 'WhatsApp' };
function cred() {
  return caches.open('lana-cred').then(function (c) { return c.match('./cred'); }).then(function (r) { return r ? r.json() : null; }).catch(function () { return null; });
}
self.addEventListener('push', function (e) {
  e.waitUntil(cred().then(function (k) {
    if (!k) return null;
    return fetch(k.url.replace(/\/+$/, '') + '/api/alert', { headers: { Authorization: 'Bearer ' + encodeURIComponent(k.key) } }).then(function (r) { return r.json(); }).catch(function () { return null; });
  }).then(function (a) {
    var title = '💬 มีข้อความใหม่', body = 'เปิด Lana Inbox เพื่อตอบลูกค้า', tag = 'lana-new', c = '';
    if (a && a.ok) {
      if (a.kind === 'remind') { title = '⏰ ยังมี ' + a.threads + ' แชทที่ยังไม่ได้อ่าน'; body = a.top ? (a.top.name || 'ลูกค้า') + ': ' + (a.top.last_text || '') : 'ลูกค้ารอคำตอบอยู่'; tag = 'lana-remind'; }
      else if (a.kind === 'test') { title = '✅ แจ้งเตือนใช้ได้แล้ว'; body = 'มีลูกค้าทักเข้ามา เครื่องนี้จะเด้งแบบนี้'; tag = 'lana-test'; }
      else if (a.top) { title = '💬 ' + (CH[a.top.channel] || 'แชท') + ' · ' + (a.top.name || 'ลูกค้า'); body = a.top.last_text || ''; c = a.top.id; if (a.threads > 1) body += '  (ยังไม่อ่าน ' + a.threads + ' แชท)'; }
      if (a.top && !c) c = a.top.id;
    }
    return self.registration.showNotification(title, { body: body, tag: tag, renotify: true, icon: 'icon-192.png', badge: 'icon-192.png', data: { c: c } });
  }));
});
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var c = (e.notification.data || {}).c || '', url = './' + (c ? '?c=' + encodeURIComponent(c) : '');
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (cs) {
    if (cs.length) { var w = cs[0]; return (w.navigate ? w.navigate(url).catch(function () { return w; }) : Promise.resolve(w)).then(function (x) { return (x || w).focus(); }); }
    return self.clients.openWindow(url);
  }));
});
