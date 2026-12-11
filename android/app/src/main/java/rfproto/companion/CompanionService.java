package rfproto.companion;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.wifi.WifiManager;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.Process;
import android.util.Log;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

import rfphone.Platform;
import rfphone.Rfphone;
import rfphone.Session;

/**
 * Keeps the phone connected to the PC. It runs the Go protocol core
 * (rfphone.Session), which calls back through {@link Platform}, and forwards
 * display, input and audio requests to the privileged server.
 */
public final class CompanionService extends Service implements Platform, ServerLink.Listener {
    static final String ACTION_START = "rfproto.companion.START";
    static final String ACTION_STOP = "rfproto.companion.STOP";
    private static final String TAG = "rfproto";
    private static final String CHANNEL = "connection";
    private static final int NOTIFICATION = 1;
    // Error codes the Go core passes to the PC.
    private static final int CODE_PERMISSION = 145;

    private static volatile CompanionService instance;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor(
            r -> new Thread(r, "rf-service"));
    private final Status status = Status.INSTANCE;
    private volatile Session session;
    private volatile ServerLink link;
    private volatile JSONObject hello;
    private volatile boolean stopping;
    private boolean running; // main thread
    private PowerManager.WakeLock cpuLock;
    private WifiManager.WifiLock wifiLock;
    private BroadcastReceiver packages;
    private BroadcastReceiver device;
    private ConnectivityManager.NetworkCallback network;
    private int lastBattery = -1;
    private boolean lastCharging;

    static boolean isRunning() {
        CompanionService s = instance;
        return s != null && s.running;
    }

    /** Starts an app on one of this service's displays (from the desktop). */
    static boolean launchOnDisplay(int displayId, String component, int userId) {
        CompanionService s = instance;
        ServerLink l = s != null ? s.link : null;
        if (l == null) {
            return false;
        }
        l.send(op("launch", "display", displayId, "cmp", component, "user", userId));
        return true;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        NotificationChannel ch = new NotificationChannel(CHANNEL, getString(R.string.channel_name),
                NotificationManager.IMPORTANCE_LOW);
        getSystemService(NotificationManager.class).createNotificationChannel(ch);
    }

    @Override
    public void onDestroy() {
        instance = null;
        worker.shutdown();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_START.equals(action)) {
            if (!running) {
                running = true;
                stopping = false;
                startForeground(NOTIFICATION, notification(getString(R.string.state_starting)),
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);
                String mode = new Prefs(this).mode();
                worker.execute(() -> connect(mode));
            }
        } else if (ACTION_STOP.equals(action)) {
            shutdown(null);
        } else if (!running) {
            stopSelf(startId);
        }
        return START_NOT_STICKY;
    }

    // ---- connecting (worker thread) ----

    private void connect(String mode) {
        try {
            Prefs prefs = new Prefs(this);
            String record = prefs.record();
            if (record.isEmpty()) {
                throw new IllegalStateException(getString(R.string.error_not_paired));
            }
            status.set("starting", Prefs.MODE_ROOT.equals(mode)
                    ? getString(R.string.state_starting_root) : getString(R.string.state_starting_shizuku));
            ServerLink l = Prefs.MODE_ROOT.equals(mode)
                    ? ServerLink.startRoot(this, this::log) : ServerLink.startShizuku(this);
            JSONObject h = l.hello();
            log("server: uid " + h.optInt("uid") + ", Android SDK " + h.optInt("sdk")
                    + ", trusted displays " + h.optBoolean("trusted")
                    + ", secure displays " + h.optBoolean("secure")
                    + ", audio " + (h.optBoolean("audio") ? "yes" : h.optString("audioReason")));
            if (!h.optBoolean("displays")) {
                l.close();
                throw new IllegalStateException(h.optString("reason"));
            }
            if (!h.optBoolean("secure")) {
                log(getString(R.string.warn_not_secure));
            }
            if (stopping) {
                l.close();
                return;
            }
            hello = h;
            link = l;
            l.listen(this);
            Rfphone.setAndroidVersion(Build.VERSION.SDK_INT);
            Session s = Rfphone.newSession(this, prefs.deviceId(), PhoneInfo.deviceName(this));
            session = s;
            s.start(record);
            main.post(this::startWatching);
            holdLocks();
        } catch (Exception e) {
            String msg = e.getMessage() != null ? e.getMessage() : e.toString();
            Log.w(TAG, "connect failed", e);
            log("connect failed: " + msg);
            status.set("failed", msg);
            shutdown(msg);
        }
    }

    /** Stops everything; failure, if set, stays shown as the reason. */
    private void shutdown(String failure) {
        stopping = true;
        onWorker(() -> {
            Session s = session;
            session = null;
            if (s != null) {
                s.stop();
            }
            ServerLink l = link;
            link = null;
            if (l != null) {
                l.close();
            }
            hello = null;
            releaseLocks();
            main.post(() -> {
                stopWatching();
                running = false;
                if (failure == null && !"rejected".equals(status.state())) {
                    status.set("idle", "");
                }
                stopForeground(STOP_FOREGROUND_REMOVE);
                stopSelf();
            });
        });
    }

    /** Runs r on the worker; after onDestroy there is nothing left to do. */
    private void onWorker(Runnable r) {
        try {
            worker.execute(r);
        } catch (RejectedExecutionException e) {
            Log.w(TAG, "the service has stopped; dropping a task");
        }
    }

    @SuppressWarnings("deprecation")
    private void holdLocks() {
        PowerManager pm = getSystemService(PowerManager.class);
        cpuLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "rfproto:connection");
        cpuLock.setReferenceCounted(false);
        cpuLock.acquire();
        WifiManager wm = getSystemService(WifiManager.class);
        wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "rfproto:connection");
        wifiLock.setReferenceCounted(false);
        wifiLock.acquire();
    }

    private void releaseLocks() {
        if (cpuLock != null) {
            cpuLock.release();
            cpuLock = null;
        }
        if (wifiLock != null) {
            wifiLock.release();
            wifiLock = null;
        }
    }

    // ---- telling the PC about changes (main thread) ----

    private final Runnable appsChanged = () -> {
        Session s = session;
        if (s != null) {
            onWorker(s::appsChanged);
        }
    };

    private final Runnable statusChanged = () -> {
        Session s = session;
        if (s != null) {
            onWorker(s::statusChanged);
        }
    };

    private void soon(Runnable r, long ms) {
        main.removeCallbacks(r);
        main.postDelayed(r, ms);
    }

    private void startWatching() {
        if (!running || packages != null) {
            return;
        }
        int flags = Build.VERSION.SDK_INT >= 33 ? Context.RECEIVER_NOT_EXPORTED : 0;
        packages = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent i) {
                soon(appsChanged, 1500);
            }
        };
        IntentFilter pf = new IntentFilter();
        pf.addAction(Intent.ACTION_PACKAGE_ADDED);
        pf.addAction(Intent.ACTION_PACKAGE_REMOVED);
        pf.addAction(Intent.ACTION_PACKAGE_CHANGED);
        pf.addDataScheme("package");
        registerReceiver(packages, pf, flags);

        device = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent i) {
                String a = i.getAction();
                if (Intent.ACTION_MANAGED_PROFILE_AVAILABLE.equals(a)
                        || Intent.ACTION_MANAGED_PROFILE_UNAVAILABLE.equals(a)) {
                    soon(appsChanged, 1500);
                    return;
                }
                if (Intent.ACTION_BATTERY_CHANGED.equals(a)) {
                    // Sent often; only level and charging state matter.
                    int level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
                    boolean charging = i.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0;
                    if (level == lastBattery && charging == lastCharging) {
                        return;
                    }
                    lastBattery = level;
                    lastCharging = charging;
                }
                soon(statusChanged, 2000);
            }
        };
        IntentFilter df = new IntentFilter();
        df.addAction(Intent.ACTION_BATTERY_CHANGED);
        df.addAction(Intent.ACTION_SCREEN_ON);
        df.addAction(Intent.ACTION_SCREEN_OFF);
        df.addAction(Intent.ACTION_MANAGED_PROFILE_AVAILABLE);
        df.addAction(Intent.ACTION_MANAGED_PROFILE_UNAVAILABLE);
        registerReceiver(device, df, flags);

        network = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onCapabilitiesChanged(Network n, NetworkCapabilities nc) {
                main.post(() -> soon(statusChanged, 2000));
            }

            @Override
            public void onLost(Network n) {
                main.post(() -> soon(statusChanged, 2000));
            }
        };
        getSystemService(ConnectivityManager.class).registerDefaultNetworkCallback(network);
    }

    private void stopWatching() {
        main.removeCallbacks(appsChanged);
        main.removeCallbacks(statusChanged);
        if (packages != null) {
            unregisterReceiver(packages);
            packages = null;
        }
        if (device != null) {
            unregisterReceiver(device);
            device = null;
        }
        if (network != null) {
            getSystemService(ConnectivityManager.class).unregisterNetworkCallback(network);
            network = null;
        }
    }

    // ---- notification ----

    private Notification notification(String text) {
        Intent open = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        Intent stop = new Intent(this, CompanionService.class).setAction(ACTION_STOP);
        return new Notification.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(getString(R.string.app_name))
                .setContentText(text)
                .setOngoing(true)
                .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE))
                .addAction(new Notification.Action.Builder(null, getString(R.string.disconnect),
                        PendingIntent.getService(this, 1, stop, PendingIntent.FLAG_IMMUTABLE)).build())
                .build();
    }

    private void updateNotification(String text) {
        main.post(() -> {
            if (running) {
                getSystemService(NotificationManager.class).notify(NOTIFICATION, notification(text));
            }
        });
    }

    // ---- rfphone.Platform (called by Go on its own goroutines) ----

    @Override
    public void log(String line) {
        Log.i(TAG, line);
        status.log(line);
    }

    @Override
    public void stateChanged(String state, String detail) {
        if (Rfphone.StateStopped.equals(state)) {
            // Always followed by shutdown(), which sets the final state and
            // must not lose a rejection or failure reason.
            return;
        }
        status.set(state, detail);
        String text;
        switch (state) {
            case Rfphone.StateConnected:
                text = getString(R.string.state_connected);
                break;
            case Rfphone.StatePairing:
                text = getString(R.string.state_pairing);
                break;
            case Rfphone.StateRetrying:
                text = getString(R.string.state_retrying);
                break;
            default:
                text = getString(R.string.state_connecting);
                break;
        }
        updateNotification(text);
        if (Rfphone.StateRejected.equals(state)) {
            // The Go session has ended; there is nothing to retry.
            shutdown(detail);
        }
    }

    @Override
    public void pairingSaved(String record) {
        new Prefs(this).setRecord(record);
        log("pairing saved");
    }

    @Override
    public String apps() {
        return PhoneInfo.appsJson(this);
    }

    @Override
    public String status() {
        return PhoneInfo.statusJson(this);
    }

    @Override
    public String audioUnavailable() {
        if (!new Prefs(this).pcAudio()) {
            return "phone sound is turned off in the companion app";
        }
        JSONObject h = hello;
        if (link == null || h == null) {
            return "the privileged server is not running";
        }
        return h.optBoolean("audio") ? "" : h.optString("audioReason");
    }

    @Override
    public void openDisplay(long id, int width, int height, int dpi, String pkg, String cmp, int userID) {
        ServerLink l = link;
        if (l == null) {
            // Answer later: Go must not be re-entered from this call.
            onWorker(() -> {
                Session s = session;
                if (s != null) {
                    s.displayFailed(id, CODE_PERMISSION, "the privileged server is not running");
                }
            });
            return;
        }
        boolean desktop = pkg.isEmpty();
        l.send(op("open", "id", id, "w", width, "h", height, "dpi", dpi, "pkg", pkg, "cmp", cmp,
                "user", desktop ? Process.myUid() / 100000 : userID));
    }

    @Override
    public void resizeDisplay(long id, int width, int height, int dpi) {
        ServerLink l = link;
        if (l != null) {
            l.send(op("resize", "id", id, "w", width, "h", height, "dpi", dpi));
        }
    }

    @Override
    public void closeDisplay(long id) {
        ServerLink l = link;
        if (l != null) {
            l.send(op("close", "id", id));
        }
    }

    @Override
    public void requestKeyFrame(long id) {
        ServerLink l = link;
        if (l != null) {
            l.send(op("keyframe", "id", id));
        }
    }

    @Override
    public void input(long id, String event) {
        ServerLink l = link;
        if (l != null) {
            l.send(op("input", "id", id, "e", event));
        }
    }

    @Override
    public void startAudio() {
        ServerLink l = link;
        if (l != null) {
            l.send(op("audio-start"));
        }
    }

    @Override
    public void stopAudio() {
        ServerLink l = link;
        if (l != null) {
            l.send(op("audio-stop"));
        }
    }

    // ---- ServerLink.Listener (link reader thread) ----

    @Override
    public void onControl(JSONObject m) {
        Session s = session;
        long id = m.optLong("id", -1);
        String op = m.optString("op");
        if ("log".equals(op)) {
            log("[server] " + m.optString("msg"));
            return;
        }
        if (s == null) {
            if ("ready".equals(op)) {
                ServerLink l = link;
                if (l != null) {
                    l.send(op("close", "id", id));
                }
            }
            return;
        }
        switch (op) {
            case "ready":
                s.displayReady(id, m.optInt("display", -1), m.optInt("w"), m.optInt("h"));
                break;
            case "failed":
                s.displayFailed(id, m.optInt("code", 1), m.optString("msg"));
                break;
            case "closed":
                s.displayClosed(id, m.optInt("code"), m.optString("msg"));
                break;
            case "resized":
                s.displayResized(id, m.optInt("w"), m.optInt("h"));
                break;
            case "resize-failed":
                s.displayResizeFailed(id, m.optInt("code", 1));
                break;
            case "audio-failed":
                s.audioFailed(m.optString("msg"));
                break;
            default:
                break;
        }
    }

    @Override
    public void onVideo(long id, long ptsUs, byte[] data) {
        Session s = session;
        if (s != null) {
            s.videoFrame(id, data, ptsUs);
        }
    }

    @Override
    public void onAudio(byte[] data) {
        Session s = session;
        if (s != null) {
            s.audioPacket(data);
        }
    }

    @Override
    public void onLost(String reason) {
        String msg = getString(R.string.error_server_lost, reason);
        log(msg);
        status.set("failed", msg);
        shutdown(msg);
    }

    static JSONObject op(String op, Object... kv) {
        JSONObject o = new JSONObject();
        try {
            o.put("op", op);
            for (int i = 0; i + 1 < kv.length; i += 2) {
                o.put((String) kv[i], kv[i + 1]);
            }
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
        return o;
    }
}
