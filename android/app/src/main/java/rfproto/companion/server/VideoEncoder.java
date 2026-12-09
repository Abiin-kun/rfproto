package rfproto.companion.server;

import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.media.MediaFormat;
import android.os.Bundle;
import android.view.Surface;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.List;

/** One H.264 encoder fed by a Surface, draining Annex B access units on its own thread. */
final class VideoEncoder {
    static final String AVC = MediaFormat.MIMETYPE_VIDEO_AVC;
    private static final int MIN_SIDE = 160;
    private static final int FPS = 60;

    interface Sink {
        /** One access unit; prefix (SPS/PPS, possibly empty) goes before data. */
        void frame(byte[] prefix, int prefixLen, byte[] data, int len, long ptsUs) throws IOException;

        /** The encoder stopped working. */
        void failed(String message);
    }

    /** An encoder and the size it accepted. */
    static final class Choice {
        final String codec;
        final int width;
        final int height;

        Choice(String codec, int width, int height) {
            this.codec = codec;
            this.width = width;
            this.height = height;
        }
    }

    /** H.264 encoders, hardware ones first. */
    static List<MediaCodecInfo> encoders() {
        List<MediaCodecInfo> hw = new ArrayList<>();
        List<MediaCodecInfo> sw = new ArrayList<>();
        for (MediaCodecInfo info : new MediaCodecList(MediaCodecList.REGULAR_CODECS).getCodecInfos()) {
            if (!info.isEncoder() || info.isAlias()) {
                continue;
            }
            for (String type : info.getSupportedTypes()) {
                if (type.equalsIgnoreCase(AVC)) {
                    (info.isHardwareAccelerated() ? hw : sw).add(info);
                    break;
                }
            }
        }
        hw.addAll(sw);
        return hw;
    }

    /**
     * The largest size not above width x height, with the same aspect ratio,
     * that the encoder supports; null if there is none of at least 160x160.
     */
    static int[] fit(MediaCodecInfo info, int width, int height) {
        MediaCodecInfo.VideoCapabilities caps =
                info.getCapabilitiesForType(AVC).getVideoCapabilities();
        if (caps == null) {
            return null;
        }
        int wa = Math.max(2, caps.getWidthAlignment());
        int ha = Math.max(2, caps.getHeightAlignment());
        for (int step = 0; step < 20; step++) {
            double scale = 1.0 - step * 0.05;
            int w = (int) (width * scale) / wa * wa;
            int h = (int) (height * scale) / ha * ha;
            if (w < MIN_SIDE || h < MIN_SIDE) {
                return null;
            }
            if (caps.isSizeSupported(w, h)) {
                return new int[] {w, h};
            }
        }
        return null;
    }

    /** Picks the first encoder that accepts some size close to width x height. */
    static Choice choose(int width, int height) {
        for (MediaCodecInfo info : encoders()) {
            int[] size = fit(info, width, height);
            if (size != null) {
                return new Choice(info.getName(), size[0], size[1]);
            }
        }
        return null;
    }

    final int width;
    final int height;
    final Surface surface;
    private final MediaCodec codec;
    private final Sink sink;
    private final Thread drain;
    private volatile boolean running = true;
    private byte[] config = new byte[0];
    private byte[] scratch = new byte[1 << 16];

    private VideoEncoder(MediaCodec codec, Surface surface, int width, int height, Sink sink) {
        this.codec = codec;
        this.surface = surface;
        this.width = width;
        this.height = height;
        this.sink = sink;
        this.drain = new Thread(this::drainLoop, "rf-video-" + width + "x" + height);
    }

    /** Configures and starts codecName at exactly width x height. */
    static VideoEncoder start(String codecName, int width, int height, Sink sink) throws IOException {
        IOException last = null;
        // The second attempt drops the optional keys some encoders reject.
        for (int attempt = 0; attempt < 2; attempt++) {
            MediaCodec codec = MediaCodec.createByCodecName(codecName);
            try {
                codec.configure(format(codec, width, height, attempt == 0), null, null,
                        MediaCodec.CONFIGURE_FLAG_ENCODE);
                Surface surface = codec.createInputSurface();
                codec.start();
                VideoEncoder e = new VideoEncoder(codec, surface, width, height, sink);
                e.drain.start();
                return e;
            } catch (RuntimeException e) {
                codec.release();
                last = new IOException(codecName + " rejected " + width + "x" + height + ": " + e, e);
            }
        }
        throw last;
    }

    private static MediaFormat format(MediaCodec codec, int width, int height, boolean optional) {
        MediaFormat f = MediaFormat.createVideoFormat(AVC, width, height);
        MediaCodecInfo.CodecCapabilities caps = codec.getCodecInfo().getCapabilitiesForType(AVC);
        // About 8 Mbit/s at 1920x1080, at least 2 Mbit/s, at most what the encoder allows.
        int bitrate = Math.max(width * height * 4, 2_000_000);
        if (caps.getVideoCapabilities() != null) {
            bitrate = Math.min(bitrate, caps.getVideoCapabilities().getBitrateRange().getUpper());
        }
        f.setInteger(MediaFormat.KEY_COLOR_FORMAT,
                MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        f.setInteger(MediaFormat.KEY_BIT_RATE, bitrate);
        f.setInteger(MediaFormat.KEY_FRAME_RATE, FPS);
        f.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 10);
        // Keep frames coming while the screen is static, so a new viewer or a
        // key frame request is answered promptly.
        f.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 100_000);
        if (optional) {
            f.setFloat(MediaFormat.KEY_MAX_FPS_TO_ENCODER, FPS);
            f.setInteger(MediaFormat.KEY_PRIORITY, 0); // real time
            f.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
            int profile = bestProfile(caps);
            if (profile != 0) {
                f.setInteger(MediaFormat.KEY_PROFILE, profile);
            }
        }
        return f;
    }

    /** Constrained Baseline if offered, else Baseline, else 0 (encoder default). */
    private static int bestProfile(MediaCodecInfo.CodecCapabilities caps) {
        int best = 0;
        for (MediaCodecInfo.CodecProfileLevel pl : caps.profileLevels) {
            if (pl.profile == MediaCodecInfo.CodecProfileLevel.AVCProfileConstrainedBaseline) {
                return pl.profile;
            }
            if (pl.profile == MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline) {
                best = pl.profile;
            }
        }
        return best;
    }

    void requestKeyFrame() {
        Bundle b = new Bundle();
        b.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
        try {
            codec.setParameters(b);
        } catch (IllegalStateException ignored) {
            // The codec is stopping.
        }
    }

    /** Stops draining and releases the codec and its surface. */
    void stop() {
        running = false;
        try {
            drain.join(1000);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        try {
            codec.stop();
        } catch (IllegalStateException ignored) {
            // Already stopped or failed.
        }
        codec.release();
        surface.release();
    }

    private void drainLoop() {
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        while (running) {
            int index;
            try {
                index = codec.dequeueOutputBuffer(info, 100_000);
                if (index < 0) {
                    continue;
                }
                ByteBuffer buf = codec.getOutputBuffer(index);
                if (buf != null && info.size > 0) {
                    buf.position(info.offset).limit(info.offset + info.size);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
                        config = new byte[info.size];
                        buf.get(config);
                    } else {
                        if (scratch.length < info.size) {
                            scratch = new byte[Math.max(info.size, scratch.length * 2)];
                        }
                        buf.get(scratch, 0, info.size);
                        boolean key = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
                        // Receivers need SPS/PPS with every key frame, but
                        // MediaCodec emits them once, as codec config.
                        boolean prefix = key && !startsWithSps(scratch, info.size);
                        sink.frame(config, prefix ? config.length : 0, scratch, info.size,
                                info.presentationTimeUs);
                    }
                }
                codec.releaseOutputBuffer(index, false);
            } catch (RuntimeException e) {
                // Usually MediaCodec.CodecException; anything else still ends
                // only this stream, not the whole server.
                if (running) {
                    running = false;
                    sink.failed("the video encoder stopped: " + e);
                }
                return;
            } catch (IOException e) {
                // The app is gone; the server is shutting down.
                running = false;
                return;
            }
        }
    }

    /** Whether the first NAL unit of an Annex B buffer is an SPS. */
    static boolean startsWithSps(byte[] b, int len) {
        for (int i = 0; i + 3 < len && i < 64; i++) {
            if (b[i] == 0 && b[i + 1] == 0 && b[i + 2] == 1) {
                return (b[i + 3] & 0x1f) == 7;
            }
        }
        return false;
    }
}
