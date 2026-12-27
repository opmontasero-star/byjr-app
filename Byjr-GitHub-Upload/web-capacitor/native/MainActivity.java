package com.pager.chatapp;

import android.Manifest;
import android.app.DownloadManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.RingtoneManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.provider.ContactsContract;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.annotation.NonNull;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.google.android.gms.nearby.Nearby;
import com.google.android.gms.nearby.connection.AdvertisingOptions;
import com.google.android.gms.nearby.connection.ConnectionInfo;
import com.google.android.gms.nearby.connection.ConnectionLifecycleCallback;
import com.google.android.gms.nearby.connection.ConnectionResolution;
import com.google.android.gms.nearby.connection.ConnectionsClient;
import com.google.android.gms.nearby.connection.ConnectionsStatusCodes;
import com.google.android.gms.nearby.connection.DiscoveredEndpointInfo;
import com.google.android.gms.nearby.connection.DiscoveryOptions;
import com.google.android.gms.nearby.connection.EndpointDiscoveryCallback;
import com.google.android.gms.nearby.connection.Payload;
import com.google.android.gms.nearby.connection.PayloadCallback;
import com.google.android.gms.nearby.connection.PayloadTransferUpdate;
import com.google.android.gms.nearby.connection.Strategy;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import org.json.JSONArray;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final String CHANNEL_ID = "byjr_messages_v2";
    private static final String PREFS_NAME = "byjr_native_store";
    private static final String SERVICE_ID = "com.pager.chatapp.nearby";
    private static final String ONLINE_URL = "https://byjr-app-3.onrender.com/app";
    private static final String OFFLINE_URL = "file:///android_asset/public/index.html?offline=1";
    private static final int REQ_NEARBY_PERMS = 9042;
    private static final int REQ_CONTACTS_PERM = 9043;
    private static final int REQ_NOTIF_PERM = 9044;
    private static final int LAN_UDP_PORT = 45454;
    private static final int LAN_TCP_PORT = 45455;

    private ConnectionsClient connectionsClient;
    private volatile boolean nearbyActive = false;
    private volatile boolean lanRunning = false;
    private String myPager = "";
    private String myName = "";
    private String myColor = "#0ea5ff";

    // endpointId -> peer metadata
    private final Map<String, PeerInfo> endpointToPeer = new ConcurrentHashMap<>();
    // pagerNumber -> endpointId (Bluetooth / Wi-Fi Direct)
    private final Map<String, String> pagerToEndpoint = new ConcurrentHashMap<>();
    // pagerNumber -> PeerInfo (Local Wi-Fi / Hotspot)
    private final Map<String, PeerInfo> lanPeers = new ConcurrentHashMap<>();
    private final Set<String> seenMsgIds = Collections.newSetFromMap(new ConcurrentHashMap<>());

    private DatagramSocket udpSocket;
    private ServerSocket tcpServer;
    private WifiManager.MulticastLock multicastLock;
    private AudioManager.OnAudioFocusChangeListener audioFocusListener;

    static class PeerInfo {
        String pagerNumber;
        String displayName;
        String avatarColor;
        String transport; // "nearby" | "lan"
        String endpointId;
        String ipAddress;
        long lastSeenMs;
    }

    private void ensureNotifChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID, "رسائل وإشعارات بيجر", NotificationManager.IMPORTANCE_HIGH
            );
            ch.setShowBadge(true);
            ch.enableVibration(true);
            ch.setVibrationPattern(new long[]{0, 180, 70, 180});
            AudioAttributes aa = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
            ch.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), aa);
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private boolean isNetworkAvailable() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Network nw = cm.getActiveNetwork();
                if (nw == null) return false;
                NetworkCapabilities caps = cm.getNetworkCapabilities(nw);
                // Do NOT require NET_CAPABILITY_VALIDATED: on Wi-Fi with '!' icon (gstatic blocked), real internet still works!
                return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
            }
            return cm.getActiveNetworkInfo() != null && cm.getActiveNetworkInfo().isConnected();
        } catch (Exception e) {
            return false;
        }
    }

    private void emitJsEvent(JSONObject evt) {
        try {
            final String js = "window.__byjrNearbyEvent && window.__byjrNearbyEvent(" + JSONObject.quote(evt.toString()) + ");";
            runOnUiThread(() -> {
                try {
                    if (getBridge() != null && getBridge().getWebView() != null) {
                        getBridge().getWebView().evaluateJavascript(js, null);
                    }
                } catch (Exception ignored) {}
            });
        } catch (Exception ignored) {}
    }

    private void emitPeersUpdated() {
        try {
            JSONObject evt = new JSONObject();
            evt.put("type", "peers");
            evt.put("peers", buildPeersJsonArray());
            evt.put("active", nearbyActive);
            emitJsEvent(evt);
        } catch (Exception ignored) {}
    }

    private JSONArray buildPeersJsonArray() {
        Map<String, PeerInfo> merged = new ConcurrentHashMap<>();
        long now = System.currentTimeMillis();
        for (PeerInfo p : lanPeers.values()) {
            if (now - p.lastSeenMs < 25000 && p.pagerNumber != null && !p.pagerNumber.equals(myPager)) {
                merged.put(p.pagerNumber, p);
            }
        }
        for (PeerInfo p : endpointToPeer.values()) {
            if (p.pagerNumber != null && !p.pagerNumber.equals(myPager)) {
                merged.put(p.pagerNumber, p);
            }
        }
        JSONArray arr = new JSONArray();
        for (PeerInfo p : merged.values()) {
            try {
                JSONObject o = new JSONObject();
                o.put("pager_number", p.pagerNumber);
                o.put("display_name", p.displayName);
                o.put("avatar_color", p.avatarColor != null ? p.avatarColor : "#0ea5ff");
                o.put("transport", p.transport);
                arr.put(o);
            } catch (Exception ignored) {}
        }
        return arr;
    }

    private String encodeMyEndpointName() {
        String safeName = (myName == null || myName.trim().isEmpty()) ? "مستخدم بيجر" : myName.replace("|", " ").trim();
        String safeColor = (myColor == null || myColor.trim().isEmpty()) ? "#0ea5ff" : myColor.trim();
        return myPager + "|" + safeName + "|" + safeColor;
    }

    private PeerInfo parseEndpointName(String raw, String endpointId) {
        PeerInfo p = new PeerInfo();
        p.endpointId = endpointId;
        p.transport = "nearby";
        p.lastSeenMs = System.currentTimeMillis();
        if (raw != null && raw.contains("|")) {
            String[] parts = raw.split("\\|", 3);
            p.pagerNumber = parts.length > 0 ? parts[0].trim() : endpointId;
            p.displayName = parts.length > 1 && !parts[1].trim().isEmpty() ? parts[1].trim() : "مستخدم بيجر";
            p.avatarColor = parts.length > 2 && !parts[2].trim().isEmpty() ? parts[2].trim() : "#0ea5ff";
        } else {
            p.pagerNumber = endpointId;
            p.displayName = (raw != null && !raw.isEmpty()) ? raw : "مستخدم بيجر";
            p.avatarColor = "#0ea5ff";
        }
        return p;
    }

    private String[] getRequiredNearbyPermissions() {
        List<String> list = new ArrayList<>();
        // NEVER request Location permission (uses neverForLocation flag on Android 12+)
        if (Build.VERSION.SDK_INT >= 33) {
            list.add(Manifest.permission.NEARBY_WIFI_DEVICES);
            list.add(Manifest.permission.BLUETOOTH_SCAN);
            list.add(Manifest.permission.BLUETOOTH_ADVERTISE);
            list.add(Manifest.permission.BLUETOOTH_CONNECT);
        } else if (Build.VERSION.SDK_INT >= 31) {
            list.add(Manifest.permission.BLUETOOTH_SCAN);
            list.add(Manifest.permission.BLUETOOTH_ADVERTISE);
            list.add(Manifest.permission.BLUETOOTH_CONNECT);
        }
        return list.toArray(new String[0]);
    }

    private boolean hasNearbyPermissions() {
        for (String perm : getRequiredNearbyPermissions()) {
            if (ContextCompat.checkSelfPermission(this, perm) != PackageManager.PERMISSION_GRANTED) {
                return false;
            }
        }
        return true;
    }

    private final PayloadCallback payloadCallback = new PayloadCallback() {
        @Override
        public void onPayloadReceived(@NonNull String endpointId, @NonNull Payload payload) {
            if (payload.getType() == Payload.Type.BYTES && payload.asBytes() != null) {
                String jsonStr = new String(payload.asBytes(), StandardCharsets.UTF_8);
                handleIncomingNearbyJson(jsonStr, "nearby");
            }
        }

        @Override
        public void onPayloadTransferUpdate(@NonNull String endpointId, @NonNull PayloadTransferUpdate update) {
        }
    };

    private final ConnectionLifecycleCallback connectionLifecycleCallback = new ConnectionLifecycleCallback() {
        @Override
        public void onConnectionInitiated(@NonNull String endpointId, @NonNull ConnectionInfo info) {
            PeerInfo p = parseEndpointName(info.getEndpointName(), endpointId);
            endpointToPeer.put(endpointId, p);
            if (connectionsClient != null) {
                connectionsClient.acceptConnection(endpointId, payloadCallback);
            }
        }

        @Override
        public void onConnectionResult(@NonNull String endpointId, @NonNull ConnectionResolution result) {
            if (result.getStatus().getStatusCode() == ConnectionsStatusCodes.STATUS_OK) {
                PeerInfo p = endpointToPeer.get(endpointId);
                if (p != null && p.pagerNumber != null) {
                    pagerToEndpoint.put(p.pagerNumber, endpointId);
                }
                emitPeersUpdated();
            } else {
                PeerInfo removed = endpointToPeer.remove(endpointId);
                if (removed != null && removed.pagerNumber != null) {
                    pagerToEndpoint.remove(removed.pagerNumber);
                }
                emitPeersUpdated();
            }
        }

        @Override
        public void onDisconnected(@NonNull String endpointId) {
            PeerInfo removed = endpointToPeer.remove(endpointId);
            if (removed != null && removed.pagerNumber != null) {
                pagerToEndpoint.remove(removed.pagerNumber);
            }
            emitPeersUpdated();
        }
    };

    private final EndpointDiscoveryCallback endpointDiscoveryCallback = new EndpointDiscoveryCallback() {
        @Override
        public void onEndpointFound(@NonNull String endpointId, @NonNull DiscoveredEndpointInfo info) {
            PeerInfo p = parseEndpointName(info.getEndpointName(), endpointId);
            if (p.pagerNumber.equals(myPager)) return;
            endpointToPeer.put(endpointId, p);
            emitPeersUpdated();
            // Deterministic tie-breaking prevents dual-initiation collision when two nearby phones discover each other simultaneously
            if (myPager.compareTo(p.pagerNumber) < 0) {
                try {
                    if (connectionsClient != null && !pagerToEndpoint.containsKey(p.pagerNumber)) {
                        connectionsClient.requestConnection(encodeMyEndpointName(), endpointId, connectionLifecycleCallback);
                    }
                } catch (Exception ignored) {}
            } else {
                // Backup request after 1.5s in case the lower-numbered peer didn't discover us yet
                new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
                    try {
                        if (nearbyActive && connectionsClient != null && !pagerToEndpoint.containsKey(p.pagerNumber)) {
                            connectionsClient.requestConnection(encodeMyEndpointName(), endpointId, connectionLifecycleCallback);
                        }
                    } catch (Exception ignored) {}
                }, 1500);
            }
        }

        @Override
        public void onEndpointLost(@NonNull String endpointId) {
            PeerInfo removed = endpointToPeer.remove(endpointId);
            if (removed != null && removed.pagerNumber != null) {
                pagerToEndpoint.remove(removed.pagerNumber);
            }
            emitPeersUpdated();
        }
    };

    private void handleIncomingNearbyJson(String jsonStr, String transport) {
        try {
            JSONObject msg = new JSONObject(jsonStr);
            String mid = msg.optString("id", "");
            if (!mid.isEmpty() && !seenMsgIds.add(mid)) {
                return; // Deduplicate messages received via both UDP broadcast & Nearby/TCP
            }
            String senderPager = msg.optString("sender_pager", "");
            if (!senderPager.isEmpty() && senderPager.equals(myPager)) {
                return; // Ignore our own broadcast echo
            }
            msg.put("transport", transport);
            JSONObject evt = new JSONObject();
            evt.put("type", "message");
            evt.put("message", msg);
            emitJsEvent(evt);

            String targetPager = msg.optString("target_pager", "");
            if (targetPager.isEmpty() || targetPager.equals(myPager)) {
                String senderName = msg.optString("sender_name", "مستخدم قريب");
                String content = msg.optString("content", "رسالة جديدة بدون نت");
                showLocalNotification(senderName + " (قريب بدون نت 📡)", content);
            }
        } catch (Exception ignored) {}
    }

    private void broadcastUdpBytes(byte[] out) {
        try {
            DatagramSocket tx = (udpSocket != null && !udpSocket.isClosed()) ? udpSocket : new DatagramSocket();
            tx.setBroadcast(true);
            try {
                tx.send(new DatagramPacket(out, out.length, InetAddress.getByName("255.255.255.255"), LAN_UDP_PORT));
            } catch (Exception ignored) {}
            try {
                Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
                while (ifaces != null && ifaces.hasMoreElements()) {
                    NetworkInterface nif = ifaces.nextElement();
                    if (nif.isLoopback() || !nif.isUp()) continue;
                    for (InterfaceAddress ia : nif.getInterfaceAddresses()) {
                        InetAddress bcast = ia.getBroadcast();
                        if (bcast != null) {
                            try {
                                tx.send(new DatagramPacket(out, out.length, bcast, LAN_UDP_PORT));
                            } catch (Exception ignored) {}
                        }
                    }
                }
            } catch (Exception ignored) {}
            if (tx != udpSocket) tx.close();
        } catch (Exception ignored) {}
    }

    private void startNearbyInternal() {
        if (myPager == null || myPager.isEmpty()) {
            try {
                SharedPreferences sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                String raw = sp.getString("profile", "");
                if (!raw.isEmpty()) {
                    JSONObject p = new JSONObject(raw);
                    myPager = p.optString("pager_number", "");
                    myName = p.optString("display_name", "مستخدم بيجر");
                    myColor = p.optString("avatar_color", "#0ea5ff");
                }
            } catch (Exception ignored) {}
            if (myPager == null || myPager.isEmpty()) {
                myPager = String.valueOf(200000000 + (System.currentTimeMillis() % 700000000));
            }
        }
        nearbyActive = true;

        // 1) Start Google Nearby Connections (Bluetooth + BLE + Wi-Fi Direct)
        try {
            if (connectionsClient == null) {
                connectionsClient = Nearby.getConnectionsClient(this);
            }
            connectionsClient.stopAdvertising();
            connectionsClient.stopDiscovery();

            AdvertisingOptions advOpts = new AdvertisingOptions.Builder()
                .setStrategy(Strategy.P2P_CLUSTER)
                .build();
            connectionsClient.startAdvertising(
                encodeMyEndpointName(), SERVICE_ID, connectionLifecycleCallback, advOpts
            );

            DiscoveryOptions discOpts = new DiscoveryOptions.Builder()
                .setStrategy(Strategy.P2P_CLUSTER)
                .build();
            connectionsClient.startDiscovery(
                SERVICE_ID, endpointDiscoveryCallback, discOpts
            );
        } catch (Exception ignored) {}

        // 2) Start Local Wi-Fi / Offline Hotspot UDP + TCP Discovery & Messaging
        startLanDiscovery();
        emitPeersUpdated();
    }

    private void startLanDiscovery() {
        if (lanRunning) return;
        lanRunning = true;

        // Acquire Wi-Fi MulticastLock so Android Wi-Fi chip receives UDP broadcasts on offline routers/hotspots!
        try {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null && (multicastLock == null || !multicastLock.isHeld())) {
                multicastLock = wm.createMulticastLock("byjr_lan_lock");
                multicastLock.setReferenceCounted(false);
                multicastLock.acquire();
            }
        } catch (Exception ignored) {}

        // UDP Listener + Multi-Interface Subnet Broadcast Beacons & Instant UDP Messages
        new Thread(() -> {
            try {
                udpSocket = new DatagramSocket(null);
                udpSocket.setReuseAddress(true);
                udpSocket.setBroadcast(true);
                udpSocket.bind(new InetSocketAddress(LAN_UDP_PORT));
                udpSocket.setSoTimeout(2000);
                byte[] buf = new byte[4096];
                long lastBeacon = 0;
                while (lanRunning) {
                    long now = System.currentTimeMillis();
                    if (now - lastBeacon >= 2500) {
                        lastBeacon = now;
                        try {
                            JSONObject beacon = new JSONObject();
                            beacon.put("app", "byjr_lan");
                            beacon.put("pager_number", myPager);
                            beacon.put("display_name", myName);
                            beacon.put("avatar_color", myColor);
                            broadcastUdpBytes(beacon.toString().getBytes(StandardCharsets.UTF_8));
                        } catch (Exception ignored) {}
                    }
                    try {
                        DatagramPacket rx = new DatagramPacket(buf, buf.length);
                        udpSocket.receive(rx);
                        String text = new String(rx.getData(), 0, rx.getLength(), StandardCharsets.UTF_8);
                        JSONObject o = new JSONObject(text);
                        String appTag = o.optString("app", "");
                        if ("byjr_lan".equals(appTag)) {
                            String pn = o.optString("pager_number", "");
                            if (!pn.isEmpty() && !pn.equals(myPager)) {
                                PeerInfo p = new PeerInfo();
                                p.pagerNumber = pn;
                                p.displayName = o.optString("display_name", "مستخدم بيجر");
                                p.avatarColor = o.optString("avatar_color", "#0ea5ff");
                                p.transport = "lan";
                                p.ipAddress = rx.getAddress().getHostAddress();
                                p.lastSeenMs = System.currentTimeMillis();
                                boolean isNew = !lanPeers.containsKey(pn);
                                lanPeers.put(pn, p);
                                if (isNew) emitPeersUpdated();
                            }
                        } else if ("byjr_lan_msg".equals(appTag)) {
                            JSONObject msgObj = o.optJSONObject("msg");
                            if (msgObj != null) {
                                handleIncomingNearbyJson(msgObj.toString(), "lan");
                            }
                        }
                    } catch (Exception ignored) {}
                }
            } catch (Exception ignored) {
            } finally {
                try { if (udpSocket != null) udpSocket.close(); } catch (Exception ignored) {}
            }
        }, "ByjrLanUdp").start();

        // TCP Direct Message Receiver
        new Thread(() -> {
            try {
                tcpServer = new ServerSocket(LAN_TCP_PORT);
                while (lanRunning) {
                    try {
                        Socket client = tcpServer.accept();
                        client.setSoTimeout(5000);
                        BufferedReader br = new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
                        StringBuilder sb = new StringBuilder();
                        String line;
                        while ((line = br.readLine()) != null) {
                            sb.append(line);
                        }
                        client.close();
                        if (sb.length() > 0) {
                            handleIncomingNearbyJson(sb.toString(), "lan");
                        }
                    } catch (Exception ignored) {}
                }
            } catch (Exception ignored) {
            } finally {
                try { if (tcpServer != null) tcpServer.close(); } catch (Exception ignored) {}
            }
        }, "ByjrLanTcp").start();
    }

    private void stopNearbyInternal() {
        nearbyActive = false;
        lanRunning = false;
        try {
            if (connectionsClient != null) {
                connectionsClient.stopAdvertising();
                connectionsClient.stopDiscovery();
                connectionsClient.stopAllEndpoints();
            }
        } catch (Exception ignored) {}
        try { if (udpSocket != null) udpSocket.close(); } catch (Exception ignored) {}
        try { if (tcpServer != null) tcpServer.close(); } catch (Exception ignored) {}
        try { if (multicastLock != null && multicastLock.isHeld()) multicastLock.release(); } catch (Exception ignored) {}
        endpointToPeer.clear();
        pagerToEndpoint.clear();
        lanPeers.clear();
        emitPeersUpdated();
    }

    private void showLocalNotification(String title, String body) {
        showLocalNotification(title, body, 1);
    }

    private void showLocalNotification(String title, String body, int badgeCount) {
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            int ringer = am != null ? am.getRingerMode() : AudioManager.RINGER_MODE_NORMAL;

            // Respect phone mode: Normal = light chime + gentle vibration, Vibrate = vibration only, Silent = silent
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
            if (nm != null) {
                Intent openIntent = new Intent(MainActivity.this, MainActivity.class);
                openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                int piFlags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                    ? (PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE)
                    : PendingIntent.FLAG_UPDATE_CURRENT;
                PendingIntent pi = PendingIntent.getActivity(MainActivity.this, 0, openIntent, piFlags);

                NotificationCompat.Builder b = new NotificationCompat.Builder(MainActivity.this, CHANNEL_ID)
                    .setSmallIcon(R.mipmap.ic_launcher)
                    .setContentTitle(title != null ? title : "بيجر • Byjr")
                    .setContentText(body != null ? body : "لديك رسالة جديدة")
                    .setNumber(Math.max(1, badgeCount))
                    .setBadgeIconType(NotificationCompat.BADGE_ICON_SMALL)
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setContentIntent(pi)
                    .setAutoCancel(true);
                if (ringer == AudioManager.RINGER_MODE_NORMAL) {
                    b.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION));
                } else {
                    b.setSilent(true);
                }
                nm.notify((int) (System.currentTimeMillis() % 100000), b.build());
            }
        } catch (Exception ignored) {}
    }

    class ByjrBridge {
        @JavascriptInterface
        public void notify(String title, String body) {
            showLocalNotification(title, body, 1);
        }

        @JavascriptInterface
        public void notifyWithCount(String title, String body, int count) {
            showLocalNotification(title, body, count);
        }

        @JavascriptInterface
        public void saveToken(String token, long userId) {
            SharedPreferences prefs = getSharedPreferences("ByjrPrefs", Context.MODE_PRIVATE);
            prefs.edit()
                .putString("auth_token", token != null ? token : "")
                .putLong("my_user_id", userId)
                .apply();
            if (token != null && !token.trim().isEmpty()) {
                startBgSyncService();
            }
        }

        @JavascriptInterface
        public void clearToken() {
            SharedPreferences prefs = getSharedPreferences("ByjrPrefs", Context.MODE_PRIVATE);
            prefs.edit().remove("auth_token").remove("my_user_id").apply();
            try {
                stopService(new Intent(MainActivity.this, ByjrBackgroundService.class));
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public void setCallAudioMode(boolean inCall, boolean speakerOn) {
            runOnUiThread(() -> {
                try {
                    AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
                    if (am == null) return;
                    if (inCall) {
                        am.setMode(AudioManager.MODE_IN_COMMUNICATION);
                        am.setSpeakerphoneOn(speakerOn);
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                            int wantType = speakerOn ? AudioDeviceInfo.TYPE_BUILTIN_SPEAKER : AudioDeviceInfo.TYPE_BUILTIN_EARPIECE;
                            for (AudioDeviceInfo dev : am.getAvailableCommunicationDevices()) {
                                if (dev.getType() == wantType) {
                                    am.setCommunicationDevice(dev);
                                    break;
                                }
                            }
                        }
                    } else {
                        am.setSpeakerphoneOn(false);
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                            am.clearCommunicationDevice();
                        }
                        am.setMode(AudioManager.MODE_NORMAL);
                    }
                } catch (Exception ignored) {}
            });
        }

        @JavascriptInterface
        public void clearNotifications() {
            try {
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.cancelAll();
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public boolean isOnline() {
            return isNetworkAvailable();
        }

        @JavascriptInterface
        public void openOnlineApp() {
            runOnUiThread(() -> {
                if (getBridge() != null && getBridge().getWebView() != null) {
                    getBridge().getWebView().loadUrl(ONLINE_URL);
                }
            });
        }

        @JavascriptInterface
        public void openOfflineApp() {
            runOnUiThread(() -> {
                if (getBridge() != null && getBridge().getWebView() != null) {
                    getBridge().getWebView().loadUrl(OFFLINE_URL);
                }
            });
        }

        @JavascriptInterface
        public void saveProfile(String json) {
            try {
                SharedPreferences sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                sp.edit().putString("profile", json != null ? json : "").apply();
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public String getProfile() {
            try {
                SharedPreferences sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                return sp.getString("profile", "");
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public void saveOfflineChats(String json) {
            try {
                SharedPreferences sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                sp.edit().putString("offline_chats", json != null ? json : "").apply();
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public String getOfflineChats() {
            try {
                SharedPreferences sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                return sp.getString("offline_chats", "");
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public boolean startNearby(String pagerNumber, String displayName, String avatarColor) {
            myPager = pagerNumber != null ? pagerNumber.trim() : "";
            myName = displayName != null ? displayName.trim() : "مستخدم بيجر";
            myColor = (avatarColor != null && !avatarColor.trim().isEmpty()) ? avatarColor.trim() : "#0ea5ff";
            if (!hasNearbyPermissions()) {
                runOnUiThread(() -> ActivityCompat.requestPermissions(
                    MainActivity.this, getRequiredNearbyPermissions(), REQ_NEARBY_PERMS
                ));
                // Also start LAN discovery immediately while permission dialog is shown
                startLanDiscovery();
                return false;
            }
            runOnUiThread(MainActivity.this::startNearbyInternal);
            return true;
        }

        @JavascriptInterface
        public void stopNearby() {
            runOnUiThread(MainActivity.this::stopNearbyInternal);
        }

        @JavascriptInterface
        public boolean isNearbyActive() {
            return nearbyActive;
        }

        @JavascriptInterface
        public String getNearbyPeers() {
            return buildPeersJsonArray().toString();
        }

        @JavascriptInterface
        public void onAudioPlayState(boolean playing) {
            try {
                AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
                if (am == null) return;
                if (audioFocusListener == null) {
                    audioFocusListener = focusChange -> {
                        if (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT ||
                            focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
                            runOnUiThread(() -> {
                                try {
                                    if (getBridge() != null && getBridge().getWebView() != null) {
                                        getBridge().getWebView().evaluateJavascript("window.__byjrAudioFocus && window.__byjrAudioFocus('pause_transient');", null);
                                    }
                                } catch (Exception ignored) {}
                            });
                        } else if (focusChange == AudioManager.AUDIOFOCUS_GAIN) {
                            runOnUiThread(() -> {
                                try {
                                    if (getBridge() != null && getBridge().getWebView() != null) {
                                        getBridge().getWebView().evaluateJavascript("window.__byjrAudioFocus && window.__byjrAudioFocus('resume');", null);
                                    }
                                } catch (Exception ignored) {}
                            });
                        }
                    };
                }
                if (playing) {
                    am.requestAudioFocus(audioFocusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN);
                } else {
                    am.abandonAudioFocus(audioFocusListener);
                }
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public boolean downloadFile(String url, String fileName) {
            return enqueueAndroidDownload(url, fileName, "");
        }

        @JavascriptInterface
        public String getPhoneContacts() {
            if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.READ_CONTACTS) != PackageManager.PERMISSION_GRANTED) {
                runOnUiThread(() -> ActivityCompat.requestPermissions(
                    MainActivity.this, new String[]{Manifest.permission.READ_CONTACTS}, REQ_CONTACTS_PERM
                ));
                return "[]";
            }
            JSONArray arr = new JSONArray();
            Set<String> seen = Collections.newSetFromMap(new ConcurrentHashMap<>());
            Cursor cursor = null;
            try {
                cursor = getContentResolver().query(
                    ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                    new String[]{
                        ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                        ContactsContract.CommonDataKinds.Phone.NUMBER
                    },
                    null, null,
                    ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME + " ASC"
                );
                if (cursor != null) {
                    int nameIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME);
                    int numIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.NUMBER);
                    while (cursor.moveToNext() && arr.length() < 300) {
                        String nm = nameIdx >= 0 ? cursor.getString(nameIdx) : "";
                        String ph = numIdx >= 0 ? cursor.getString(numIdx) : "";
                        if (nm == null || nm.trim().isEmpty() || ph == null || ph.trim().isEmpty()) continue;
                        String key = nm.trim() + "|" + ph.replaceAll("[^0-9+]", "");
                        if (!seen.add(key)) continue;
                        JSONObject o = new JSONObject();
                        o.put("name", nm.trim());
                        o.put("phone", ph.trim());
                        arr.put(o);
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (cursor != null) { try { cursor.close(); } catch (Exception ignored) {} }
            }
            return arr.toString();
        }

        @JavascriptInterface
        public boolean sendNearbyMessage(String targetPager, String messageJson) {
            boolean sent = false;
            try {
                byte[] dataBytes = messageJson.getBytes(StandardCharsets.UTF_8);
                // 1) Direct Bluetooth / Wi-Fi Direct endpoint for targetPager
                String epId = pagerToEndpoint.get(targetPager);
                if (epId != null && connectionsClient != null) {
                    connectionsClient.sendPayload(epId, Payload.fromBytes(dataBytes));
                    sent = true;
                }
                // 2) Direct Local Wi-Fi / Hotspot TCP for targetPager
                PeerInfo lanPeer = lanPeers.get(targetPager);
                if (!sent && lanPeer != null && lanPeer.ipAddress != null) {
                    sendLanTcpAsync(lanPeer.ipAddress, dataBytes);
                    sent = true;
                }
                // 3) Fallback broadcast to all connected nearby endpoints & LAN peers
                if (!sent) {
                    if (connectionsClient != null && !pagerToEndpoint.isEmpty()) {
                        for (String anyEp : pagerToEndpoint.values()) {
                            try {
                                connectionsClient.sendPayload(anyEp, Payload.fromBytes(dataBytes));
                                sent = true;
                            } catch (Exception ignored) {}
                        }
                    }
                    for (PeerInfo lp : lanPeers.values()) {
                        if (lp != null && lp.ipAddress != null) {
                            sendLanTcpAsync(lp.ipAddress, dataBytes);
                            sent = true;
                        }
                    }
                }
                // 4) ALWAYS also send a fast UDP subnet broadcast (2x) so any phone/PC on same Wi-Fi/Hotspot gets it instantly even before pairing!
                final String rawJson = messageJson;
                new Thread(() -> {
                    try {
                        JSONObject wrap = new JSONObject();
                        wrap.put("app", "byjr_lan_msg");
                        wrap.put("msg", new JSONObject(rawJson));
                        byte[] udpBytes = wrap.toString().getBytes(StandardCharsets.UTF_8);
                        if (udpBytes.length < 3800) {
                            broadcastUdpBytes(udpBytes);
                            Thread.sleep(160);
                            broadcastUdpBytes(udpBytes);
                        }
                    } catch (Exception ignored) {}
                }, "ByjrUdpMsg").start();
                sent = true;
            } catch (Exception ignored) {}
            return sent;
        }

        private void sendLanTcpAsync(String ip, byte[] payloadBytes) {
            new Thread(() -> {
                try {
                    Socket s = new Socket(ip, LAN_TCP_PORT);
                    s.setSoTimeout(4000);
                    OutputStream os = s.getOutputStream();
                    os.write(payloadBytes);
                    os.flush();
                    s.close();
                } catch (Exception ignored) {}
            }, "ByjrLanSend").start();
        }
    }

    @SuppressWarnings("deprecation")
    private boolean enqueueAndroidDownload(String url, String fileName, String mimeType) {
        try {
            if (url == null || !url.startsWith("http")) return false;
            String cleanName = (fileName != null && !fileName.trim().isEmpty())
                ? fileName.replaceAll("[\\\\/:*?\"<>|]+", "_").trim()
                : URLUtil.guessFileName(url, null, mimeType);
            if (cleanName.isEmpty()) cleanName = "Byjr-File";
            String low = cleanName.toLowerCase();
            String urlLow = url.toLowerCase();
            String resolvedMime = (mimeType != null && !mimeType.isEmpty() && !mimeType.equals("application/octet-stream")) ? mimeType : "";
            String targetDir = Environment.DIRECTORY_DOWNLOADS;
            if (low.endsWith(".mp4") || low.endsWith(".webm") || low.endsWith(".mov") || urlLow.contains(".mp4")) {
                resolvedMime = "video/mp4";
                targetDir = Environment.DIRECTORY_MOVIES;
                if (!low.endsWith(".mp4") && !low.endsWith(".webm")) cleanName += ".mp4";
            } else if (low.endsWith(".mp3") || low.endsWith(".m4a") || low.endsWith(".ogg") || low.endsWith(".wav") || urlLow.contains(".mp3")) {
                resolvedMime = "audio/mpeg";
                targetDir = Environment.DIRECTORY_MUSIC;
                if (!low.endsWith(".mp3") && !low.endsWith(".m4a") && !low.endsWith(".ogg")) cleanName += ".mp3";
            } else if (low.endsWith(".jpg") || low.endsWith(".jpeg") || low.endsWith(".png") || low.endsWith(".webp")) {
                resolvedMime = low.endsWith(".png") ? "image/png" : "image/jpeg";
                targetDir = Environment.DIRECTORY_PICTURES;
            } else if (low.endsWith(".apk") || urlLow.contains(".apk")) {
                resolvedMime = "application/vnd.android.package-archive";
                targetDir = Environment.DIRECTORY_DOWNLOADS;
                if (!low.endsWith(".apk")) cleanName += ".apk";
            }
            DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
            req.addRequestHeader("User-Agent", "Mozilla/5.0 Byjr-Android");
            req.setTitle(cleanName);
            req.setDescription("تنزيل من تطبيق Byjr");
            if (!resolvedMime.isEmpty()) req.setMimeType(resolvedMime);
            req.setAllowedOverMetered(true);
            req.setAllowedOverRoaming(true);
            try { req.allowScanningByMediaScanner(); } catch (Exception ignored) {}
            req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            try {
                req.setDestinationInExternalPublicDir(targetDir, "Byjr/" + cleanName);
            } catch (Exception e1) {
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, cleanName);
            }
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm != null) {
                dm.enqueue(req);
                return true;
            }
        } catch (Exception ignored) {}
        return false;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions, @NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_NEARBY_PERMS) {
            startNearbyInternal();
        } else if (requestCode == REQ_CONTACTS_PERM) {
            runOnUiThread(() -> {
                try {
                    if (getBridge() != null && getBridge().getWebView() != null) {
                        getBridge().getWebView().evaluateJavascript("window.__byjrPhoneContactsReady && window.__byjrPhoneContactsReady();", null);
                    }
                } catch (Exception ignored) {}
            });
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        ensureNotifChannel();
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this, new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIF_PERM);
        }
        if (getBridge() != null && getBridge().getWebView() != null) {
            WebView wv = getBridge().getWebView();
            wv.setBackgroundColor(0xFF040B24);
            WebSettings settings = wv.getSettings();
            settings.setCacheMode(isNetworkAvailable() ? WebSettings.LOAD_DEFAULT : WebSettings.LOAD_CACHE_ELSE_NETWORK);
            settings.setMediaPlaybackRequiresUserGesture(false);
            settings.setDomStorageEnabled(true);
            settings.setAllowFileAccess(true);
            settings.setAllowFileAccessFromFileURLs(true);
            settings.setAllowUniversalAccessFromFileURLs(true);
            wv.addJavascriptInterface(new ByjrBridge(), "ByjrNative");
            wv.setDownloadListener(new DownloadListener() {
                @Override
                public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimeType, long contentLength) {
                    String fname = URLUtil.guessFileName(url, contentDisposition, mimeType);
                    enqueueAndroidDownload(url, fname, mimeType);
                }
            });

            // Fallback to local offline bundle if Render cannot be reached (no internet / DNS failure)
            wv.setWebViewClient(new BridgeWebViewClient(getBridge()) {
                private void showNativeReconnectScreen(WebView view) {
                    String html = "<!DOCTYPE html><html dir='rtl'><head><meta charset='UTF-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
                        + "<style>body{margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#040b24;color:#e0f2fe;font-family:sans-serif;text-align:center;}"
                        + ".sp{width:46px;height:46px;border:4px solid rgba(56,189,248,.22);border-top-color:#0ea5ff;border-radius:50%;animation:r 0.9s linear infinite;margin-bottom:16px;}"
                        + "@keyframes r{to{transform:rotate(360deg)}}.b{margin-top:16px;padding:10px 22px;border-radius:999px;border:none;background:#0ea5ff;color:#fff;font-weight:700;font-size:14px;}</style></head>"
                        + "<body><div class='sp'></div><div style='font-size:18px;font-weight:800;'>بيجر • Byjr</div>"
                        + "<div style='opacity:.8;margin-top:6px;font-size:13px;'>جاري الاتصال بالخادم تلقائياً...</div>"
                        + "<button class='b' onclick=\"location.replace('" + ONLINE_URL + "')\">إعادة المحاولة الآن</button>"
                        + "<script>setTimeout(function(){location.replace('" + ONLINE_URL + "');},2500);</script></body></html>";
                    view.stopLoading();
                    view.loadDataWithBaseURL(ONLINE_URL, html, "text/html", "UTF-8", null);
                }

                @Override
                public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                    if (request != null && request.isForMainFrame()) {
                        String u = request.getUrl() != null ? request.getUrl().toString() : "";
                        if (u.startsWith("http")) {
                            showNativeReconnectScreen(view);
                            return;
                        }
                    }
                    super.onReceivedError(view, request, error);
                }

                @Override
                @SuppressWarnings("deprecation")
                public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                    if (failingUrl != null && failingUrl.startsWith("http")) {
                        showNativeReconnectScreen(view);
                        return;
                    }
                    super.onReceivedError(view, errorCode, description, failingUrl);
                }
            });

            // If opened with zero validated internet, immediately boot the bundled offline UI!
            if (!isNetworkAvailable()) {
                wv.stopLoading();
                wv.loadUrl(OFFLINE_URL);
            }
        }
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (getBridge() != null && getBridge().getWebView() != null) {
                    WebView wv = getBridge().getWebView();
                    wv.evaluateJavascript(
                        "(function(){ return window.__byjrHandleBack ? window.__byjrHandleBack() : false; })()",
                        value -> {
                            if ("false".equals(value) || "null".equals(value)) {
                                finish();
                            }
                        }
                    );
                } else {
                    finish();
                }
            }
        });
    }

    private void startBgSyncService() {
        try {
            SharedPreferences prefs = getSharedPreferences("ByjrPrefs", Context.MODE_PRIVATE);
            String tok = prefs.getString("auth_token", "");
            if (tok == null || tok.trim().isEmpty()) return;
            Intent svc = new Intent(MainActivity.this, ByjrBackgroundService.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(svc);
            } else {
                startService(svc);
            }
        } catch (Exception ignored) {}
    }

    @Override
    public void onResume() {
        super.onResume();
        getSharedPreferences("ByjrPrefs", Context.MODE_PRIVATE).edit().putBoolean("app_in_foreground", true).apply();
        startBgSyncService();
    }

    @Override
    public void onPause() {
        getSharedPreferences("ByjrPrefs", Context.MODE_PRIVATE).edit().putBoolean("app_in_foreground", false).apply();
        super.onPause();
    }

    @Override
    public void onDestroy() {
        getSharedPreferences("ByjrPrefs", Context.MODE_PRIVATE).edit().putBoolean("app_in_foreground", false).apply();
        stopNearbyInternal();
        super.onDestroy();
    }
}
