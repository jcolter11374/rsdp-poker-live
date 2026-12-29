# Writes public/music-punchy.wav for the fast cut: an original 32-second dance track at 150 beats a minute
# (a beat is 0.4 s, 12 video frames; a bar is 1.6 s). Steady kick, clap, bass, chords and a lead tune, with a little
# echo and room sound. Built from sine waves and noise only; no samples or recordings.
import numpy as np, wave, sys
SR = 44100
BEAT = float(sys.argv[2]) if len(sys.argv) > 2 else 0.4   # 0.4 is 150 beats a minute; 0.6 is 100, for the calm cut
NB = 80
DUR = NB * BEAT
N = int(SR * DUR)
rng = np.random.default_rng(5)
dry = np.zeros((N, 2)); wet = np.zeros((N, 2)); duck = np.zeros((N, 2))  # wet goes to the room sound; duck dips with the kick

def put(bus, t, sig, gain=1.0, pan=0.0):
    i = int(round(t * SR))
    if i >= N or i < 0: return
    n = min(len(sig), N - i)
    bus[i:i + n, 0] += sig[:n] * gain * (1 - max(0, pan)); bus[i:i + n, 1] += sig[:n] * gain * (1 + min(0, pan))
def env(n, a=0.003, d=0.1):
    t = np.arange(n) / SR
    return np.minimum(t / a, 1) * np.exp(-np.maximum(t - a, 0) / d)
def osc(f, dur, nh=8, roll=1.0, detune=0.0):
    """A soft saw: harmonics fall off as 1/k**roll. Higher roll is mellower."""
    t = np.arange(int(dur * SR)) / SR
    s = np.zeros_like(t)
    for k in range(1, nh + 1):
        if f * k > 8000: break
        s += np.sin(2 * np.pi * f * k * t) / k ** roll
        if detune: s += np.sin(2 * np.pi * f * k * (1 + detune) * t + k) / k ** roll
    return s
def noise(n, hp=1):
    x = rng.standard_normal(n)
    for _ in range(hp): x = np.diff(x, prepend=0)
    return x

def kick():
    t = np.arange(int(0.26 * SR)) / SR
    f = 50 + 130 * np.exp(-t / 0.03)
    return np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t / 0.11) + 0.15 * np.exp(-t / 0.002) * rng.standard_normal(len(t))
def clap():
    n = int(0.3 * SR); x = np.convolve(noise(n), np.ones(5) / 5, 'same')
    e = sum(np.roll(env(n, 0.001, 0.012), int(k * 0.011 * SR)) for k in range(3)) * 0.5 + env(n, 0.001, 0.09)
    return x * e * 0.45
def hat(d):
    n = int(0.2 * SR)
    return noise(n, 2) * env(n, 0.001, d) * 0.2
def boom():
    t = np.arange(int(1.2 * SR)) / SR
    return np.sin(2 * np.pi * np.cumsum(40 + 50 * np.exp(-t / 0.06)) / SR) * np.exp(-t / 0.25)
def riser(dur):
    n = int(dur * SR); r = np.linspace(0, 1, n)
    return noise(n) * 0.08 * r ** 2.5

E4 = 329.63
semi = lambda n: E4 * 2 ** (n / 12)
# One chord per bar, looping: Em, C, G, D. (bass note, chord notes), in semitones from E4.
CH = [(-24, (-5, 0, 3, 7)), (-28, (-4, 0, 3, 8)), (-21, (-5, -2, 3, 7)), (-26, (-7, -2, 2, 5))]
# The tune, eight half-beats per bar (None is a rest).
TUNE = [[7, None, 7, 10, None, 7, 5, 3], [0, None, 3, None, 5, 3, None, None],
        [7, None, 7, 10, None, 12, 10, 7], [5, None, 10, None, 14, None, 12, 10]]

def layers(b):
    if b < 4: return set()
    if b < 8: return {'kick', 'bass', 'pad'}
    if b < 24: return {'kick', 'bass', 'pad', 'hat', 'clap', 'stab'}
    if b < 64: return {'kick', 'bass', 'pad', 'hat', 'clap', 'stab', 'lead'}
    if b < 68: return {'pad'}
    if b < 76: return {'kick', 'bass', 'pad', 'hat', 'clap', 'stab', 'lead'}
    return set()

K = kick()
side = np.ones(N)
for b in range(NB):
    t = b * BEAT; on = layers(b); bar = (b - 4) // 4; inbar = (b - 4) % 4
    root, chord = CH[bar % 4]
    if b < 3: put(dry, t, boom(), 0.7); put(wet, t, clap(), 0.5)           # one hit per opening word
    if 'kick' in on:
        put(dry, t, K, 0.72)
        i = int(t * SR); n = int(0.22 * SR)
        side[i:i + n] = np.minimum(side[i:i + n], 0.25 + 0.75 * np.linspace(0, 1, n) ** 1.3)
    if 'clap' in on and inbar in (1, 3): put(dry, t, clap(), 0.7); put(wet, t, clap(), 0.25)
    if 'hat' in on:
        put(dry, t + BEAT / 2, hat(0.05), 0.55, pan=0.15)                   # open hat off the beat
        put(dry, t, hat(0.01), 0.22, pan=-0.2); put(dry, t + BEAT * 0.75, hat(0.01), 0.18, pan=-0.2)
    if 'bass' in on:
        for q, octv in ((0.5, 12), (0.75, 0)) if inbar % 2 else ((0.25, 0), (0.5, 12), (0.75, 0)):
            n = int(0.13 * SR)
            put(duck, t + q * BEAT, osc(semi(root + octv), 0.13, 6, 1.6) * env(n, 0.004, 0.1), 0.26)
    if 'pad' in on and inbar == 0:
        n = int(4 * BEAT * SR + 0.15 * SR); e = np.minimum(np.arange(n) / (0.08 * SR), 1) * np.minimum((n - np.arange(n)) / (0.2 * SR), 1)
        for j, st in enumerate(chord):
            o = osc(semi(st), n / SR, 6, 1.5, detune=0.005); m = min(len(o), n)
            put(duck, t, o[:m] * e[:m], 0.035, pan=0.3 if j % 2 else -0.3)
    if 'stab' in on:
        for off in ((0.5,) if inbar % 2 == 0 else (0.0, 0.75)):
            n = int(0.14 * SR)
            for j, st in enumerate(chord):
                s = osc(semi(st + 12), 0.14, 8, 1.1) * env(n, 0.002, 0.055)
                put(duck, t + off * BEAT, s, 0.035, pan=0.4 if j % 2 else -0.4); put(wet, t + off * BEAT, s, 0.02)
    if 'lead' in on:
        for h in range(2):
            st = TUNE[bar % 4][inbar * 2 + h]
            if st is None: continue
            n = int(0.26 * SR)
            s = (osc(semi(st + 12), 0.26, 7, 1.3) + 0.5 * osc(semi(st), 0.26, 3, 1.5)) * env(n, 0.004, 0.11)
            tt = t + h * BEAT / 2
            put(dry, tt, s, 0.17); put(wet, tt, s, 0.1)
            put(dry, tt + 0.75 * BEAT, s, 0.06, pan=0.6); put(dry, tt + 1.5 * BEAT, s, 0.028, pan=-0.6)   # echo
# Opening: the first chord swells under the three words.
n = int(4 * BEAT * SR); sw = np.linspace(0, 1, n) ** 2
for j, st in enumerate(CH[0][1]):
    o = osc(semi(st), 4 * BEAT, 6, 1.5, detune=0.005); m = min(len(o), n)
    put(dry, 0, o[:m] * sw[:m], 0.03, pan=0.3 if j % 2 else -0.3)
put(dry, 2 * BEAT, riser(2 * BEAT))
# Crashes on the big moments, a clap roll into FREE, a lift out of it, and a last chord under the web address.
for b in (4, 8, 24, 52, 64, 68, 76):
    n = int(1.4 * SR); put(dry, b * BEAT, noise(n, 2) * np.exp(-np.arange(n) / SR / 0.35) * 0.1); put(wet, b * BEAT, noise(n, 2) * np.exp(-np.arange(n) / SR / 0.2) * 0.05)
put(dry, 50 * BEAT, riser(2 * BEAT))
for q in range(8): put(dry, (62 + q / 4) * BEAT, clap(), 0.25 + 0.06 * q)
put(dry, 64 * BEAT, boom(), 0.9)
put(dry, 66 * BEAT, riser(2 * BEAT), 1.2)
put(dry, 76 * BEAT, boom(), 0.8); put(dry, 76 * BEAT, K, 0.9)
n = int(1.6 * SR); e = np.exp(-np.arange(n) / SR / 0.55)
for j, st in enumerate((-12, -5, 0, 3, 7, 12)): put(dry, 76 * BEAT, osc(semi(st), 1.6, 7, 1.3, detune=0.004) * e, 0.035, pan=0.3 if j % 2 else -0.3); put(wet, 76 * BEAT, osc(semi(st), 1.6, 7, 1.3) * e, 0.02)

# Room sound: the wet bus through 0.9 s of fading noise.
m = int(0.9 * SR); ir = rng.standard_normal((m, 2)) * np.exp(-np.arange(m) / SR / 0.22)[:, None]; ir[: int(0.01 * SR)] = 0
size = 1 << int(np.ceil(np.log2(N + m)))
room = np.stack([np.fft.irfft(np.fft.rfft(wet[:, c], size) * np.fft.rfft(ir[:, c], size), size)[:N] for c in range(2)], axis=1)
room *= 0.5 * np.abs(wet).max() / (np.abs(room).max() + 1e-9)

mix = dry + 1.9 * duck * side[:, None] + 2 * room
mix = np.tanh(mix * 1.0)
mix *= np.clip((DUR - np.arange(N) / SR) / 0.4, 0, 1)[:, None]
mix *= 0.89 / np.abs(mix).max()
out = sys.argv[1] if len(sys.argv) > 1 else 'public/music-punchy.wav'
with wave.open(out, 'wb') as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
    w.writeframes((mix * 32767).astype('<i2').tobytes())
for a, b in ((0, 4), (4, 8), (8, 24), (24, 64), (64, 68), (68, 76), (76, 80)):
    seg = mix[int(a * BEAT * SR):int(b * BEAT * SR)]
    print(f"beats {a:>2}-{b:<2}  loudness {20 * np.log10(np.sqrt((seg ** 2).mean()) + 1e-9):6.1f} dB  peak {np.abs(seg).max():.2f}")
# How much of the sound is each part, so a silent or swamping layer shows up without listening.
for name, bus in (('drums and tune (dry)', dry), ('bass and chords', duck * side[:, None]), ('room', room)):
    print(f"{name:22s} {20 * np.log10(np.sqrt((bus ** 2).mean()) + 1e-9):6.1f} dB")
