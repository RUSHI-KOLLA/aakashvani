# AakashVani — local YouTube dubbing preview

Start with English captions and Telugu or Hindi speech. Live recognition without captions is experimental. The first dub can lag by several seconds, and recognition can change factual details. See the [release review and retest](docs/LAUNCH_REVIEW.md) and the [real-playback debug report](docs/REAL_PLAYBACK_DEBUG_REPORT.md) (measured latency, sync and word-loss behaviour).

## Start on Linux

Use Python 3.12 with venv support, espeak-ng, libsndfile and recent Chrome or Chromium. From the project root run these commands.

```bash
./scripts/setup-local.sh --asr
./scripts/start-backend.sh
```

Skip `--asr` for captions only. Run setup once and start the backend each session. Stop the old process with Ctrl+C before restarting. Keep the server on loopback. For Docker, build with `--build-arg WITH_ASR=1` if needed and publish with `-p 127.0.0.1:8000:8000`. The image does not include Kannada weights.

1. Open `chrome://extensions`, enable developer mode and load `extension/src` unpacked. After updates, reload the extension and refresh open video tabs.
2. Select **Edge**, **Piper**, **Telugu** and leave paid fallback off. Check voice status. Download a missing voice before playback. A Piper voice is roughly 60 MB. The first translation and speech recognition requests can download additional models, including about 145 MB for Whisper base.
3. Play an English video on www.youtube.com. Prefer English captions. Enable speech recognition for videos without captions. Reopen the popup to check playback delay and drops.

Telugu and Hindi use Piper. Malayalam and Marathi require downloads and have not passed the full local test. Kannada requires separate Indic Tiny model files. Tamil requires a cloud voice. Model installation alone does not establish translation quality.

## Two speakers and conversational translation

Run the standard setup above first. For the optional local podcast models, review the [model details](docs/PODCAST_UPGRADE_RESULTS.md) and run this once from the project root.

```bash
(cd backend && venv/bin/python -m app.services.podcast_models --install)
```

The installer checks hashes and skips files already verified. It downloads about 154 MB in addition to the primary Piper voice, local translation and optional speech recognition models. These weights stay in `backend/checkpoints/podcast` and are excluded from Git. No API key is needed.

1. Restart the backend and reload the unpacked extension. Refresh open video tabs.
2. Select **Edge**, **Piper**, **Telugu** or **Hindi**. Check that the primary voice is installed. Leave paid fallback disabled.
3. Enable **Two speakers · local Piper** and select an **8-second** buffer. Use 1× speed. This mode is opt-in. Disabling it releases the tab's speaker profiles and the analysis audio track. Switching modes may refill the buffer.
4. For English captions, leave transcription off. For English speech without captions, enable speech recognition. In two-speaker mode recognition assumes English. Check the popup for the selected pair, active profile count and translation provider.

The original audio is sent to the configured loopback engine for local speaker analysis even when captions provide the text. It does not capture the microphone or other tabs. The extension maintains up to two anonymous voice profiles in memory per playback session. It can save A/B labels with replay cues when saving is enabled. Embeddings, PCM and voice samples are never written to replay history. Profiles reset on seeks and navigation. Voice assignment can restart in a different order. Use **Clear replay history** before testing with a previously saved single-speaker transcript.

The first distinct voice uses Maya in Telugu or Pratham in Hindi. The second uses Venkatesh or Priyamvada. Similar voices, very short replies, music and overlap may confuse the matcher. Missing assets leave single-voice playback available. The older pitch-register setting is separate and disabled while two-speaker mode is on. No voice cloning or emotion transfer is involved.

Translation now groups related fragments before calling the existing translation engine. A small dialogue history helps interpret short ambiguous replies. The included [20-turn comparison](docs/PODCAST_TRANSLATIONS.md) shows unedited synthetic examples in both languages. Idioms, conversational style and factual accuracy still need human review.

## Original audio

The **Original audio** slider starts at 0% even if you previously saved a ducking level. Once dubbed speech starts, the original soundtrack stays silent between lines. This mutes background music and effects along with English speech. Raise the slider to mix in the original soundtrack. Select **Off** to restore the player volume.

## Synchronized video buffering (experimental)

Reload the extension, refresh the video tab and choose **Picture and speech → Video buffer** before pressing Play. Use **8 seconds** with speech recognition, **4 seconds** with captions, or **12 seconds** for slower inference. Use **Off** for direct playback. This feature defaults to Off.

At 1× the source keeps playing while a second player shows delayed video and original audio. The extension captures a rolling VP8/Opus stream in memory. Speech recognition uses the source and dubbing follows the delayed player. Startup waits for the first prepared cue (models are warmed on attach, but a cold backend can take several extra seconds). After stalls the delayed player speeds up gradually — 1.06×–1.25× during lag recovery and up to 1.5× between prepared turns — and if its decoder wedges it seeks forward to resync instead of abandoning the buffer. Playback can use up to 1.6× pitch-preserving speech correction for tightly spaced phrases, and direct (unbuffered) playback raises its compression cap adaptively when it falls behind, dropping speech more than 25 s late only when newer speech is already queued so the dub resynchronises instead of drifting indefinitely. The popup reports the current buffer and average cue offset when opened.

- This trades time behind live for closer alignment. It does not reduce model run time. Capture, encoding and decoding use extra browser memory and CPU and can reduce picture quality.
- YouTube captions, controls and autoplay still follow the source. Turn autoplay off when possible to avoid cutting off the delayed tail. Seeking starts a fresh buffer. Leaving 1×, changing video or disabling buffering discards the queued picture. The extension temporarily sets the source volume to zero and routes volume and mute to the delayed player.
- Use the normal in-page player. Protected content, blocked capture, unsupported codecs, picture-in-picture and some player layouts may prevent buffering. On capture failure the extension returns to direct playback. No video buffer is uploaded or written to replay history.

## Data and controls

- **Off** stops new dubbing requests. Edge uses Chrome translation or the local backend. Auto permits Sarvam translation only if paid fallback is enabled. Cloud mode permits Sarvam translation. Selecting Sarvam speech separately permits paid synthesis even with local translation.
- Cloud translation sends source text and cloud speech sends translated text through the local server. The extension stores a supplied key in Chrome local extension storage. Only use a trusted localhost server.
- Audio and translation caches in the extension are held in memory. Replay transcripts are saved by default in extension storage for up to 30 videos, capped at 4,000 cues per video. Disable saving for private use. **Clear replay history** removes saved extension transcripts and disables saving. It also requests deletion of legacy databases on open video tabs. Refresh old tabs first. Closed origins and blocked deletions may require separate cleanup.
- To remove the app, clear replay history, remove the extension and stop the backend. Local model files, the virtual environment and shared model caches remain on disk.

## Local dubbing without captions

When enabled, recognition begins at playback and yields to captions. Only audio from the video element goes to localhost. The oldest waiting phrase is dropped if two phrases are already waiting. Set `ASR_IDLE_SECONDS` to change the 120-second idle model release time or set it to 0 to keep Whisper loaded. Set `PRELOAD_TRANSLATION=1` to warm local translation at server startup.

Recognition is delayed on first watch. Buffering is off by default for recognition; the 8-second buffer aligns it best. Protected or
cross-origin media may block audio capture. Replay uses recorded cue times.
**Two voice registers** is experimental. It groups clearly different pitches
and shifts Piper pitch for the second group. It cannot identify people or
separate overlapping speech. Energy adjusts delivery slightly. It does not
classify emotions.

## 🏗 Architecture

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────────┐
│  YouTube Tab    │────▶│  Content Script  │────▶│  TranscriptController│
│  (Captions)     │     │  (Capture)       │     │  (Reconcile/Stable)  │
└─────────────────┘     └──────────────────┘     └──────────┬──────────┘
                                                             │
                    ┌────────────────────────────────────────┘
                    ▼
         ┌────────────────────────┐
         │   SyncController       │
         │  (Pipeline Orchestrator)│
         └───────────┬────────────┘
                     │
        ┌────────────┴────────────┐
        ▼                         ▼
┌───────────────┐         ┌───────────────┐
│  Translation  │         │      TTS      │
│  (Chrome/Cloud)│         │  (Piper/Sarvam)│
└───────────────┘         └───────┬───────┘
                                  │
                    ┌─────────────┴─────────────┐
                    ▼                           ▼
                         ┌─────────────────┐
                         │  Scheduler      │
                         │  (Timeline/Play)│
                         └─────────────────┘
```

---

## Tests

With the local backend running, use the following commands from the project root. The browser checks need a display or Xvfb and FFmpeg. Use `xvfb-run -a npm run test:buffer` for the isolated picture test.

```bash
npm ci
npx playwright install chromium
xvfb-run -a npm run test:all
cd backend
venv/bin/python tests/test_asr.py
venv/bin/python tests/test_telemetry.py
# Requires pytest in the development environment
venv/bin/python -m pytest tests/test_engine_controls.py tests/test_speech_features.py tests/test_podcast.py
```

### Diagnostics

Set `localStorage.AV_TRACE = '1'` in the YouTube tab console and reload to enable the bounded in-memory pipeline trace (`window.AV_trace.dump()` — caption dispatch/reject, commits, translation/TTS requests, scheduler and ducking events; no audio payloads or keys). It is off by default.

## 🔧 Tech Stack

| Layer | Technology |
|---|---|
| **Extension** | Chrome MV3, Content Scripts, Offscreen Documents |
| **Translation** | Chrome Translator API / local IndicTrans2 (bhashantar) / Sarvam API (cloud, BYOK) |
| **TTS (Local)** | Piper ONNX (via piper-tts Python) |
| **TTS (Cloud)** | Sarvam Bulbul API |
| **ASR Fallback** | faster-whisper (local) |
| **Backend** | FastAPI + Uvicorn |
| **Testing** | Node.js (extension), pytest (backend) |

---

## 📁 Project Structure

```
aakashvani/
├── backend/                 # FastAPI backend (Piper TTS, ASR, local translation)
│   ├── app/
│   │   ├── routers/         # API routes (piper, tts, indic_tts, asr, translate, telemetry)
│   │   └── services/        # Piper TTS, ASR, local translation, models
│   └── tests/               # pytest suite
│
├── extension/               # Chrome MV3 Extension
│   ├── src/
│   │   ├── popup/           # SyncController, TranscriptController, capture, popup UI
│   │   ├── offscreen.js     # Chrome Translator API host
│   │   └── manifest.json
│   └── tests/               # Node test suite + Playwright E2E
│
├── docs/                    # Documentation (incl. REAL_PLAYBACK_DEBUG_REPORT.md)
```

---

## 🤝 Contributing

1. Fork the repo
2. Create feature branch: `git checkout -b feature/amazing-feature`
3. Run tests: `npm run test:all` (plus the backend tests above)
4. Commit: `git commit -m 'Add amazing feature'`
5. Push: `git push origin feature/amazing-feature`
6. Open Pull Request

---

## 📄 License

Distribution is pending owner confirmation of project licensing and review of dependency and voice model terms. The package metadata lists ISC. No project license file is present.

---

## 🙏 Acknowledgments

- **Piper TTS** — Local neural TTS by RHVoice/RHVoice team
- **Sarvam AI** — Cloud TTS/Translation API
- **faster-whisper** — ASR fallback by Guillaume Klein
- **Chrome Translator API** — On-device translation
- **Superpowers** — OpenCode agentic workflow plugin

---

## 📞 Support

- **Issues:** [GitHub Issues](https://github.com/RUSHI-KOLLA/aakashvani/issues)
- **Discussions:** [GitHub Discussions](https://github.com/RUSHI-KOLLA/aakashvani/discussions)

---

**Built with ❤️ for the Indic language community**