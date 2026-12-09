package rfproto.companion;

import android.content.ComponentName;
import android.content.Context;
import android.content.ServiceConnection;
import android.content.pm.PackageManager;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.os.RemoteException;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.util.Log;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.Closeable;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;

import rfproto.companion.server.Ipc;
import rfproto.companion.server.ServerMain;
import rfproto.companion.server.ShizukuServer;
import rikka.shizuku.Shizuku;

/** The app's connection to the privileged server (server/Server.java). */
final class ServerLink {
    private static final String TAG = "rfproto";
    /** Long enough for the user to answer a root prompt. */
    private static final long ROOT_START_SECONDS = 60;
    private static final long SHIZUKU_START_SECONDS = 20;

    interface Listener {
        void onControl(JSONObject msg);

        void onVideo(long id, long ptsUs, byte[] data);

        void onAudio(byte[] data);

        /** The connection ended without {@link #close()}. */
        void onLost(String reason);
    }

    private final Ipc ipc;
    private final Runnable cleanup;
    private final AtomicBoolean closed = new AtomicBoolean();
    private JSONObject hello;
    private Listener listener;

    private ServerLink(Ipc ipc, Runnable cleanup) {
        this.ipc = ipc;
        this.cleanup = cleanup;
    }

    JSONObject hello() {
        return hello;
    }

    /** Reads the magic and hello within the time limit, else cleans up. */
    private void handshake(long seconds) throws IOException {
        FutureTask<JSONObject> task = new FutureTask<>(() -> {
            ipc.awaitMagic(64 << 10);
            Ipc.Frame f = ipc.read();
            JSONObject m = f.json();
            if (f.type != Ipc.CONTROL || !"hello".equals(m.optString("op"))) {
                throw new IOException("the server did not say hello");
            }
            return m;
        });
        new Thread(task, "rf-handshake").start();
        try {
            hello = task.get(seconds, TimeUnit.SECONDS);
        } catch (TimeoutException e) {
            close();
            throw new IOException("the server did not start within " + seconds + " seconds");
        } catch (ExecutionException e) {
            close();
            Throwable c = e.getCause();
            throw new IOException(c != null ? c.getMessage() : e.getMessage(), c);
        } catch (InterruptedException e) {
            close();
            Thread.currentThread().interrupt();
            throw new IOException("interrupted");
        }
    }

    /** Starts delivering frames to listener on a new thread. */
    void listen(Listener l) {
        listener = l;
        new Thread(this::readLoop, "rf-link").start();
    }

    private void readLoop() {
        String reason;
        try {
            for (;;) {
                Ipc.Frame f = ipc.read();
                switch (f.type) {
                    case Ipc.CONTROL:
                        listener.onControl(f.json());
                        break;
                    case Ipc.VIDEO: {
                        if (f.data.length < 16) {
                            throw new IOException("short video frame");
                        }
                        ByteBuffer b = ByteBuffer.wrap(f.data);
                        long id = b.getLong();
                        long pts = b.getLong();
                        listener.onVideo(id, pts, Arrays.copyOfRange(f.data, 16, f.data.length));
                        break;
                    }
                    case Ipc.AUDIO:
                        listener.onAudio(f.data);
                        break;
                    default:
                        break;
                }
            }
        } catch (IOException e) {
            reason = e.getMessage() != null ? e.getMessage() : e.toString();
        } catch (RuntimeException e) {
            Log.e(TAG, "link reader failed", e);
            reason = e.toString();
        }
        if (closeOnce()) {
            listener.onLost(reason);
        }
    }

    /** Sends one request; a failure shows up as onLost from the reader. */
    void send(JSONObject msg) {
        try {
            ipc.control(msg);
        } catch (IOException e) {
            Log.w(TAG, "send failed: " + e);
        }
    }

    void close() {
        closeOnce();
    }

    /** Closes the link; true only for the call that actually closed it. */
    private boolean closeOnce() {
        if (!closed.compareAndSet(false, true)) {
            return false;
        }
        ipc.close();
        cleanup.run();
        return true;
    }

    // ---- root ----

    /** Starts the server with su, as the system user if su allows, else as root. */
    static ServerLink startRoot(Context context, Consumer<String> log) throws IOException {
        String apk = context.getApplicationInfo().sourceDir;
        if (apk == null || apk.contains("'")) {
            throw new IOException("unexpected APK path " + apk);
        }
        String cmd = "CLASSPATH='" + apk + "' exec /system/bin/app_process /system/bin"
                + " --nice-name=rfproto-server " + ServerMain.class.getName();
        IOException first;
        try {
            // uid 1000 may create secure displays on every Android version;
            // uid 0 only from Android 14 on.
            return root(new String[] {"su", "1000", "-c", cmd}, log);
        } catch (IOException e) {
            first = e;
            log.accept("su 1000 failed (" + e.getMessage() + "); trying su as root");
        }
        try {
            return root(new String[] {"su", "-c", cmd}, log);
        } catch (IOException e) {
            throw new IOException("root is not available: " + first.getMessage() + "; "
                    + e.getMessage(), e);
        }
    }

    private static ServerLink root(String[] argv, Consumer<String> log) throws IOException {
        Process p = new ProcessBuilder(argv).start();
        Thread errors = new Thread(() -> {
            try (BufferedReader r = new BufferedReader(
                    new InputStreamReader(p.getErrorStream(), StandardCharsets.UTF_8))) {
                String line;
                int n = 0;
                while ((line = r.readLine()) != null) {
                    if (n++ < 200) {
                        log.accept("[server stderr] " + line);
                    }
                }
            } catch (IOException ignored) {
                // The process ended.
            }
        }, "rf-stderr");
        errors.start();
        Closeable stop = p::destroy;
        ServerLink link = new ServerLink(new Ipc(p.getInputStream(), p.getOutputStream(), stop),
                p::destroy);
        link.handshake(ROOT_START_SECONDS);
        return link;
    }

    // ---- Shizuku ----

    static Shizuku.UserServiceArgs shizukuArgs(Context context) {
        return new Shizuku.UserServiceArgs(
                new ComponentName(context.getPackageName(), ShizukuServer.class.getName()))
                .daemon(false)
                .processNameSuffix("server")
                .tag("rfproto-server")
                .version(BuildConfig.VERSION_CODE);
    }

    /** Whether Shizuku runs and this app may use it; else why not. */
    static String shizukuProblem() {
        try {
            if (!Shizuku.pingBinder()) {
                return "Shizuku is not running. Start it in the Shizuku app first.";
            }
            if (Shizuku.isPreV11()) {
                return "This Shizuku version is too old; update Shizuku.";
            }
            if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
                return "Shizuku has not allowed this app yet.";
            }
            return null;
        } catch (RuntimeException e) {
            return "Shizuku is not available: " + e.getMessage();
        }
    }

    /** Binds the Shizuku user service and starts the server in it. Not on the main thread. */
    static ServerLink startShizuku(Context context) throws IOException {
        String problem = shizukuProblem();
        if (problem != null) {
            throw new IOException(problem);
        }
        Shizuku.UserServiceArgs args = shizukuArgs(context);
        IOException last = null;
        for (int attempt = 0; attempt < 2; attempt++) {
            AtomicReference<IBinder> binder = new AtomicReference<>();
            CountDownLatch bound = new CountDownLatch(1);
            AtomicReference<ServerLink> owner = new AtomicReference<>();
            ServiceConnection conn = new ServiceConnection() {
                @Override
                public void onServiceConnected(ComponentName name, IBinder service) {
                    binder.set(service);
                    bound.countDown();
                }

                @Override
                public void onServiceDisconnected(ComponentName name) {
                    ServerLink l = owner.get();
                    if (l != null) {
                        // The server process died; ending the socket reports it.
                        l.ipc.close();
                    }
                }
            };
            Handler main = new Handler(Looper.getMainLooper());
            Runnable unbind = () -> main.post(() -> {
                try {
                    Shizuku.unbindUserService(args, conn, true);
                } catch (RuntimeException e) {
                    Log.w(TAG, "unbind failed: " + e);
                }
            });
            main.post(() -> {
                try {
                    Shizuku.bindUserService(args, conn);
                } catch (RuntimeException e) {
                    Log.w(TAG, "bind failed: " + e);
                }
            });
            try {
                if (!bound.await(SHIZUKU_START_SECONDS, TimeUnit.SECONDS)) {
                    unbind.run();
                    throw new IOException("Shizuku did not start the server");
                }
            } catch (InterruptedException e) {
                unbind.run();
                Thread.currentThread().interrupt();
                throw new IOException("interrupted");
            }
            ParcelFileDescriptor[] pair = ParcelFileDescriptor.createSocketPair();
            ParcelFileDescriptor ours = pair[0];
            try {
                rfproto.companion.IRfServer.Stub.asInterface(binder.get()).start(pair[1]);
            } catch (RemoteException | RuntimeException e) {
                closeQuietly(ours);
                closeQuietly(pair[1]);
                unbind.run();
                // A server left over from an earlier run refuses a second start;
                // removing it above and binding again starts a fresh one.
                last = new IOException("the Shizuku server did not start: " + e.getMessage(), e);
                continue;
            }
            closeQuietly(pair[1]);
            Closeable socket = () -> {
                try {
                    Os.shutdown(ours.getFileDescriptor(), OsConstants.SHUT_RDWR);
                } catch (ErrnoException ignored) {
                    // Already shut down.
                }
                ours.close();
            };
            ServerLink link = new ServerLink(new Ipc(new FileInputStream(ours.getFileDescriptor()),
                    new FileOutputStream(ours.getFileDescriptor()), socket), unbind);
            owner.set(link);
            link.handshake(SHIZUKU_START_SECONDS);
            return link;
        }
        throw last;
    }

    private static void closeQuietly(Closeable c) {
        try {
            c.close();
        } catch (IOException ignored) {
            // Best effort.
        }
    }
}
