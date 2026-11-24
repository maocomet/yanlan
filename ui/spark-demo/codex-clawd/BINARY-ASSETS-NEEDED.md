# Binary assets still needed

The GitHub connector I used can only push UTF-8 text files, so the GIF / WebP
images were rejected and are NOT in this branch yet. The text files, SVG files,
and the demo code are here.

To finish the demo, upload these files (from the zip 小团子 gave you,
`codex-clawd-demo.zip`, folder `demo/assets/`) into this same folder in the
GitHub web UI (drag-and-drop) or with a local git clone:

- assets/codex/idle.gif, running-right.gif, running-left.gif, waving.gif,
  jumping.gif, failed.gif, waiting.gif, running.gif, review.gif
- assets/codex/codex-spritesheet-v4.webp
- assets/clawd/Clawd-Waving.gif, Clawd-Jumping.gif, Clawd-JumpingHappy.gif,
  Clawd-Dancing.gif, Clawd-Lurking.gif, Clawd-RacingCar.gif

Until those land, index.html will show the Clawd SVG (that one did upload)
but the Codex GIF actions will be missing.

Private use only: Codex art belongs to OpenAI, Clawd art belongs to Anthropic.
Do not publish this folder in a public repo.
