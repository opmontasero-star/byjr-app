package com.pager.chatapp;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.RingtoneManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.os.IBinder;
import android.os.VibrationEffect;
import android.os.Vibrator;
import androidx.core.app.NotificationCompat;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public class ByjrBackgroundService extends Service {
    private static final String API_BASE = "https://byjr-app-3.onrender.com";
    private static final String PREFS = "ByjrPrefs";
    private static final String BG_CHANNEL_ID = "byjr_bg_sync";
    private static final String MSG_CHANNEL_ID = "byjr_messages";
    private static final String CALL_CHANNEL_ID = "byjr_calls";
    private static final int FG_NOTIF_ID = 9001;

    private ScheduledExecutorService scheduler;

    @Override
    public void onCreate() {
        super.onCreate();
        ensureChannels();
        Notification fgNotif = buildSilentForegroundNotif();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(FG_NOTIF_ID, fgNotif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(FG_NOTIF_ID, fgNotif);
            }
        } catch (Exception ignored) {
            try { startForeground(FG_NOTIF_ID, fgNotif); } catch (Exception ignored2) {}
        }

        scheduler = Executors.newSingleThreadScheduledExecutor();
        scheduler.scheduleWithFixedDelay(this::pollServerOnce, 4, 12, TimeUnit.SECONDS);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        if (scheduler != null) {
            scheduler.shutdownNow();
            scheduler = null;
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void ensureChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;

            NotificationChannel bg = new NotificationChannel(
                BG_CHANNEL_ID, "اتصال بيجر في الخلفية", NotificationManager.IMPORTANCE_MIN
            );
            bg.setShowBadge(false);
            bg.setSound(null, null);
            bg.enableVibration(false);
            nm.createNotificationChannel(bg);

            NotificationChannel msg = new NotificationChannel(
                MSG_CHANNEL_ID, "رسائل وإشعارات بيجر", NotificationManager.IMPORTANCE_HIGH
            );
            msg.setShowBadge(true);
            msg.enableVibration(true);
            msg.setVibrationPattern(new long[]{0, 180, 70, 180});
            AudioAttributes aa = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
            msg.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), aa);
            nm.createNotificationChannel(msg);

            NotificationChannel call = new NotificationChannel(
                CALL_CHANNEL_ID, "مكالمات بيجر الواردة", NotificationManager.IMPORTANCE_HIGH
            );
            call.setShowBadge(true);
            call.enableVibration(true);
            call.setVibrationPattern(new long[]{0, 400, 250, 400, 250, 400});
            AudioAttributes ca = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
            call.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE), ca);
            nm.createNotificationChannel(call);
        }
    }

    private Notification buildSilentForegroundNotif() {
        PendingIntent pi = makeOpenAppIntent(0);
        return new NotificationCompat.Builder(this, BG_CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("بيجر • متصل لاستقبال الرسائل والمكالمات")
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(pi)
            .build();
    }

    private PendingIntent makeOpenAppIntent(int reqCode) {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
            ? (PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE)
            : PendingIntent.FLAG_UPDATE_CURRENT;
        return PendingIntent.getActivity(this, reqCode, openIntent, flags);
    }

    private boolean hasInternet() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Network nw = cm.getActiveNetwork();
                if (nw == null) return false;
                NetworkCapabilities caps = cm.getNetworkCapabilities(nw);
                return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
            }
            return cm.getActiveNetworkInfo() != null && cm.getActiveNetworkInfo().isConnected();
        } catch (Exception e) {
            return false;
        }
    }

    private String httpGetJson(String endpoint, String token) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(API_BASE + endpoint);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(8000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Accept", "application/json");
            if (conn.getResponseCode() != 200) return null;
            BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), "UTF-8"));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) sb.append(line);
            br.close();
            return sb.toString();
        } catch (Exception e) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void pollServerOnce() {
        try {
            if (!hasInternet()) return;
            SharedPreferences prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String token = prefs.getString("auth_token", "");
            if (token == null || token.trim().isEmpty()) return;

            boolean inForeground = prefs.getBoolean("app_in_foreground", false);
            long myUserId = prefs.getLong("my_user_id", -1L);

            // 1) Check pending incoming calls (ring immediately even when app is closed!)
            String callRaw = httpGetJson("/api/calls/pending", token);
            if (callRaw != null) {
                JSONObject cj = new JSONObject(callRaw);
                if (!cj.isNull("call")) {
                    JSONObject call = cj.getJSONObject("call");
                    long callId = call.optLong("call_id", 0);
                    long lastCallId = prefs.getLong("bg_last_call_id", 0);
                    if (callId > 0 && callId != lastCallId && !inForeground) {
                        prefs.edit().putLong("bg_last_call_id", callId).apply();
                        JSONObject from = call.optJSONObject("from_user");
                        String callerName = from != null ? from.optString("display_name", "مستخدم بيجر") : "مستخدم بيجر";
                        String ctype = call.optString("call_type", "audio");
                        String body = ctype.contains("video") ? "📹 مكالمة فيديو واردة من " + callerName : "📞 مكالمة صوتية واردة من " + callerName;
                        showCallNotification("مكالمة واردة • بيجر", body, (int) (70000 + (callId % 10000)));
                    }
                }
            }

            // 2) Check conversations (also marks messages as delivered ✓✓ gray automatically on server!)
            String convRaw = httpGetJson("/api/conversations", token);
            if (convRaw == null) return;
            JSONObject root = new JSONObject(convRaw);
            JSONArray convs = root.optJSONArray("conversations");
            if (convs == null) return;

            int totalUnread = 0;
            for (int i = 0; i < convs.length(); i++) {
                JSONObject c = convs.optJSONObject(i);
                if (c != null) totalUnread += c.optInt("unread_count", 0);
            }

            if (inForeground) return;

            long maxSeenGlobal = prefs.getLong("bg_max_msg_id", 0);
            boolean firstRun = (maxSeenGlobal == 0);
            long newMax = maxSeenGlobal;

            for (int i = 0; i < convs.length(); i++) {
                JSONObject c = convs.optJSONObject(i);
                if (c == null) continue;
                int unread = c.optInt("unread_count", 0);
                JSONObject lm = c.optJSONObject("last_message");
                if (lm == null) continue;
                long mid = lm.optLong("id", 0);
                long senderId = lm.optLong("sender_id", -1);
                if (mid > newMax) newMax = mid;

                if (!firstRun && unread > 0 && mid > maxSeenGlobal && (myUserId <= 0 || senderId != myUserId)) {
                    String title = c.optString("title", "بيجر • Byjr");
                    String preview = lm.optString("preview", "رسالة جديدة");
                    if (preview.startsWith("E2EEv1:")) preview = "رسالة جديدة";
                    showMessageNotification(title, preview, Math.max(1, totalUnread), (int) (30000 + (c.optLong("id", i) % 10000)));
                }
            }

            if (newMax > maxSeenGlobal) {
                prefs.edit().putLong("bg_max_msg_id", newMax).apply();
            }
        } catch (Exception ignored) {}
    }

    private void showMessageNotification(String title, String body, int badgeCount, int notifId) {
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            int ringer = am != null ? am.getRingerMode() : AudioManager.RINGER_MODE_NORMAL;
            if (ringer != AudioManager.RINGER_MODE_SILENT) {
                Vibrator v = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
                if (v != null) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        v.vibrate(VibrationEffect.createWaveform(new long[]{0, 160, 70, 160}, -1));
                    } else {
                        v.vibrate(new long[]{0, 160, 70, 160}, -1);
                    }
                }
            }
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            NotificationCompat.Builder b = new NotificationCompat.Builder(this, MSG_CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(body)
                .setNumber(Math.max(1, badgeCount))
                .setBadgeIconType(NotificationCompat.BADGE_ICON_SMALL)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(makeOpenAppIntent(notifId))
                .setAutoCancel(true);
            if (ringer == AudioManager.RINGER_MODE_NORMAL) {
                b.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION));
            } else {
                b.setSilent(true);
            }
            nm.notify(notifId, b.build());
        } catch (Exception ignored) {}
    }

    private void showCallNotification(String title, String body, int notifId) {
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            int ringer = am != null ? am.getRingerMode() : AudioManager.RINGER_MODE_NORMAL;
            if (ringer != AudioManager.RINGER_MODE_SILENT) {
                Vibrator v = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
                if (v != null) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        v.vibrate(VibrationEffect.createWaveform(new long[]{0, 450, 250, 450, 250, 450}, -1));
                    } else {
                        v.vibrate(new long[]{0, 450, 250, 450, 250, 450}, -1);
                    }
                }
            }
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            PendingIntent pi = makeOpenAppIntent(notifId);
            NotificationCompat.Builder b = new NotificationCompat.Builder(this, CALL_CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(body)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setFullScreenIntent(pi, true)
                .setContentIntent(pi)
                .setAutoCancel(true);
            if (ringer == AudioManager.RINGER_MODE_NORMAL) {
                b.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE));
            } else {
                b.setSilent(true);
            }
            nm.notify(notifId, b.build());
        } catch (Exception ignored) {}
    }
}
