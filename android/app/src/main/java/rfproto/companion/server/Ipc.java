package rfproto.companion.server;

import java.io.BufferedOutputStream;
import java.io.Closeable;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

import org.json.JSONException;
import org.json.JSONObject;

/**
 * Framing between the app and the privileged server. The server first writes
 * {@link #MAGIC}; after that each frame is a big-endian int32 payload length,
 * one type byte and the payload:
 * CONTROL carries one UTF-8 JSON object, VIDEO carries int64 session id,
 * int64 presentation time in microseconds and one H.264 access unit, and
 * AUDIO carries one Opus packet.
 */
public final class Ipc implements Closeable {
    public static final int MAGIC = 0x52465053; // "RFPS"
    public static final int CONTROL = 1;
    public static final int VIDEO = 2;
    public static final int AUDIO = 3;
    private static final int MAX_FRAME = 16 << 20;

    /** One received frame. */
    public static final class Frame {
        public final int type;
        public final byte[] data;

        Frame(int type, byte[] data) {
            this.type = type;
            this.data = data;
        }

        public JSONObject json() throws IOException {
            try {
                return new JSONObject(new String(data, StandardCharsets.UTF_8));
            } catch (JSONException e) {
                throw new IOException("invalid control frame", e);
            }
        }
    }

    private final DataInputStream in;
    private final DataOutputStream out;
    private final Closeable[] resources;

    public Ipc(InputStream in, OutputStream out, Closeable... resources) {
        this.in = new DataInputStream(in);
        this.out = new DataOutputStream(new BufferedOutputStream(out, 1 << 16));
        this.resources = resources;
    }

    public void writeMagic() throws IOException {
        synchronized (out) {
            out.writeInt(MAGIC);
            out.flush();
        }
    }

    /**
     * Waits for the server's magic, skipping up to maxSkip bytes of anything a
     * su implementation may have printed first.
     */
    public void awaitMagic(int maxSkip) throws IOException {
        int window = 0;
        for (int i = 0; ; i++) {
            int b = in.read();
            if (b < 0) {
                throw new EOFException("the server exited before it started");
            }
            window = (window << 8) | b;
            if (i >= 3 && window == MAGIC) {
                return;
            }
            // The window now holds bytes i-3..i and is not the magic, so at
            // least i-2 bytes precede it.
            if (i - 2 > maxSkip) {
                throw new IOException("the server did not identify itself");
            }
        }
    }

    public Frame read() throws IOException {
        int len = in.readInt();
        if (len < 0 || len > MAX_FRAME) {
            throw new IOException("invalid frame length " + len);
        }
        int type = in.readUnsignedByte();
        byte[] data = new byte[len];
        in.readFully(data);
        return new Frame(type, data);
    }

    public void control(JSONObject msg) throws IOException {
        byte[] b = msg.toString().getBytes(StandardCharsets.UTF_8);
        synchronized (out) {
            out.writeInt(b.length);
            out.writeByte(CONTROL);
            out.write(b);
            out.flush();
        }
    }

    /** Writes one video frame: prefix (may be empty) followed by data. */
    public void video(long id, long ptsUs, byte[] prefix, int prefixLen, byte[] data, int len)
            throws IOException {
        synchronized (out) {
            out.writeInt(16 + prefixLen + len);
            out.writeByte(VIDEO);
            out.writeLong(id);
            out.writeLong(ptsUs);
            out.write(prefix, 0, prefixLen);
            out.write(data, 0, len);
            out.flush();
        }
    }

    public void audio(byte[] data, int len) throws IOException {
        synchronized (out) {
            out.writeInt(len);
            out.writeByte(AUDIO);
            out.write(data, 0, len);
            out.flush();
        }
    }

    @Override
    public void close() {
        for (Closeable c : resources) {
            try {
                c.close();
            } catch (IOException ignored) {
                // Closing is best effort.
            }
        }
    }
}
