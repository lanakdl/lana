package th.lana.chat;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.media.RingtoneManager;
import android.os.Build;
import android.os.IBinder;
import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.Calendar;
import java.util.TimeZone;

/* runs in the background: every 20 s asks the Inbox if a customer wrote, rings for new chats,
   and once an hour (09:00–21:59) reminds staff of chats nobody has opened yet */
public class AlertService extends Service {
    static volatile boolean running = false;
    Thread worker;

    public static void start(Context c) {
        Intent i = new Intent(c, AlertService.class);
        try { if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i); } catch (Exception e) {}
    }
    public static void clear(Context c) {
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        nm.cancel(2);
    }

    @Override public IBinder onBind(Intent i) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int id) {
        channels();
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, "run") : new Notification.Builder(this);
        startForeground(1, b.setContentTitle("Lana Inbox").setContentText("แจ้งเตือนแชทลูกค้า: เปิดอยู่").setSmallIcon(R.drawable.icon)
            .setContentIntent(open(null, 0)).setOngoing(true).build());
        if (worker == null) {
            running = true;
            worker = new Thread(new Runnable() { public void run() { loop(); } });
            worker.start();
        }
        return START_STICKY;
    }

    @Override public void onDestroy() { running = false; if (worker != null) worker.interrupt(); worker = null; super.onDestroy(); }

    void channels() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        nm.createNotificationChannel(new NotificationChannel("run", "ทำงานเบื้องหลัง", NotificationManager.IMPORTANCE_MIN));
        NotificationChannel ch = new NotificationChannel("chat", "ข้อความลูกค้า", NotificationManager.IMPORTANCE_HIGH);
        ch.enableVibration(true);
        nm.createNotificationChannel(ch);
    }

    PendingIntent open(String c, int req) {
        Intent i = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (c != null) i.putExtra("c", c);
        int f = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
        return PendingIntent.getActivity(this, req, i, f);
    }

    void ring(String title, String text, String c) {
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, "chat") : new Notification.Builder(this);
        b.setContentTitle(title).setContentText(text).setStyle(new Notification.BigTextStyle().bigText(text)).setSmallIcon(R.drawable.icon)
            .setAutoCancel(true).setContentIntent(open(c, 2));
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_HIGH).setDefaults(Notification.DEFAULT_ALL)
            .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION));
        ((NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE)).notify(2, b.build());
    }

    static String name(String ch) {
        return "line".equals(ch) ? "LINE" : "fb".equals(ch) ? "Facebook" : "ig".equals(ch) ? "Instagram" : "wa".equals(ch) ? "WhatsApp" : "แชท";
    }

    void loop() {
        SharedPreferences p = getSharedPreferences("lana", MODE_PRIVATE);
        long seen = p.getLong("seen", 0), nagAt = p.getLong("nagAt", 0);
        boolean first = seen == 0;
        while (running) {
            try {
                String url = p.getString("url", ""), key = p.getString("key", "");
                if (url.length() > 0 && key.length() > 0) {
                    HttpURLConnection h = (HttpURLConnection) new URL(url.replaceAll("/+$", "") + "/api/alert").openConnection();
                    h.setConnectTimeout(15000); h.setReadTimeout(15000);
                    h.setRequestProperty("Authorization", "Bearer " + URLEncoder.encode(key, "UTF-8").replace("+", "%20"));
                    StringBuilder sb = new StringBuilder();
                    BufferedReader r = new BufferedReader(new InputStreamReader(h.getInputStream(), "UTF-8"));
                    for (String l; (l = r.readLine()) != null; ) sb.append(l);
                    r.close();
                    JSONObject j = new JSONObject(sb.toString());
                    int n = j.optInt("threads", 0);
                    JSONObject top = j.optJSONObject("top");
                    long at = top != null ? top.optLong("last_in_at", 0) : 0;
                    if (top != null && at > seen) {
                        if (!first) ring("💬 " + name(top.optString("channel")) + " · " + top.optString("name", "ลูกค้า"),
                            top.optString("last_text", "") + (n > 1 ? "  (ยังไม่อ่าน " + n + " แชท)" : ""), top.optString("id"));
                        seen = at; p.edit().putLong("seen", seen).apply();
                    }
                    first = false;
                    Calendar cal = Calendar.getInstance(TimeZone.getTimeZone("Asia/Bangkok"));
                    int hr = cal.get(Calendar.HOUR_OF_DAY);
                    long now = System.currentTimeMillis();
                    if (n > 0 && hr >= 9 && hr <= 21 && now - nagAt >= 3600000L) {
                        if (nagAt > 0) ring("⏰ ยังมี " + n + " แชทที่ยังไม่ได้อ่าน", top != null ? top.optString("name", "ลูกค้า") + ": " + top.optString("last_text", "") : "ลูกค้ารอคำตอบอยู่", top != null ? top.optString("id") : null);
                        nagAt = now; p.edit().putLong("nagAt", nagAt).apply();
                    }
                    if (n == 0) { nagAt = now; p.edit().putLong("nagAt", nagAt).apply(); }   /* the hour counts from when a chat was left unread */
                }
            } catch (Exception e) { }
            try { Thread.sleep(20000); } catch (InterruptedException e) { return; }
        }
    }
}
