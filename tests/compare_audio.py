"""比对 run_test.jsx 渲染出的音频：python compare_audio.py <输出目录>"""
import struct
import sys
from pathlib import Path

import numpy as np


def read_aiff(path):
    data = Path(path).read_bytes()
    pos, channels, bits, sound = 12, 0, 0, b""
    while pos + 8 <= len(data):
        tag, size = data[pos:pos + 4], struct.unpack(">I", data[pos + 4:pos + 8])[0]
        body = data[pos + 8:pos + 8 + size]
        if tag == b"COMM":
            channels, _, bits = struct.unpack(">hIh", body[:8])
        elif tag == b"SSND":
            sound = body[8:]
        pos += 8 + size + (size & 1)
    assert bits == 16, f"只支持 16 位，当前 {bits}"
    n = len(sound) // (2 * channels) * channels
    return np.frombuffer(sound, ">i2", n).reshape(-1, channels)[:, 0].astype(float) / 32768


SR = 48000
out = Path(sys.argv[1])
load = lambda name: read_aiff(out / f"out_{name}.aif")
failed = 0


def check(ok, text):
    global failed
    failed += not ok
    print("PASS" if ok else "FAIL", text)


def same(a, b, text):
    """找出最佳偏移和残差（允许的偏移 < 1 帧 = 1600 采样）"""
    n = min(len(a), len(b))
    a, b = a[:n], b[:n]
    size = 1 << (2 * n - 1).bit_length()
    corr = np.fft.irfft(np.fft.rfft(a, size) * np.conj(np.fft.rfft(b, size)), size)
    lag = int(np.argmax(corr))
    lag = lag - size if lag > size // 2 else lag
    r = corr.max() / np.sqrt((a ** 2).sum() * (b ** 2).sum())
    check(abs(lag) < 100 and r > 0.99, f"{text}: 偏移 {lag / SR * 1000:.3f} ms, 相关 {r:.5f}")


main, clean = load("main"), load("main_clean")
check(np.abs(load("nested_noguide")).max() > 0.05, "对照组：普通音频图层在上级合成里有声音")
check(np.abs(load("nested_guide")).max() < 1e-4, "预览图层在上级合成里静音")
check(np.abs(main - clean).max() < 1e-3, "主合成渲染结果不受预览图层影响")
same(load("pre1"), clean[5 * SR:25 * SR], "子合成与主合成对齐")
same(load("rev"), clean[12 * SR:18 * SR][::-1], "倒放子合成与主合成对齐")
sys.exit(1 if failed else 0)
