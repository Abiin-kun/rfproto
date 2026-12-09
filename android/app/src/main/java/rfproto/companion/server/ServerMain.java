package rfproto.companion.server;

import android.os.Looper;

import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;

/**
 * Entry point for root mode:
 * {@code su 1000 -c "CLASSPATH=<apk> app_process /system/bin rfproto.companion.server.ServerMain"}.
 * The app talks to it over stdin and stdout.
 */
public final class ServerMain {
    private ServerMain() {
    }

    @SuppressWarnings("deprecation") // app_process has no main Looper of its own
    public static void main(String[] args) {
        FileOutputStream out = new FileOutputStream(FileDescriptor.out);
        // Stray prints must not corrupt the protocol on stdout.
        System.setOut(System.err);
        Looper.prepareMainLooper();
        try {
            Server server = Server.create(new FileInputStream(FileDescriptor.in), out,
                    () -> System.exit(0));
            server.start();
        } catch (Throwable t) {
            System.err.println("rfproto server failed to start: " + t);
            t.printStackTrace();
            System.exit(1);
        }
        Looper.loop();
    }
}
