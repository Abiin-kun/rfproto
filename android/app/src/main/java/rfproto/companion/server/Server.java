package rfproto.companion.server;

import android.app.ActivityManager;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.pm.PackageManager;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Process;
import android.os.SystemClock;
import android.util.Log;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * The privileged half of the companion app. It runs as shell (Shizuku), system
 * or root in its own app_process, creates virtual displays with encoders,
 * launches apps on them, injects input and captures audio, and talks to the
 * app over {@link Ipc}.
 */
final class Server implements InputInjector.Host {
    static final String TAG = "rfserver";
    static final int VERSION = 1;
    private static final int CODE_GENERIC = 1;
    private static final int CODE_PERMISSION = 145;
    private static final int CODE_NO_APP = 3860;
    /** How long after a launch an empty app display counts as the app having closed. */
    private static final long WATCH_GRACE_MS = 3000;
    private static final long POLL_MS = 1000;

    /** What this process may do. */
    static final class Caps {
        int uid;
        boolean displays;
        String reason = "";
        boolean trusted;
        boolean secure;
        boolean unlocked;
        String audioReason;
    }

    private final Context system;
    private final FakeContext context;
    private final FakeContext shell;
    private final Ipc ipc;
    private final Runnable exit;
    private final Caps caps;
    private final DisplayManager displayManager;
    private final Handler handler;
    private final ExecutorService control = Executors.newSingleThreadExecutor(thread("rf-control"));
    private final ExecutorService input = Executors.newSingleThreadExecutor(thread("rf-input"));
    private final ExecutorService launcher = Executors.newSingleThreadExecutor(thread("rf-launch"));
    private final Map<Long, VirtualScreen> screens = new ConcurrentHashMap<>();
    private final InputInjector injector = new InputInjector(this);
    private final AtomicBoolean closed = new AtomicBoolean();
    private AudioCapture audio; // control thread
    private ClipboardManager clipboard; // input thread
    private boolean tasksBroken; // control thread

    private Server(Context system, InputStream in, OutputStream out, Closeable[] resources, Runnable exit)
            throws ReflectiveOperationException {
        this.system = system;
        int uid = Process.myUid();
        String pkg = FakeContext.packageFor(uid);
        this.context = new FakeContext(system, uid, pkg != null ? pkg : system.getPackageName());
        // Audio capture is attributed to the shell, which holds
        // CAPTURE_AUDIO_OUTPUT on every version; system and root may speak for it.
        this.shell = new FakeContext(system, FakeContext.SHELL_UID, FakeContext.SHELL_PACKAGE);
        this.ipc = new Ipc(in, out, resources);
        this.exit = exit;
        this.caps = probe(uid, pkg);
        this.displayManager = Hidden.displayManager(context);
        HandlerThread t = new HandlerThread("rf-display");
        t.start();
        this.handler = new Handler(t.getLooper());
    }

    /**
     * Threads whose failure is logged instead of reaching app_process's
     * default handler, which would kill the server and every display with it.
     * The executor replaces the thread for its next task.
     */
    private ThreadFactory thread(String name) {
        return r -> {
            Thread t = new Thread(r, name);
            t.setUncaughtExceptionHandler((th, e) -> {
                Log.e(TAG, name + " failed", e);
                log("internal error on " + name + ": " + e);
            });
            return t;
        };
    }

    /** Creates a server on a connection; call {@link #start()} to run it. */
    static Server create(InputStream in, OutputStream out, Runnable exit, Closeable... resources)
            throws ReflectiveOperationException {
        return new Server(Hidden.systemContext(), in, out, resources, exit);
    }

    private Caps probe(int uid, String pkg) {
        Caps c = new Caps();
        c.uid = uid;
        int sdk = Build.VERSION.SDK_INT;
        if (pkg == null) {
            c.reason = "the server runs as uid " + uid + "; it must run as shell, system or root";
        } else if (uid == FakeContext.ROOT_UID && sdk < 34) {
            // Before Android 14 the display service requires a package of the
            // caller's uid, and uid 0 has none.
            c.reason = "on Android " + Build.VERSION.RELEASE + " root must run the server as the"
                    + " system user (su 1000); use root mode, not Shizuku started as root";
        } else {
            c.displays = true;
        }
        boolean system = uid == FakeContext.SYSTEM_UID;
        c.trusted = system || granted(uid, "android.permission.ADD_TRUSTED_DISPLAY");
        c.secure = system || granted(uid, "android.permission.CAPTURE_SECURE_VIDEO_OUTPUT");
        c.unlocked = sdk >= 33 && (system || granted(uid, "android.permission.ADD_ALWAYS_UNLOCKED_DISPLAY"));
        c.audioReason = AudioCapture.unavailableReason();
        return c;
    }

    private boolean granted(int uid, String permission) {
        try {
            return system.checkPermission(permission, Process.myPid(), uid)
                    == PackageManager.PERMISSION_GRANTED;
        } catch (RuntimeException e) {
            return false;
        }
    }

    Caps caps() {
        return caps;
    }

    Ipc ipc() {
        return ipc;
    }

    Context systemContext() {
        return system;
    }

    Context context() {
        return context;
    }

    DisplayManager displayManager() {
        return displayManager;
    }

    Handler handler() {
        return handler;
    }

    /** Announces this server and starts reading requests on a new thread. */
    void start() throws IOException {
        ipc.writeMagic();
        JSONObject hello = msg("hello");
        try {
            hello.put("version", VERSION)
                    .put("uid", caps.uid)
                    .put("sdk", Build.VERSION.SDK_INT)
                    .put("displays", caps.displays)
                    .put("reason", caps.reason)
                    .put("trusted", caps.trusted)
                    .put("secure", caps.secure)
                    .put("unlocked", caps.unlocked)
                    .put("audio", caps.audioReason == null)
                    .put("audioReason", caps.audioReason == null ? "" : caps.audioReason);
        } catch (JSONException e) {
            throw new IOException(e);
        }
        ipc.control(hello);
        Log.i(TAG, "started: " + hello);
        new Thread(this::readLoop, "rf-reader").start();
        handler.postDelayed(this::schedulePoll, POLL_MS);
    }

    private void readLoop() {
        try {
            for (;;) {
                Ipc.Frame f = ipc.read();
                if (f.type == Ipc.CONTROL) {
                    dispatch(f.json());
                }
            }
        } catch (IOException e) {
            Log.i(TAG, "connection closed: " + e);
        } catch (RuntimeException e) {
            Log.e(TAG, "reader failed", e);
        }
        shutdown();
    }

    /**
     * Hands one request to the thread that handles it. The reader never
     * writes to the app itself, so the app's requests are always drained even
     * while the app is slow to read video.
     */
    private void dispatch(JSONObject m) {
        long id = m.optLong("id", -1);
        switch (m.optString("op")) {
            case "open":
                control.execute(() -> open(m));
                break;
            case "resize":
                control.execute(() -> resize(id, m.optInt("w"), m.optInt("h"), m.optInt("dpi", 160)));
                break;
            case "close":
                control.execute(() -> close(id));
                break;
            case "keyframe":
                control.execute(() -> {
                    VirtualScreen s = screens.get(id);
                    if (s != null) {
                        s.requestKeyFrame();
                    }
                });
                break;
            case "input": {
                VirtualScreen s = screens.get(id);
                if (s == null) {
                    break;
                }
                int displayId = s.displayId;
                boolean desktop = s.desktop;
                String event = m.optString("e");
                input.execute(() -> {
                    try {
                        injector.inject(displayId, desktop, new JSONObject(event));
                    } catch (JSONException e) {
                        log("invalid input event");
                    }
                });
                break;
            }
            case "launch":
                control.execute(() -> launchFromDesktop(m.optInt("display", -1), m.optString("cmp"),
                        m.optInt("user", -1)));
                break;
            case "audio-start":
                control.execute(this::startAudio);
                break;
            case "audio-stop":
                control.execute(this::stopAudio);
                break;
            default: {
                String op = m.optString("op");
                control.execute(() -> log("unknown request " + op));
                break;
            }
        }
    }

    // ---- displays (control thread) ----

    private void open(JSONObject m) {
        long id = m.optLong("id", -1);
        int w = m.optInt("w");
        int h = m.optInt("h");
        int dpi = m.optInt("dpi", 160);
        String pkg = m.optString("pkg");
        String cmp = m.optString("cmp");
        int user = m.optInt("user", -1);
        boolean desktop = pkg.isEmpty();
        String component = desktop ? Launcher.DESKTOP : cmp;
        if (!caps.displays) {
            failed(id, CODE_PERMISSION, caps.reason);
            return;
        }
        if (id < 0 || w < 160 || h < 160 || w > 4096 || h > 4096 || dpi < 72 || dpi > 1000
                || user < 0 || !Launcher.validComponent(component)) {
            failed(id, CODE_GENERIC, "invalid display request");
            return;
        }
        if (screens.containsKey(id)) {
            failed(id, CODE_GENERIC, "display " + id + " is already open");
            return;
        }
        VirtualScreen s;
        try {
            s = VirtualScreen.open(this, id, w, h, dpi, desktop);
        } catch (VirtualScreen.ScreenException e) {
            log("display for " + (desktop ? "desktop" : cmp) + " failed: " + e.getMessage());
            failed(id, e.code, e.getMessage());
            return;
        }
        s.user = user;
        screens.put(id, s);
        send(msg("ready"), "id", id, "display", s.displayId, "w", s.width, "h", s.height);
        int displayId = s.displayId;
        launcher.execute(() -> {
            String err = Launcher.start(displayId, user, component, desktop);
            control.execute(() -> launched(s, err));
        });
    }

    private void launched(VirtualScreen s, String err) {
        if (screens.get(s.id) != s) {
            return;
        }
        if (err != null) {
            log("launching on display " + s.displayId + " failed: " + err);
            end(s, CODE_NO_APP, err);
            return;
        }
        if (!s.desktop) {
            s.watchFrom = SystemClock.uptimeMillis() + WATCH_GRACE_MS;
        }
    }

    private void resize(long id, int w, int h, int dpi) {
        VirtualScreen s = screens.get(id);
        if (s == null || w < 160 || h < 160 || w > 4096 || h > 4096) {
            sendResizeFailed(id, CODE_GENERIC);
            return;
        }
        try {
            int[] size = s.resize(w, h, dpi);
            send(msg("resized"), "id", id, "w", size[0], "h", size[1]);
        } catch (VirtualScreen.ScreenException e) {
            log("resizing display " + s.displayId + " failed: " + e.getMessage());
            sendResizeFailed(id, e.code);
        }
    }

    private void sendResizeFailed(long id, int code) {
        send(msg("resize-failed"), "id", id, "code", code);
    }

    /** Closes at the app's request; no answer. */
    private void close(long id) {
        VirtualScreen s = screens.remove(id);
        if (s != null) {
            release(s);
        }
    }

    /** Ends a display from this side and tells the app. Any thread. */
    void screenEnded(long id, int code, String message) {
        control.execute(() -> {
            VirtualScreen s = screens.get(id);
            if (s != null) {
                end(s, code, message);
            }
        });
    }

    private void end(VirtualScreen s, int code, String message) {
        if (screens.remove(s.id, s)) {
            release(s);
            send(msg("closed"), "id", s.id, "code", code, "msg", message);
        }
    }

    private void release(VirtualScreen s) {
        int displayId = s.displayId;
        s.release();
        input.execute(() -> injector.forget(displayId));
    }

    private void failed(long id, int code, String message) {
        send(msg("failed"), "id", id, "code", code, "msg", message);
    }

    private void schedulePoll() {
        if (closed.get()) {
            return;
        }
        control.execute(this::pollTasks);
        handler.postDelayed(this::schedulePoll, POLL_MS);
    }

    /** Ends app displays whose app has gone (closed, or moved to another display). */
    @SuppressWarnings("deprecation")
    private void pollTasks() {
        long now = SystemClock.uptimeMillis();
        List<VirtualScreen> watched = new ArrayList<>();
        for (VirtualScreen s : screens.values()) {
            if (!s.desktop && s.watchFrom > 0 && now >= s.watchFrom) {
                watched.add(s);
            }
        }
        if (watched.isEmpty() || tasksBroken) {
            return;
        }
        Set<Integer> busy = new HashSet<>();
        try {
            ActivityManager am = system.getSystemService(ActivityManager.class);
            for (ActivityManager.RunningTaskInfo t : am.getRunningTasks(100)) {
                busy.add(Hidden.taskDisplayId(t));
            }
        } catch (RuntimeException e) {
            tasksBroken = true;
            log("cannot list tasks (" + e + "); closed apps will leave their window open");
            return;
        }
        for (VirtualScreen s : watched) {
            if (busy.contains(s.displayId)) {
                s.misses = 0;
            } else if (++s.misses >= 2) {
                log("the app on display " + s.displayId + " closed");
                end(s, 0, "");
            }
        }
    }

    // ---- launches from the desktop (control thread) ----

    private void launchFromDesktop(int displayId, String component, int user) {
        boolean ours = false;
        for (VirtualScreen s : screens.values()) {
            ours |= s.displayId == displayId;
        }
        if (!ours) {
            log("launch refused: display " + displayId + " is not one of ours");
            return;
        }
        launcher.execute(() -> {
            String err = Launcher.start(displayId, user, component, false);
            if (err != null) {
                log("launching " + component + " failed: " + err);
            }
        });
    }

    @Override
    public void desktopHome(int displayId) {
        for (VirtualScreen s : screens.values()) {
            if (s.desktop && s.displayId == displayId) {
                int user = s.user;
                launcher.execute(() -> Launcher.start(displayId, user, Launcher.DESKTOP, true));
            }
        }
    }

    // ---- audio (control thread) ----

    private void startAudio() {
        if (audio != null) {
            return;
        }
        if (caps.audioReason != null) {
            send(msg("audio-failed"), "msg", caps.audioReason);
            return;
        }
        AudioCapture a = new AudioCapture(shell, new AudioCapture.Sink() {
            @Override
            public void packet(byte[] data, int len) throws IOException {
                ipc.audio(data, len);
            }

            @Override
            public void failed(String message) {
                control.execute(() -> {
                    audio = null;
                    log(message);
                    send(msg("audio-failed"), "msg", message);
                });
            }
        });
        audio = a;
        a.start();
    }

    private void stopAudio() {
        if (audio != null) {
            audio.stop();
            audio = null;
        }
    }

    // ---- input host ----

    @Override
    public ClipboardManager clipboard() {
        if (clipboard == null) {
            try {
                clipboard = Hidden.clipboardManager(context, handler);
            } catch (ReflectiveOperationException e) {
                log("clipboard unavailable: " + e);
            }
        }
        return clipboard;
    }

    // ---- messages ----

    private static JSONObject msg(String op) {
        JSONObject o = new JSONObject();
        try {
            o.put("op", op);
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
        return o;
    }

    private void send(JSONObject o, Object... kv) {
        try {
            for (int i = 0; i + 1 < kv.length; i += 2) {
                o.put((String) kv[i], kv[i + 1]);
            }
            ipc.control(o);
        } catch (JSONException | IOException e) {
            Log.w(TAG, "could not send " + o.optString("op") + ": " + e);
        }
    }

    @Override
    public void log(String line) {
        Log.i(TAG, line);
        if (!closed.get()) {
            send(msg("log"), "msg", line);
        }
    }

    /** Releases everything and ends the process. */
    void shutdown() {
        if (!closed.compareAndSet(false, true)) {
            return;
        }
        try {
            control.submit(() -> {
                for (VirtualScreen s : screens.values()) {
                    s.release();
                }
                screens.clear();
                stopAudio();
            }).get(3, TimeUnit.SECONDS);
        } catch (Exception e) {
            Log.w(TAG, "cleanup incomplete: " + e);
        }
        ipc.close();
        exit.run();
    }
}
