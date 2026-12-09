package rfproto.companion.server;

import android.os.ParcelFileDescriptor;
import android.os.RemoteException;

import java.io.FileInputStream;
import java.io.FileOutputStream;

import rfproto.companion.IRfServer;

/**
 * Entry point for Shizuku mode. Shizuku runs this user service as shell (or
 * root) in its own app_process, then the app calls {@link #start} once with
 * one end of a socket pair.
 */
public class ShizukuServer extends IRfServer.Stub {
    private Server server;

    public ShizukuServer() {
    }

    @Override
    public synchronized void start(ParcelFileDescriptor socket) throws RemoteException {
        if (server != null) {
            throw new IllegalStateException("the server is already running");
        }
        try {
            // The duplicate keeps the descriptor open after the binder call;
            // the server closes it when the connection ends.
            ParcelFileDescriptor fd = socket.dup();
            socket.close();
            server = Server.create(new FileInputStream(fd.getFileDescriptor()),
                    new FileOutputStream(fd.getFileDescriptor()), () -> System.exit(0), fd);
            server.start();
        } catch (Exception e) {
            server = null;
            throw new IllegalStateException("the server failed to start: " + e, e);
        }
    }

    @Override
    public void destroy() {
        System.exit(0);
    }
}
