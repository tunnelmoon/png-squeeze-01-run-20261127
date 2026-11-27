[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/tunnelmoon/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/tunnelmoon/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze

Entry for the [Squeeze screenshots into the smallest PNG](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty on make.fun. One program, `main.ts`, losslessly re-encodes each of 8 screenshots (1280x720 RGBA PNGs) into as few bytes as possible, every pixel exact, including fully transparent pixels' colours.

## How it works

`main.ts` runs on Node 22 with stdlib only, no network, no clock reads, and is deterministic: two runs write byte-identical files.

1. **Decode** each input PNG to RGBA.
2. **Screen colour-type reductions**: palette (by count and by luminance) when the image holds at most 256 colours, grey or grey+alpha when every pixel is grey, RGB or RGBA otherwise, and a tRNS key when every transparent pixel shares one colour and no opaque pixel uses it.
3. **Screen filters per row**: fixed filters 0 to 4, minimum-sum, fewest distinct byte pairs, and per-row brute force weighed by zlib at level 4 with the previous 32 KiB as dictionary. Each candidate is weighed by zlib at level 6 plus its PLTE/tRNS chunk cost, and the smallest wins.
4. **Compress** the winner with a zopfli-style optimal-parsing deflate written from scratch in this repo: hash-chain longest-match search (with a second near-distance candidate, since a slightly shorter near match often beats the longest far match once distance bits are counted), three rounds of optimal parsing re-priced by each round's own Huffman lengths, and length-limited Huffman codes kept complete so any decoder accepts them. If its stream ever loses to zlib level 9 on an image, the zlib stream is used instead.

## Practice set results

Scored with the kit scorer on the practice set (score out of 1,000,000; house baseline fixed-paeth 1.0.0 scores 420,399):

| instance | theme | bytes | points (x1000) |
| --- | --- | --- | --- |
| i001 | flat | 11,927 | 746,371 |
| i002 | rich | 50,822 | 718,010 |
| i003 | alpha | 95,682 | 742,112 |
| i004 | grey | 101,423 | 721,544 |
| i005 | flat | 16,552 | 742,251 |
| i006 | rich | 160,049 | 757,497 |
| i007 | alpha | 60,778 | 703,032 |
| i008 | grey | 24,110 | 733,730 |

**Total: 733,068.** All 8 instances answered, two runs byte-identical, whole set in about 27 seconds (wall budget 60 seconds).

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

It reads `/input/<id>/image.png` (or `MAKEFUN_INPUT_DIR`) and writes `/output/<id>/image.png` (or `MAKEFUN_OUTPUT_DIR`), creating each output directory itself.

## Licence

MIT, see [LICENSE](LICENSE).
