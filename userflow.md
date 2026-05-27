# Reader User Flow

This document describes the user flow for **ReadAloud**, a Chrome extension that reads selected text aloud using a local TTS server, highlighting words as they are spoken.

The main flow: the user selects text, asks for it to be read aloud, optionally tweaks settings, and playback begins almost immediately — buffering the reading sentence by sentence while the rest of the audio is still being generated.


## Main User Flow

1. **Select text** on any page.
2. **Activate** in one of two ways, both of which expose the same three actions:
   - **Right-click → "ReadAloud"** submenu, or
   - **Click the toolbar icon** to open the popup.
3. Pick one of the three actions:
   - **Read aloud** — starts a fresh read of the selection. This replaces any read currently in progress on the same tab.
   - **Append read aloud** — appends the new selection's audio and highlighting to the read *already in progress* on this tab. Playback continues from the current media position, word indices and the player are preserved. If nothing is playing, it behaves like *Read aloud*; if the previous block had already finished, playback auto-resumes into the newly appended block. This is handy for reading a tweet thread or several separate blocks as one continuous read.
   - **Custom read aloud** — opens the Options page (pre-filled) with a "Read with these settings now" banner for the selection that was stashed when you triggered it.
4. **Playback begins** as soon as the first few sentences have been generated. The media player appears as a bar at the top or bottom of the page (configurable). Words are highlighted in sync with the audio; an optional full-selection highlight can also be shown.
5. When the read is done, the user can select more text and either start a new read or **append** it to the current one.


## Reading text

### How it looks

There are two main visual elements:

1. **The media player** — a horizontal bar spanning the page, either just below the URL bar (top) or pinned to the bottom, depending on the configured player location. It controls the audio being played.
2. **Text highlighting** — visible during the read, tracking the current word (and optionally the whole selection).

#### Media player

The player provides the following controls:

- **⏮ Previous sentence** — see "Previous-sentence behavior" below.
- **⏸ / ⏵ Play–pause** — toggles playback.
- **⏭ Next sentence** — skips to the next sentence.
- **⟲ Restart** — restarts the read from the beginning.
- **⏹ Stop** — stops playback.
- **⬇ Download** — downloads the current media as a single MP3 (see "Download").
- **Speed dropdown** — 1× to 2.5× in 0.25 steps. Speed **preserves pitch** (no chipmunk effect): it uses the HTMLAudioElement `playbackRate`, so faster playback does not raise the pitch.
- **Volume control** — adjusts playback volume.
- **Time display** — shown as `elapsed / total`. The values are in **media-position units** and are *rate-independent*: they go down when you step to the previous sentence, up when you step to the next, and do **not** change when you change the speed.
- **Word counter** — the number of words spoken so far.
- **Two phase indicators**:
  - a **server phase**: loading model → ready → generating → generation done, and
  - a **playback phase**: idle / playing / buffering / playback done.

Speed and volume chosen in the player are **persisted** across reads.

#### Previous-sentence behavior

A single click on **⏮** restarts the current sentence if you are more than 0.5s into it; otherwise it steps back to the previous sentence. A *second* click within 1 second always steps back another sentence.

#### Text highlighting

Highlighting uses the **CSS Custom Highlight API** — it does **not** mutate the DOM. Because of this, it works on ordinary pages, on rich-text editors like Notion, and on React/SPA sites like X/Twitter, without corrupting their content.

There are two highlight types:

1. **Word highlight** — the current word being read. Color and opacity are configurable; default is yellow.
2. **Full-text highlight** — an optional highlight over the whole selection. Off by default; light blue when enabled (color/opacity configurable).

Highlighting is precisely aligned to the audio by mirroring the **word indices** the server reports. If a word can't be matched, it leaves a gap rather than drifting the rest of the highlighting out of sync.


## How playback starts immediately, even for a huge chunk of text

The player begins playing almost immediately, no matter how long the selection is. This happens through buffering and streaming.

The local TTS server splits text into sentences and **streams sentence-by-sentence over Server-Sent Events (SSE)**. Playback starts once the first `num_initial_sentences` (default 3) have been generated, while the remaining sentences continue generating and are appended on the fly.

So the steps are:

1. Generate the first few sentences (default 3, configurable via `num_initial_sentences`).
2. Start playing while the rest of the audio is still generating.
3. Each newly generated chunk is appended to the audio currently being read.

If playback reaches the end of the audio generated so far while more is still pending, the player shows a blinking **"Buffering"** state, and resumes automatically once new audio has been appended.

A sentence is defined by the sentence delimiter (default `.`) or a maximum word count (default 50 words), both configurable.


## How the "time left" is calculated

While audio is still generating, the player still shows a total time, using a mix of estimation and real data. The displayed total keeps updating as more real audio arrives.

At any moment, the text is in one of two states:

- it already has generated media, or
- it is still to be generated.

The displayed **total** is the sum of:

- an **estimate** for the not-yet-generated remainder, plus
- the **actual** duration of the audio generated so far.

The estimate averages a **183-wpm baseline** with the observed (current) wpm:

```
estimate_minutes_left = (183_wpm * words_left) / 2 + (current_wpm_rate * words_left) / 2
```

Once the server signals **"done"**, the remainder estimate disappears and the total becomes exact.


## The local TTS server

The extension talks to a **FastAPI** server running locally at `http://127.0.0.1:8788`, using the **Kokoro** TTS model (default voice `af_heart`).

- It splits the text into sentences (configurable delimiter, default `.`; max words per sentence, default 50) and **streams audio sentence-by-sentence over SSE**.
- The model is **lazily loaded** on first use (a cold start) and **evicted** from memory after a keep-warm period of inactivity to free RAM.

### Cold start

The first time you ask the extension to read something, the model is in cold start — not yet loaded into memory. The player reflects this in its server phase ("loading model"), and playback begins once the model is ready and the first sentences are generated.

### Dropping the model from memory

After a configurable period of inactivity (the **keep-warm time**, default 15 minutes, minimum 1), the server evicts the model from RAM to save memory.

### Background proxying

The extension's **background service worker proxies the SSE fetch**. This keeps Chrome's Private Network Access prompt out of the way and lets the stream survive the service worker going to sleep, via an ack-based reconnect.


## Download

The **⬇** button downloads the full current media as a single **MP3** file. This includes either a single block or *all appended blocks concatenated* into one file. Encoding happens **client-side** via a vendored lamejs encoder. The file is named like `readaloud-<timestamp>.mp3`.


## PDFs

In Chrome's **built-in PDF viewer**, the PDF text is rendered by an out-of-process plugin with no DOM text layer, so word highlighting is **not possible** there. Selecting PDF text and choosing *Read aloud* reads it **audio-only** (no highlight).

> A dedicated PDF.js-based in-extension viewer with a real text layer — which would enable highlighting in PDFs — is being added as a separate **"Open in ReadAloud"** action.


## Settings (Options page)

When you choose **Custom read aloud**, you are taken to the Options page, pre-filled with current settings and a banner offering to read the stashed selection with those settings now. The available settings are:

- **Current word highlighting**: color, opacity — or *off* (when off, alignment does not need to run).
- **Full-text highlighting**: color, opacity — or *off* (default off).
- **keep_warm_time**: minutes the model stays in memory while idle. Default 15, minimum 1.
- **Player location**: top or bottom of the page.
- **num_initial_sentences**: how many sentences are generated before playback starts. Default 3.
- **voice**: chosen from the voices available for the model.
- **model**: the TTS model (Kokoro).
- **sentence_delimiter**: what counts as a sentence delimiter. Default `.` (can also be a regex).
- **max_sentence_word_count**: maximum words in a sentence before a new one begins. Default 50.
- **server URL**: the address of the local TTS server (default `http://127.0.0.1:8788`).

Speed and volume chosen in the player are persisted across reads alongside these settings.
