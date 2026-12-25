"""Single upload per process. Never resolve URLs or open auxiliary input."""
import io
import os
import sys

if sys.platform.startswith("linux"):
    import resource
    resource.setrlimit(resource.RLIMIT_AS, (512 << 20, 512 << 20))
    resource.setrlimit(resource.RLIMIT_CPU, (5, 5))

import av

FORMATS = {
    "image/jpeg": ("jpeg_pipe", {"mjpeg"}),
    "image/png": ("png_pipe", {"png"}),
    "image/webp": ("webp_pipe", {"webp"}),
    "video/mp4": ("mov,mp4,m4a,3gp,3g2,mj2", {"h264", "hevc", "mpeg4", "av1", "vp9"}),
    "video/webm": ("matroska,webm", {"vp8", "vp9", "av1"}),
    "audio/mp4": ("mov,mp4,m4a,3gp,3g2,mj2", {"aac", "alac"}),
    "audio/mpeg": ("mp3", {"mp3", "mp3float"}),
    "audio/aac": ("aac", {"aac"}),
    "audio/ogg": ("ogg", {"opus", "vorbis", "flac"}),
    "audio/webm": ("matroska,webm", {"opus", "vorbis"}),
    "audio/wav": ("wav", {"pcm_s16le", "pcm_s24le", "pcm_s32le", "pcm_u8", "pcm_f32le"}),
}


def valid(data, mime):
    fmt, codecs = FORMATS[mime]
    if mime == "image/png" and not data.endswith(b'\0\0\0\0IEND\xaeB\x60\x82'):
        return False
    if mime == "image/jpeg" and not data.endswith(b'\xff\xd9'):
        return False
    if mime == "image/webp" and int.from_bytes(data[4:8], "little") != len(data) - 8:
        return False
    if mime.endswith("/mp4") and data[4:8] != b"ftyp":
        return False
    if mime.endswith("/webm") and b"\x42\x82\x84webm" not in data[:128]:
        return False
    # Android Ultra HDR JPEGs store the gain map as a second MPF image.
    formats = (fmt, "jpeg_mpf") if mime == "image/jpeg" else (fmt,)
    options = {"format_whitelist": ",".join(formats), "protocol_whitelist": "none", "max_pixels": "20000000"}
    with av.open(io.BytesIO(data), options=options) as container:
        if container.format.name not in formats:
            return False
        audio_only = mime.startswith("audio/")
        expected_video = 2 if container.format.name == "jpeg_mpf" else int(not audio_only)
        if len(container.streams.video) != expected_video or len(container.streams.audio) > 1:
            return False
        if not container.streams or len(container.streams) > 2:
            return False
        for stream in container.streams:
            if stream.type not in ("audio", "video"):
                return False
            ctx = stream.codec_context
            allowed = codecs if stream.type == "video" or audio_only else {"aac", "opus", "vorbis", "mp3float"}
            if ctx.name not in allowed:
                return False
            if stream.type == "video" and ctx.width * ctx.height > 20_000_000:
                return False
            ctx.thread_count = 1
            ctx.options = {"err_detect": "explode", "max_pixels": "20000000"}
        found = set()
        for packet in container.demux():
            for frame in packet.decode():
                if frame.is_corrupt:
                    return False
                found.add(packet.stream.index)
        return found == {stream.index for stream in container.streams}


if __name__ == "__main__":
    try:
        ok = valid(sys.stdin.buffer.read(10_000_001), os.environ["UPLOAD_TYPE"])
    except (ValueError, KeyError, av.error.FFmpegError, OverflowError):
        ok = False
    sys.exit(0 if ok else 2)
