# Ring header, little-endian, 4,096 bytes; data from offset 4096, sample i at (i mod capacity)
0 magic "MCRB" · 4 version u16=1 · 6 channel u16 (0 remote, 1 mic, 2 mic_raw) · 8 rate u32=16000 · 12 format u16=1 ·
16 capacity u64=14,400,000 · 24 epoch u64 · 32 epoch_start_ns u64 · 40 reserved · 48 seq u64 (seqlock) · 56 write_index u64 ·
64 anchor_sample u64 · 72 anchor_ns u64 · 80 state u32 (0 idle, 1 capturing, 2 rebuilding, 3 off) · 84 enabled u32 ·
88 overruns u64 · 96 io_cycles u64 · 104 last_io_ns u64.
Writer: seq odd → samples → write_index (release) → seq even. Reader: seq, write_index, copy, re-read seq; retry if odd or changed;
valid range [write_index − capacity + 16000, write_index).
