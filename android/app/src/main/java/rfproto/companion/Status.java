package rfproto.companion;

import android.os.Handler;
import android.os.Looper;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

/** Connection state and recent log lines, shared by the service and the UI. */
final class Status {
    static final Status INSTANCE = new Status();
    private static final int MAX_LINES = 300;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final List<Runnable> listeners = new ArrayList<>(); // main thread
    private final ArrayDeque<String> lines = new ArrayDeque<>();
    private String state = "idle";
    private String detail = "";

    synchronized String state() {
        return state;
    }

    synchronized String detail() {
        return detail;
    }

    synchronized String log() {
        return String.join("\n", lines);
    }

    void set(String state, String detail) {
        synchronized (this) {
            this.state = state;
            this.detail = detail == null ? "" : detail;
        }
        changed();
    }

    void log(String line) {
        synchronized (this) {
            lines.addLast(line);
            while (lines.size() > MAX_LINES) {
                lines.removeFirst();
            }
        }
        changed();
    }

    /** Main thread only. */
    void listen(Runnable r) {
        listeners.add(r);
    }

    /** Main thread only. */
    void unlisten(Runnable r) {
        listeners.remove(r);
    }

    private void changed() {
        main.post(() -> {
            for (Runnable r : new ArrayList<>(listeners)) {
                r.run();
            }
        });
    }
}
