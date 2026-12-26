package th.lana.chat;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/* phone restarted (or the app was updated): start the chat alerts again */
public class BootReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context c, Intent i) {
        if (c.getSharedPreferences("lana", Context.MODE_PRIVATE).getString("key", "").length() > 0) AlertService.start(c);
    }
}
