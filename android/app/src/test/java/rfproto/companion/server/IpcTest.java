package rfproto.companion.server;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;

import org.json.JSONObject;
import org.junit.Test;

public class IpcTest {
    private static final byte[] MAGIC = ByteBuffer.allocate(4).putInt(Ipc.MAGIC).array();

    private static Ipc reader(byte[] bytes) {
        return new Ipc(new ByteArrayInputStream(bytes), new ByteArrayOutputStream());
    }

    private static byte[] concat(byte[]... parts) {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        for (byte[] p : parts) {
            b.write(p, 0, p.length);
        }
        return b.toByteArray();
    }

    private static byte[] junk(int n) {
        byte[] b = new byte[n];
        for (int i = 0; i < n; i++) {
            b[i] = (byte) ('a' + i % 26);
        }
        return b;
    }

    @Test
    public void magicIsAscii() {
        assertEquals("RFPS", new String(MAGIC, StandardCharsets.US_ASCII));
    }

    @Test
    public void writeMagicThenAwait() throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        new Ipc(new ByteArrayInputStream(new byte[0]), out).writeMagic();
        assertArrayEquals(MAGIC, out.toByteArray());
        reader(out.toByteArray()).awaitMagic(0);
    }

    @Test
    public void awaitMagicSkipsUpToMaxSkip() throws IOException {
        for (int skip = 0; skip <= 8; skip++) {
            reader(concat(junk(skip), MAGIC)).awaitMagic(8);
        }
    }

    @Test
    public void awaitMagicRejectsMoreThanMaxSkip() {
        IOException e = assertThrows(IOException.class,
                () -> reader(concat(junk(9), MAGIC)).awaitMagic(8));
        assertTrue(e.getMessage(), e.getMessage().contains("identify"));
    }

    @Test
    public void awaitMagicGivesUpWithoutReadingEverything() throws IOException {
        ByteArrayInputStream in = new ByteArrayInputStream(junk(1000));
        Ipc ipc = new Ipc(in, new ByteArrayOutputStream());
        assertThrows(IOException.class, () -> ipc.awaitMagic(10));
        assertTrue(in.available() > 900);
    }

    @Test
    public void awaitMagicHandlesPartialMagicInJunk() throws IOException {
        // "RFP" then junk, then "RRFPS": a false start must not hide the real one.
        byte[] in = concat("xRFPyRR".getBytes(StandardCharsets.US_ASCII), MAGIC,
                new byte[]{0, 0, 0, 2, Ipc.AUDIO, 7, 8});
        Ipc ipc = reader(in);
        ipc.awaitMagic(64);
        Ipc.Frame f = ipc.read();
        assertEquals(Ipc.AUDIO, f.type);
        assertArrayEquals(new byte[]{7, 8}, f.data);
    }

    @Test
    public void awaitMagicReportsEarlyExit() {
        assertThrows(EOFException.class, () -> reader("su: denied".getBytes(StandardCharsets.US_ASCII))
                .awaitMagic(64));
    }

    @Test
    public void framesRoundTrip() throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        Ipc w = new Ipc(new ByteArrayInputStream(new byte[0]), out);
        w.control(new JSONObject().put("op", "open").put("id", 1L << 40).put("name", "é✓"));
        byte[] prefix = {0, 0, 0, 1, 0x67, 9, 9};
        byte[] data = {0, 0, 0, 1, 0x65, 1, 2, 3};
        w.video(1L << 40, 123456789L, prefix, prefix.length, data, data.length);
        w.video(5, 6, prefix, 0, data, 5);
        w.audio(new byte[]{1, 2, 3, 4}, 3);

        Ipc r = reader(out.toByteArray());
        Ipc.Frame c = r.read();
        assertEquals(Ipc.CONTROL, c.type);
        JSONObject msg = c.json();
        assertEquals("open", msg.getString("op"));
        assertEquals(1L << 40, msg.getLong("id"));
        assertEquals("é✓", msg.getString("name"));

        Ipc.Frame v = r.read();
        assertEquals(Ipc.VIDEO, v.type);
        ByteBuffer vb = ByteBuffer.wrap(v.data);
        assertEquals(1L << 40, vb.getLong());
        assertEquals(123456789L, vb.getLong());
        byte[] payload = new byte[vb.remaining()];
        vb.get(payload);
        assertArrayEquals(concat(prefix, data), payload);

        Ipc.Frame v2 = r.read();
        ByteBuffer vb2 = ByteBuffer.wrap(v2.data);
        assertEquals(5, vb2.getLong());
        assertEquals(6, vb2.getLong());
        assertEquals(5, vb2.remaining());

        Ipc.Frame a = r.read();
        assertEquals(Ipc.AUDIO, a.type);
        assertArrayEquals(new byte[]{1, 2, 3}, a.data);

        assertThrows(EOFException.class, r::read);
    }

    @Test
    public void wireFormatIsBigEndianLengthTypePayload() throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        new Ipc(new ByteArrayInputStream(new byte[0]), out).audio(new byte[]{9, 8}, 2);
        DataInputStream in = new DataInputStream(new ByteArrayInputStream(out.toByteArray()));
        assertEquals(2, in.readInt());
        assertEquals(Ipc.AUDIO, in.readUnsignedByte());
        assertEquals(9, in.readByte());
        assertEquals(8, in.readByte());
        assertEquals(-1, in.read());
    }

    @Test
    public void rejectsBadLengths() {
        assertThrows(IOException.class, () -> reader(new byte[]{(byte) 0xff, 0, 0, 0, 1}).read());
        assertThrows(IOException.class, () -> reader(new byte[]{2, 0, 0, 0, 1}).read());
    }

    @Test
    public void truncatedFrameIsAnError() {
        assertThrows(EOFException.class, () -> reader(new byte[]{0, 0, 0, 4, 1, '{', '}'}).read());
    }

    @Test
    public void invalidJsonIsAnIoError() throws IOException {
        Ipc.Frame f = reader(new byte[]{0, 0, 0, 2, 1, '{', '['}).read();
        assertThrows(IOException.class, f::json);
    }

    @Test
    public void closeClosesEveryResourceEvenIfOneFails() {
        int[] closed = new int[1];
        Closeable bad = () -> {
            closed[0]++;
            throw new IOException("boom");
        };
        Closeable good = () -> closed[0]++;
        InputStream in = new ByteArrayInputStream(new byte[0]);
        new Ipc(in, new ByteArrayOutputStream(), bad, good).close();
        assertEquals(2, closed[0]);
    }
}
