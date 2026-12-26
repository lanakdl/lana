package th.lana.chat;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/* Lana Inbox for Android: the shop's chat page in a window of its own, plus AlertService for alerts while it is closed */
public class MainActivity extends Activity {
    static final String HOME = "https://lanakdl.github.io/lana/inbox/";
    WebView web;
    ValueCallback<Uri[]> pick;

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        web = new WebView(this);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUserAgentString(s.getUserAgentString() + " LanaInboxApp/1");
        web.addJavascriptInterface(new Bridge(), "LanaApp");
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, String url) {
                if (url.startsWith("https://lanakdl.github.io/")) return false;   /* the shop's own pages (chat, schedule) stay in the app */
                try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); } catch (Exception e) {}
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {   /* 📷 send a picture */
                if (pick != null) pick.onReceiveValue(null);
                pick = cb;
                Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("image/*");
                try { startActivityForResult(Intent.createChooser(i, "เลือกรูป"), 7); } catch (Exception e) { pick = null; return false; }
                return true;
            }
        });
        if (Build.VERSION.SDK_INT >= 33) requestPermissions(new String[] { "android.permission.POST_NOTIFICATIONS" }, 3);
        web.loadUrl(target(getIntent()));
        if (getSharedPreferences("lana", MODE_PRIVATE).getString("key", "").length() > 0) AlertService.start(this);
    }

    String target(Intent i) {
        String c = i != null ? i.getStringExtra("c") : null;
        return c != null && c.length() > 0 ? HOME + "?c=" + Uri.encode(c) : HOME;
    }

    @Override protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        if (i != null && i.getStringExtra("c") != null) web.loadUrl(target(i));
    }

    @Override protected void onActivityResult(int req, int res, Intent data) {
        if (req == 7 && pick != null) {
            Uri u = res == RESULT_OK && data != null ? data.getData() : null;
            pick.onReceiveValue(u != null ? new Uri[] { u } : null);
            pick = null;
        }
    }

    @Override public boolean onKeyDown(int code, KeyEvent e) {
        if (code == KeyEvent.KEYCODE_BACK && web.canGoBack()) { web.goBack(); return true; }
        return super.onKeyDown(code, e);
    }

    @Override protected void onResume() { super.onResume(); AlertService.clear(this); }

    class Bridge {
        /* the chat page hands over the Inbox address and staff code, so alerts keep working when the app is closed */
        @JavascriptInterface public void creds(String url, String key, String by) {
            SharedPreferences.Editor ed = getSharedPreferences("lana", MODE_PRIVATE).edit();
            ed.putString("url", url).putString("key", key).putString("by", by).apply();
            AlertService.start(MainActivity.this);
        }
    }
}
