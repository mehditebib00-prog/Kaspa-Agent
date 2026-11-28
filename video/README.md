# KaspaGuard explainer video (1 min)

`../docs/kaspaguard-explainer.mp4`: 1920×1080, ~62 s, H.264 + AAC, narrated, with subtitles.

Regenerate it:

```bash
cd video
npm install            # puppeteer-core only (uses your installed Edge/Chrome)
npm run tts            # Windows only: narration from script.json → audio/*.wav (voice: Microsoft Zira)
npm run render         # → out/kaspaguard-explainer.mp4 (records in real time, ~1 min)
node record.js --preview 6,23,40   # still frames for checking layouts
node verify.js         # checks duration, audio signal and sample frames
```

- `script.json`: narration text per scene (edit, then run `npm run tts` again)
- `scene.html`: the animated scenes, drawn on a canvas and synced to the narration
- `record.js`: records the canvas and narration with MediaRecorder in headless Edge/Chrome (no ffmpeg needed)
