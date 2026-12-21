"""Small, model-free estimates of voiced pitch and energy for 16 kHz speech."""
import numpy as np


def describe(samples):
    pitches = []
    levels = []
    for offset in range(0, len(samples) - 639, 320):
        frame = samples[offset:offset + 640]
        frame = frame - frame.mean()
        energy = float(np.dot(frame, frame))
        if energy < 0.01:
            continue
        corr = np.correlate(frame, frame, mode="full")[639:860] / energy
        peaks = np.flatnonzero((corr[1:-1] > corr[:-2]) & (corr[1:-1] >= corr[2:])) + 1
        peaks = peaks[(peaks >= 46) & (corr[peaks] > 0.42)]
        if len(peaks):
            lag = peaks[np.argmax(corr[peaks])]
            pitches.append(16000 / lag)
            levels.append(energy / 640)
    if len(pitches) < 6:
        return {}
    return {"pitch_hz": round(float(np.median(pitches)), 1),
            "level_db": round(float(10 * np.log10(np.median(levels))), 1)}
