"use client";

import { useEffect, useRef, useState } from "react";

import { encodeFlac, encodeMp3, titleFromFilename } from "./encode";
import { M4aError, readM4a } from "./m4a";
import type { PcmAudio } from "./pcm";
import { parseWav, WavError } from "./wav";
import desk from "@/app/admin/desk.module.css";
import styles from "./upload.module.css";

/* A Netlify function's request body caps at a few megabytes. Three is
   comfortably inside that with room for headers, and a lossless track comes out
   at ten or so pieces. */
const CHUNK_BYTES = 3 * 1024 * 1024;

type Job = {
  name: string;
  stage: string;
  ratio: number;
  error?: string;
  done?: boolean;
  /** Said on completion when the source was already lossy. */
  note?: string;
};

function uploadId(): string {
  return Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
}

/**
 * Turn a master (WAV, or Apple Lossless in an .m4a) into the files the site
 * actually serves, here in the browser, and send only those.
 *
 * The master never leaves the machine. A 42-minute 24/48 WAV is about 727 MB;
 * the FLAC and MP3 derived from it are a fraction of that, and they are the two
 * the site needs. Doing it the other way around would mean chunking 727 MB
 * through a function just to transcode it and chunk the results back.
 */
export function Upload({
  recordId,
  onDone,
}: {
  recordId: string;
  onDone: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);

  /* Two guards over the whole page, not just the drop zone.

     The copy under this button says "Drop in WAV or Apple Lossless (M4A)
     masters", and dropping one
     anywhere the page does not claim it makes the browser navigate away and
     open the file instead — off the desk, mid-upload, taking every job in
     flight with it. Cancelling the default everywhere means a miss does
     nothing at all, which is the least a miss should do. */
  useEffect(() => {
    const swallow = (e: DragEvent) => e.preventDefault();
    window.addEventListener("dragover", swallow);
    window.addEventListener("drop", swallow);
    return () => {
      window.removeEventListener("dragover", swallow);
      window.removeEventListener("drop", swallow);
    };
  }, []);

  /* And an encode is minutes of work that exists nowhere else: the WAV is
     still on the owner's disk, but the FLAC and the MP3 being made from it are
     only here. A reload halfway through starts the whole thing again. */
  useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  function update(index: number, patch: Partial<Job>) {
    setJobs((prev) => prev.map((j, i) => (i === index ? { ...j, ...patch } : j)));
  }

  async function send(
    trackId: string,
    format: "flac" | "mp3",
    bytes: Uint8Array,
    seconds: number,
    index: number,
  ) {
    const id = uploadId();
    const chunks = Math.ceil(bytes.byteLength / CHUNK_BYTES);

    for (let i = 0; i < chunks; i++) {
      const slice = bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
      const res = await fetch(
        `/api/admin/records/${recordId}/tracks/${trackId}/audio?upload=${id}&chunk=${i}`,
        {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          body: slice as BodyInit,
        },
      );
      if (!res.ok) throw new Error(`Upload stopped at piece ${i + 1} of ${chunks}.`);
      update(index, {
        stage: `Sending ${format.toUpperCase()}`,
        ratio: (i + 1) / chunks,
      });
    }

    const res = await fetch(
      `/api/admin/records/${recordId}/tracks/${trackId}/audio`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ upload: id, chunks, format, seconds }),
      },
    );
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body?.error ?? "The upload couldn't be finished.");
    }
  }

  /**
   * A dropped file that could be a master: a WAV or an M4A.
   *
   * Checked by extension rather than by type: a browser reports a .wav as
   * audio/wav, audio/x-wav, audio/wave or nothing at all depending on the
   * platform, and an .m4a as audio/mp4, audio/x-m4a or nothing, and the
   * readers will say soon enough if the bytes disagree.
   */
  function mastersOnly(list: File[]): File[] {
    return list.filter((file) => /\.(wav|m4a)$/i.test(file.name));
  }

  /**
   * Read a master into samples. Which reader is decided by the bytes, not the
   * name: a WAV opens with RIFF, and anything else is tried as an M4A.
   */
  async function read(
    file: File,
    index: number,
  ): Promise<{ audio: PcmAudio; lossless: boolean; format: string }> {
    const buffer = await file.arrayBuffer();
    const head = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
    if (String.fromCharCode(...head) === "RIFF") {
      return { audio: parseWav(buffer), lossless: true, format: "WAV" };
    }
    const audio = await readM4a(buffer, (p) => update(index, { ...p }));
    return { audio, lossless: audio.lossless, format: audio.format };
  }

  async function handle(files: File[] | FileList) {
    setBusy(true);
    const list = Array.from(files);
    setJobs(list.map((f) => ({ name: f.name, stage: "Reading", ratio: 0 })));

    for (let i = 0; i < list.length; i++) {
      const file = list[i];
      try {
        update(i, { stage: "Reading", ratio: 0 });
        const { audio, lossless, format } = await read(file, i);

        // The track row comes first so both encodings have somewhere to land,
        // and so a failure halfway leaves a visible row rather than nothing.
        const created = await fetch(`/api/admin/records/${recordId}/tracks`, {
          method: "POST",
        });
        if (!created.ok) throw new Error("Couldn't add the track.");
        const { id: trackId } = await created.json();

        await fetch(`/api/admin/records/${recordId}/tracks/${trackId}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: titleFromFilename(file.name),
            length: String(Math.round(audio.seconds)),
          }),
        });

        const flac = await encodeFlac(audio, (p) => update(i, { ...p }));
        await send(trackId, "flac", flac, audio.seconds, i);

        const mp3 = await encodeMp3(audio, (p) => update(i, { ...p }));
        await send(trackId, "mp3", mp3, audio.seconds, i);

        update(i, {
          stage: "Done",
          ratio: 1,
          done: true,
          // A FLAC made from AAC (or Opus, or MP3) is a faithful copy of
          // something already lossy. Worth saying, once, where the owner will
          // see it.
          note: lossless ? undefined : `Done, from ${format}, so not lossless`,
        });
        onDone();
      } catch (e) {
        update(i, {
          stage: "Stopped",
          ratio: 0,
          error:
            e instanceof WavError || e instanceof M4aError
              ? e.message
              : e instanceof Error
                ? e.message
                : "Something went wrong with that file.",
        });
      }
    }

    setBusy(false);
    if (input.current) input.current.value = "";
  }

  return (
    <div
      className={`${styles.wrap} ${over ? styles.wrapOver : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        if (!busy) setOver(true);
      }}
      onDragLeave={(e) => {
        // Only when the pointer has actually left this element, not when it
        // has merely crossed onto the label or the job list inside it.
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (busy) return;
        const masters = mastersOnly(Array.from(e.dataTransfer.files));
        if (masters.length === 0) {
          setJobs([
            {
              name: "That wasn't a WAV or an M4A",
              stage: "Stopped",
              ratio: 0,
              error: "Masters come in as WAV or Apple Lossless M4A. Nothing else is handled here.",
            },
          ]);
          return;
        }
        void handle(masters);
      }}
    >
      <input
        ref={input}
        type="file"
        accept=".wav,.m4a,audio/wav,audio/x-wav,audio/wave,audio/mp4,audio/x-m4a,audio/m4a"
        multiple
        className={styles.fileInput}
        id="audio-files"
        disabled={busy}
        onChange={(e) => {
          if (e.target.files?.length) void handle(e.target.files);
        }}
      />
      <label htmlFor="audio-files" className={desk.secondaryButton} data-disabled={busy}>
        {busy ? "Working…" : "Upload audio"}
      </label>

      <p className={styles.explain}>
        Drop in WAV or Apple Lossless (M4A) masters. Your browser makes the FLAC
        the site plays and the MP3 people download — the master itself never
        leaves this machine.
      </p>

      {jobs.length > 0 && (
        <ul className={styles.jobs}>
          {jobs.map((job, i) => (
            <li key={`${job.name}-${i}`} className={styles.job}>
              <span className={styles.jobName}>{job.name}</span>
              <span className={job.error ? styles.jobError : styles.jobStage}>
                {job.error ??
                  (job.done ? (job.note ?? "Done") : `${job.stage} ${Math.round(job.ratio * 100)}%`)}
              </span>
              {!job.error && !job.done && (
                <span className={styles.meter} aria-hidden="true">
                  <span
                    className={styles.meterFill}
                    style={{ width: `${Math.round(job.ratio * 100)}%` }}
                  />
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
