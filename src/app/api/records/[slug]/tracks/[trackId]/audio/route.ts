import { getTrackAsset } from "@/data/catalog";
import { streamAudio, type AudioFormat } from "@/data/storage";

export const dynamic = "force-dynamic";

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const TRACK_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FORMATS: AudioFormat[] = ["flac", "mp3"];

/**
 * The most one response carries: about 45 seconds of lossless audio.
 *
 * A media element asks for "the rest of the file" (`bytes=0-`) and reads it as
 * slowly as the song plays, so an open-ended answer held a function open for
 * the length of a track, through a connection a locked phone was free to drop.
 * In the logs those ran past a minute and a half. A smaller piece is a request
 * that finishes, and a 206 shorter than asked for is ordinary: every browser
 * asks again for the next piece when it wants it. A dropped one costs eight
 * megabytes to fetch again, not the whole song.
 */
const MAX_PIECE = 8 * 1024 * 1024;

/**
 * One track's audio.
 *
 * Range support is not an optimisation here — it is what makes seeking work at
 * all. Browsers request a byte range when you drag the scrub bar, and an
 * endpoint that answers 200-with-everything forces the element to refetch the
 * whole track to move the playhead.
 *
 * `wav` is deliberately not servable. The master is archival; streaming it
 * would cost 1.7x the bytes of the FLAC for audio that decodes identically.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string; trackId: string }> },
) {
  const { slug, trackId } = await params;
  if (!SLUG.test(slug) || !TRACK_ID.test(trackId)) {
    return new Response("Not found", { status: 404 });
  }

  const requested = new URL(request.url).searchParams.get("format") ?? "flac";
  const format = FORMATS.find((f) => f === requested);
  if (!format) return new Response("Not found", { status: 404 });

  // Checks the unlock cookie, that the track belongs to this record, and that
  // it is not hidden. A locked record answers exactly like a missing one.
  const asset = await getTrackAsset(slug, trackId, format);
  if (!asset) return new Response("Not found", { status: 404 });

  // The size recorded when the file was stored, so nothing has to be read to
  // know it. Every answer below streams; none waits for the whole file.
  const total = asset.bytes;
  const range = request.headers.get("range");

  const common: Record<string, string> = {
    "content-type": asset.mimeType,
    "accept-ranges": "bytes",
    // Private: this is one listener's authorized copy and must never be held by
    // a shared cache. immutable because a track's bytes never change in place —
    // a re-upload writes a new key.
    "cache-control": "private, max-age=31536000, immutable",
  };

  if (!range) {
    // A plain download asks for everything and gets everything, streamed.
    const body = await streamAudio(asset.blobKey, 0, total - 1);
    if (!body) return new Response("Not found", { status: 404 });
    return new Response(body, {
      status: 200,
      headers: { ...common, "content-length": String(total) },
    });
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!match) {
    return new Response(null, {
      status: 416,
      headers: { ...common, "content-range": `bytes */${total}` },
    });
  }

  const [, rawStart, rawEnd] = match;
  let start: number;
  let end: number;

  if (rawStart === "") {
    // A suffix range — "bytes=-1024" means the last 1024 bytes. Some players
    // use it to read trailing metadata before deciding to stream.
    const len = Number(rawEnd);
    if (!Number.isFinite(len) || len <= 0) {
      return new Response(null, {
        status: 416,
        headers: { ...common, "content-range": `bytes */${total}` },
      });
    }
    start = Math.max(0, total - len);
    end = total - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? total - 1 : Number(rawEnd);
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
    return new Response(null, {
      status: 416,
      headers: { ...common, "content-range": `bytes */${total}` },
    });
  }

  end = Math.min(end, total - 1, start + MAX_PIECE - 1);
  const body = await streamAudio(asset.blobKey, start, end);
  if (!body) return new Response("Not found", { status: 404 });

  return new Response(body, {
    status: 206,
    headers: {
      ...common,
      "content-length": String(end - start + 1),
      "content-range": `bytes ${start}-${end}/${total}`,
    },
  });
}
