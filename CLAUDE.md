# Shadow Harbor — working notes for Claude Code

This is the standing brief; `design_handoff_shadow_harbor/README.md`
is the design spec and `design_handoff_shadow_harbor/BUILD.md` is the implementation plan. Read all three before writing code.

## What this is

An invitation-only album player. Each record is gated by a short access phrase the owner sends
out by hand. One owner, one admin area, no public sign-up. Mobile first.

## Ground rules

1. **`design/` is reference, not source.** `Shadow Harbor.dc.html` runs on a design-tool runtime
   that has no place in this repo. Open it to see intended behavior; re-implement in the real
   stack. Never import from it, never ship `support.js`.
2. **The design system is binding.** Colors, type, spacing, radii, shadows come from
   `design/_ds/timber-ink-design-system-…/tokens/*.css`. Port those tokens once, then reference
   them — no ad-hoc hex values, no new colors.
3. **Exactly one glowing element per view.** That is the amber play button. If something else
   glows, remove it.
4. **Voice is first person singular.** "I", never "we"; suggestion over command; sentence case on
   buttons and nav; no emoji, no exclamation marks, no "simply"/"just". Copy in the prototype is
   final — match it verbatim. New copy goes through the voice rules in the design-system guide.
5. **Every control is ≥44px.** Track rows are 60px. Type never below 10px, and 10–11px is
   reserved for tracked uppercase mono metadata.
6. **Don't add features.** No comments, no sharing, no recommendations, no analytics dashboard,
   no onboarding tour. The list in README is the whole product.

## Structure to aim for

```
src/
  routes/      catalog · record (gate + album) · admin (desk · editor · sign-in)
  player/      audio engine (two elements, crossfade), player bar, progress, volume
  data/        catalog client, types, phrase check
  offline/     Cache API client, keep panel, bookmark button
  ui/          tokens.css + the small set of primitives the design actually uses
  chrome/      admin bar, toast slot, background layers (washes · wear · grain · vignette)
```

The background layer stack and the decorative devices (key-cap chip, pressed-plate chip, tape
strip, paired rule, paper card, photo mat) are used on nearly every screen — build them once as
components; their exact recipes are in README's "Design tokens" section.

## Order of work

Follow the milestones in `BUILD.md`. Short version: shell and tokens → catalog and gate against
a real API → player with real audio → the desk → offline → hardening. Each milestone should be
demoable on a phone before the next one starts.

## Security, plainly

The prototype checks phrases in the browser and prints them on screen. In production:

- Phrase verification happens **server-side**. Track data and signed audio URLs are returned only
  after a phrase check succeeds. Never send a locked record's tracks or file URLs to the client.
- Phrases are stored hashed, compared case-insensitively on normalized whitespace, and
  rate-limited per IP. A successful check sets a scoped, httpOnly, per-record cookie.
- The admin key becomes a real password (hashed, rate-limited) or a single-user OAuth login.
  Every admin endpoint is authorized server-side. Remove the on-screen hints.
- Audio is served from private storage behind short-lived signed URLs, not a public path.

## Settled by the owner

- **Masters are WAV**, uploaded through the desk. The design spec's `0.28 MB/s`
  estimate is exactly 24-bit/48kHz stereo, so assume 24/48 unless told otherwise.
- **Apple Lossless (.m4a) masters are accepted too**, and decoded in the
  browser by `src/desk/alac.ts` to the exact integers in the file, so the FLAC
  is as faithful as one made from a WAV. ALAC is a way in, not a format the
  site stores or streams: Safari already plays FLAC, and ALAC would be the
  same bytes in a second codec. Any other .m4a (AAC, FLAC, Opus, MP3) goes
  through the browser's own decoder; FLAC is recovered exactly, the lossy ones
  are labelled not lossless, and one the browser can't decode is refused by
  codec name.
- **Streaming is lossless — FLAC**, not WAV. FLAC decodes bit-identically and
  costs 58% of the bytes, so raw WAV streaming is strictly worse for the same
  result. ~10 MB/minute; a 42-minute album is ~422 MB per full play, all of it
  through a function because Blobs has no signed URLs. That is a bandwidth bill,
  not an engineering limit — roughly 240 album plays per 100 GB.
- **Offline is FLAC, falling back to MP3.** A lossless album is ~422 MB and iOS
  Safari will usually refuse or evict that. Desktop and Android keep lossless;
  an iPhone quietly gets the MP3 rather than a bookmark that lies. The
  `N of M tracks are on this device.` line reads the real Cache API either way.
  A kept track plays in the encoding the device kept it in; everything else
  streams as FLAC.
- **Downloads are MP3**, 320 kbps.
- **Transcoding happens in the owner's browser.** A dropped WAV is turned into
  FLAC and MP3 locally and only those upload, in 3 MB chunks. Netlify caps a
  function request body at a few megabytes and a 42-minute WAV is 727 MB, so the
  master never crosses the wire at all.

  Not ffmpeg.wasm, which this brief used to say: it is 64 MB unpacked for two
  codecs out of several hundred. libFLAC compiled to wasm (~240 KB) and a
  pure-JS MP3 encoder do the same job for about a hundredth of the download.
  The WAV is parsed directly rather than decoded through Web Audio, which can
  resample and returns floats — lossless has to mean the samples in the file.
- **Cover art is scaled in the owner's browser too**, to a 1400px long edge,
  and stored behind the same read check as the tracks — the design shows a
  sleeve on the album screen only, never the catalog. The re-encode also
  strips the EXIF a phone writes, which is where the location of the room the
  photo was taken in would otherwise be.
- **A record can be open to anyone, with no phrase.** The editor's "Open to
  anyone, no phrase" switch, off by default (`record.needs_phrase`, TRUE unless
  the owner flips it). The check lives in `canRead`, next to the cookie and
  the owner bypass, so it covers the album page, the audio, the cover and the
  formats alike; a draft stays unreachable whatever the switch says. An open
  record keeps its phrase, so switching it back locks it behind the phrase
  listeners already have, and an empty phrase still means "nobody gets in"
  rather than "everybody". The catalog shows an open record as Open, and its
  album page has no "lock it back".
- **Like counts are real but not social.** Persisted server-side, idempotent per
  device. Nobody is shown who else liked anything.
- **Tracks are spaced, not butted together.** With the Crossfade switch off —
  which is the default — a track's tail ramps down inside its own last 2
  seconds, three seconds of silence follow, and the next one ramps up over 1.6.
  With it on they overlap on the linear ramp instead and there is no silence.
  Nothing starts or stops at full volume either way, a tap on the transport
  included; the last track of a record is the one exception, because an ending
  that was mastered to end is not one to fade. Repeat-one loops through the same
  silence rather than snapping back to zero.

  The silence is *played*, not waited out: three seconds of silent WAV, and
  the next track starts on that clip's `ended`. The next file starts loading
  on the other element half a minute before the current one ends (three
  seconds of silence alone was not always time enough to wake the function and
  bring in the opening of a FLAC), and at the handover the silence loops on until the
  track is actually sounding. A locked iPhone suspends a page the moment
  nothing is playing — first a `setTimeout` gap, then a gap spent fetching a
  FLAC through a function that reads the whole blob before its first byte —
  and the next song waited for the screen to come on. So: nothing that moves
  the record forward may depend on a timer, and there is never a moment with
  nothing playing. Both elements are started inside the first tap, because
  iOS will not let an element start on its own until it has had one.
- **iPhone owns its volume.** iOS ignores `audio.volume`, so there the bar has
  no volume control, the Crossfade switch is hidden (two tracks at full level
  is not a fade), and ramps are skipped rather than run silently. Detected by
  writing and reading back, not by user agent.
- **Next and Previous while paused cue the track and stay paused**, on the bar,
  headphones and the lock screen alike. A track row is the explicit "play this".
- **The lock screen offers tracks, not ten-second skips.** `seekbackward` and
  `seekforward` are cleared, because on a phone they compete with previous and
  next for the same two buttons. Scrubbing (`seekto`) stays.
- **Up next shows only while shuffle is on.** In order, the track list already
  answers it.
- **`#log` on a record shows the player's own notes**, kept in memory only, for
  diagnosing playback on a real phone. Nothing is stored or sent.
- **`npm test`** runs the engine's tests against fake media elements and a
  hand-stepped clock. A change to the engine comes with a test.
- **Every ramp is eased, not linear.** A raised cosine, flat at both ends: a
  straight line changes volume at a constant rate, so it starts and stops moving
  abruptly even though the level never jumps, and that corner is the part a
  listener hears as the fade beginning. The crossfade is the exception and stays
  linear, because the design spec asks for linear there.
- **The repeat button has three states, in this order**: off, the whole album,
  this song, off again. The bar swaps to the `repeat-1` glyph on the second
  press, which is what distinguishes the last two.
- **Shuffle and repeat are gold when on, cream when off.** They are the only two
  controls that hold a state, so they are the only two that change colour, and
  the rest of the transport sits at the same cream as their off state. Brass
  gold, never amber — a toggle that glowed would be a second lit thing. The
  engaged glyph also carries a heavier stroke, and sits on a flat plate (a
  faint wash inside a 1px `--rule-accent` edge) with a brass dot beneath it, so
  the state does not rest on hue alone and reads in grayscale.

## Open questions for the owner

Ask before guessing:

- Should a phrase ever expire, or be revocable per person rather than per record?
- One owner forever, or will there be a second person at the desk?
