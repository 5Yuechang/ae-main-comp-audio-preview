"""生成测试音频 beep.wav：每秒一声，音高逐秒升高，方便核对位置"""
import math
import struct
import wave
from pathlib import Path

RATE, SECONDS = 48000, 30
with wave.open(str(Path(__file__).with_name("beep.wav")), "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(RATE)
    data = bytearray()
    for i in range(RATE * SECONDS):
        t = i / RATE
        level = 0.3 * (1 if t % 1 < 0.15 else 0.15)
        data += struct.pack("<h", int(32767 * level * math.sin(2 * math.pi * (440 + 20 * int(t)) * t)))
    w.writeframes(bytes(data))
