"use client";

import { upload } from "@vercel/blob/client";
import { useCallback, useRef, useState } from "react";

async function readJsonOrError(res: Response): Promise<{
  ok: boolean;
  data: Record<string, unknown> | null;
  errorText: string | null;
}> {
  const text = await res.text();
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    return { ok: res.ok, data, errorText: null };
  } catch {
    return {
      ok: res.ok,
      data: null,
      errorText:
        text.slice(0, 200) ||
        `Server returned HTTP ${res.status} with no body.`,
    };
  }
}

type ModelKey = "kling-2.6-std" | "kling-2.6-pro" | "kling-3-std" | "kling-3-pro";

const MODELS: Record<
  ModelKey,
  { label: string; createUrl: string; statusUrl: string }
> = {
  "kling-2.6-std": {
    label: "Kling 2.6 Standard",
    createUrl:
      "https://api.magnific.com/v1/ai/video/kling-v2-6-motion-control-std",
    statusUrl:
      "https://api.magnific.com/v1/ai/image-to-video/kling-v2-6/{taskId}",
  },
  "kling-2.6-pro": {
    label: "Kling 2.6 Pro",
    createUrl:
      "https://api.magnific.com/v1/ai/video/kling-v2-6-motion-control-pro",
    statusUrl:
      "https://api.magnific.com/v1/ai/image-to-video/kling-v2-6/{taskId}",
  },
  "kling-3-std": {
    label: "Kling 3 Standard",
    createUrl:
      "https://api.magnific.com/v1/ai/video/kling-v3-motion-control-std",
    statusUrl:
      "https://api.magnific.com/v1/ai/video/kling-v3-motion-control-std/{taskId}",
  },
  "kling-3-pro": {
    label: "Kling 3 Pro",
    createUrl:
      "https://api.magnific.com/v1/ai/video/kling-v3-motion-control-pro",
    statusUrl:
      "https://api.magnific.com/v1/ai/video/kling-v3-motion-control-pro/{taskId}",
  },
};

const MODEL_KEYS = Object.keys(MODELS) as ModelKey[];

const ORIENTATIONS = [
  { value: "video", label: "Video (default)" },
  { value: "image", label: "Image" },
];

const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|m3u8)/i;
const VIDEO_HINT_RE = /video|output|result|download/i;

function findVideoUrl(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  const direct = [
    d.video_url,
    d.output_url,
    d.result_url,
    d.url,
    d.download_url,
    Array.isArray(d.output) ? d.output[0] : undefined,
    Array.isArray(d.outputs) ? d.outputs[0] : undefined,
    (d.data as Record<string, unknown> | undefined)?.output &&
      Array.isArray((d.data as Record<string, unknown>).output)
      ? ((d.data as Record<string, unknown>).output as unknown[])[0]
      : undefined,
    (d.result as Record<string, unknown> | undefined)?.output &&
      Array.isArray((d.result as Record<string, unknown>).output)
      ? ((d.result as Record<string, unknown>).output as unknown[])[0]
      : undefined,
    (d.data as Record<string, unknown> | undefined)?.video_url,
    (d.result as Record<string, unknown> | undefined)?.video_url,
    (d.data as Record<string, unknown> | undefined)?.url,
    (d.result as Record<string, unknown> | undefined)?.url,
  ];
  for (const v of direct) {
    if (typeof v === "string" && v.startsWith("http")) return v;
  }
  return deepScan(data, 0);
}

function deepScan(value: unknown, depth: number): string | null {
  if (depth > 6) return null;
  if (typeof value === "string") {
    try {
      const u = new URL(value);
      if (VIDEO_EXT_RE.test(u.pathname) || VIDEO_HINT_RE.test(u.pathname))
        return value;
    } catch {
      // ignore
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (const v of value) {
      const r = deepScan(v, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (value && typeof value === "object") {
    const priority = [
      "video_url",
      "output_url",
      "result_url",
      "url",
      "download_url",
    ];
    const obj = value as Record<string, unknown>;
    for (const k of priority) {
      if (obj[k]) {
        const r = deepScan(obj[k], depth + 1);
        if (r) return r;
      }
    }
    for (const k of Object.keys(obj)) {
      if (priority.includes(k)) continue;
      const r = deepScan(obj[k], depth + 1);
      if (r) return r;
    }
  }
  return null;
}

type Status = "idle" | "uploading" | "generating" | "polling" | "done" | "error";

export default function Page() {
  const [apiKey, setApiKey] = useState("");
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoPreview, setVideoPreview] = useState<string | null>(null);
  const [model, setModel] = useState<ModelKey>(MODEL_KEYS[0]);
  const [prompt, setPrompt] = useState("");
  const [orientation, setOrientation] = useState("video");
  const [cfgScale, setCfgScale] = useState(0.5);
  const [status, setStatus] = useState<Status>("idle");
  const [progress, setProgress] = useState(0);
  const [progressLabel, setProgressLabel] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [rawResponse, setRawResponse] = useState<unknown>(null);
  const [showRaw, setShowRaw] = useState(false);

  const uploadedImageUrl = useRef<string | null>(null);
  const uploadedVideoUrl = useRef<string | null>(null);
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollCount = useRef(0);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);

  const cleanupBlobs = useCallback(async () => {
    const urls = [
      uploadedImageUrl.current,
      uploadedVideoUrl.current,
    ].filter(Boolean) as string[];
    if (urls.length === 0) return;
    uploadedImageUrl.current = null;
    uploadedVideoUrl.current = null;
    try {
      await fetch("/api/delete-blob", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ urls }),
      });
    } catch {
      // ignore
    }
  }, []);

  const stopPolling = useCallback(() => {
    if (pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
  }, []);

  const stopTimeout = useCallback(() => {
    if (pollTimeoutRef.current) {
      clearTimeout(pollTimeoutRef.current);
      pollTimeoutRef.current = null;
    }
  }, []);

  const startPolling = useCallback(
    (taskId: string, modelKey: ModelKey, key: string) => {
      stopPolling();
      pollCount.current = 0;
      pollTimeoutRef.current = setTimeout(async () => {
        stopPolling();
        await cleanupBlobs();
        setStatus("error");
        setErrorMessage(
          "Task timed out after 20 minutes. Reference files have been cleaned up.",
        );
        setProgress(0);
      }, 20 * 60 * 1000);

      pollIntervalRef.current = setInterval(async () => {
        try {
          pollCount.current += 1;
          const pct = Math.min(65 + 2 * pollCount.current, 95);
          setProgress(pct);
          setProgressLabel(`Polling result... ${pct}%`);
          const res = await fetch("/api/task-status", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ apiKey: key, model: modelKey, taskId }),
          });
          const parsed = await readJsonOrError(res);
          const data = parsed.data ?? {};
          if (parsed.data) setRawResponse(parsed.data);
          if (!parsed.ok) {
            stopPolling();
            stopTimeout();
            await cleanupBlobs();
            setStatus("error");
            setErrorMessage(
              (data.error as string | undefined) ||
                parsed.errorText ||
                "Status check failed.",
            );
            setProgress(0);
            return;
          }
          const url = findVideoUrl(data);
          if (url) {
            stopPolling();
            stopTimeout();
            await cleanupBlobs();
            setResultUrl(url);
            setStatus("done");
            setProgress(100);
            setProgressLabel("Done! 100%");
            return;
          }
          const pickStatus = (v: unknown): string | undefined => {
            if (v && typeof v === "object") {
              const s = (v as Record<string, unknown>).status;
              if (typeof s === "string") return s;
            }
            return undefined;
          };
          const taskStatus = (
            pickStatus(data) ??
            pickStatus(data.data) ??
            pickStatus(data.result) ??
            pickStatus(data.task) ??
            ""
          ).toLowerCase();
          if (["failed", "error", "cancelled"].includes(taskStatus)) {
            stopPolling();
            stopTimeout();
            await cleanupBlobs();
            setStatus("error");
            setErrorMessage(
              `Task ${taskStatus}. Check raw response for details.`,
            );
            setProgress(0);
          }
        } catch (err) {
          stopPolling();
          stopTimeout();
          await cleanupBlobs();
          setStatus("error");
          setErrorMessage(
            err instanceof Error ? err.message : "Polling error.",
          );
          setProgress(0);
        }
      }, 5000);
    },
    [cleanupBlobs, stopPolling, stopTimeout],
  );

  const handleGenerate = async () => {
    setErrorMessage("");
    setResultUrl(null);
    setRawResponse(null);
    setShowRaw(false);
    uploadedImageUrl.current = null;
    uploadedVideoUrl.current = null;

    if (!apiKey.trim()) {
      setErrorMessage("API key is required.");
      return;
    }
    if (!imageFile) {
      setErrorMessage("Please upload a reference image.");
      return;
    }
    if (!videoFile) {
      setErrorMessage("Please upload a reference video.");
      return;
    }
    if (!model) {
      setErrorMessage("Please select a model.");
      return;
    }

    try {
      setStatus("uploading");
      setProgress(5);
      setProgressLabel("Uploading image... 5%");

      const imgBlob = await upload(imageFile.name, imageFile, {
        access: "public",
        handleUploadUrl: "/api/upload",
        clientPayload: JSON.stringify({ kind: "image" }),
      });
      uploadedImageUrl.current = imgBlob.url;

      setProgress(30);
      setProgressLabel("Uploading video... 30%");

      const vidBlob = await upload(videoFile.name, videoFile, {
        access: "public",
        handleUploadUrl: "/api/upload",
        clientPayload: JSON.stringify({ kind: "video" }),
      });
      uploadedVideoUrl.current = vidBlob.url;

      setProgress(55);
      setProgressLabel("Sending to Magnific... 55%");
      setStatus("generating");

      const genRes = await fetch("/api/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiKey,
          model,
          image_url: imgBlob.url,
          video_url: vidBlob.url,
          prompt,
          character_orientation: orientation,
          cfg_scale: cfgScale,
        }),
      });
      const genParsed = await readJsonOrError(genRes);
      if (genParsed.data) setRawResponse(genParsed.data);
      if (!genParsed.ok) {
        const errMsg =
          (genParsed.data?.error as string | undefined) ||
          genParsed.errorText ||
          "Generation request failed.";
        throw new Error(errMsg);
      }
      const genData = genParsed.data ?? {};
      if (!genData.taskId)
        throw new Error("No taskId returned. Check raw response.");

      setProgress(65);
      setProgressLabel("Task created, waiting for result... 65%");
      setStatus("polling");
      startPolling(
        genData.taskId as string,
        ((genData.model as ModelKey | undefined) || model) as ModelKey,
        apiKey,
      );
    } catch (err) {
      stopPolling();
      stopTimeout();
      await cleanupBlobs();
      setStatus("error");
      setErrorMessage(
        err instanceof Error ? err.message : "An unexpected error occurred.",
      );
      setProgress(0);
    }
  };

  const isProcessing =
    status === "uploading" || status === "generating" || status === "polling";

  return (
    <main className="min-h-screen bg-[#0a0a0a] text-[#f5f5f0] py-8 px-4">
      <div className="max-w-2xl mx-auto space-y-4">
        <div className="card card-yellow p-6 text-center">
          <h1 className="text-3xl font-black tracking-tight text-[#F5C518] mb-2">
            SAKEN GEAL-GEOL
          </h1>
          <p className="text-sm text-[#888878]">
            motion control generator by{" "}
            <span className="text-[#F5C518] font-semibold">SAKURA</span>
          </p>
          <a
            href="https://www.facebook.com/S4QR4"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-block mt-1 text-xs text-[#F5C518] hover:text-[#FFD84D] underline underline-offset-2 transition-colors"
          >
            follow FB: facebook.com/S4QR4
          </a>
        </div>

        <div className="card p-4 space-y-2">
          <Label text="API Key" hint="Magnific / Freepik API key — not stored anywhere" />
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="sk-mag-..."
            autoComplete="off"
            className="w-full bg-[#0f0f0f] border border-[#2a2a1a] focus:border-[#F5C518] rounded-xl px-4 py-3 text-sm text-[#f5f5f0] placeholder:text-[#444438] outline-none transition-colors"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="card p-4 space-y-2">
            <Label
              text="Reference Image"
              hint="JPG, PNG, WebP · max 15 MB"
            />
            <DropZone
              accept="image/jpeg,image/jpg,image/png,image/webp"
              preview={imagePreview}
              previewType="image"
              label="Click or drag image here"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) {
                  setImageFile(f);
                  setImagePreview(URL.createObjectURL(f));
                }
              }}
              inputRef={imageInputRef}
              fileName={imageFile?.name}
            />
          </div>
          <div className="card p-4 space-y-2">
            <Label
              text="Reference Video"
              hint="MP4, MOV, WebM · max 100 MB"
            />
            <DropZone
              accept="video/mp4,video/quicktime,video/webm,video/x-m4v"
              preview={videoPreview}
              previewType="video"
              label="Click or drag video here"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) {
                  setVideoFile(f);
                  setVideoPreview(URL.createObjectURL(f));
                }
              }}
              inputRef={videoInputRef}
              fileName={videoFile?.name}
            />
          </div>
        </div>

        <div className="card p-4 space-y-2">
          <Label text="Model" />
          <div className="relative">
            <select
              value={model}
              onChange={(e) => setModel(e.target.value as ModelKey)}
              className="w-full bg-[#0f0f0f] border border-[#2a2a1a] focus:border-[#F5C518] rounded-xl px-4 py-3 text-sm text-[#f5f5f0] outline-none appearance-none cursor-pointer transition-colors"
            >
              {MODEL_KEYS.map((k) => (
                <option key={k} value={k}>
                  {MODELS[k].label}
                </option>
              ))}
            </select>
            <Chevron />
          </div>
        </div>

        <div className="card p-4 space-y-2">
          <Label text="Prompt" hint="Optional" />
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="e.g. The character walks forward slowly..."
            rows={3}
            className="w-full bg-[#0f0f0f] border border-[#2a2a1a] focus:border-[#F5C518] rounded-xl px-4 py-3 text-sm text-[#f5f5f0] placeholder:text-[#444438] outline-none resize-none transition-colors"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="card p-4 space-y-2">
            <Label text="Character Orientation" />
            <div className="relative">
              <select
                value={orientation}
                onChange={(e) => setOrientation(e.target.value)}
                className="w-full bg-[#0f0f0f] border border-[#2a2a1a] focus:border-[#F5C518] rounded-xl px-4 py-3 text-sm text-[#f5f5f0] outline-none appearance-none cursor-pointer transition-colors"
              >
                {ORIENTATIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <Chevron />
            </div>
          </div>
          <div className="card p-4 space-y-2">
            <Label
              text="CFG Scale"
              hint={`${cfgScale.toFixed(2)} · 0 = free, 1 = strict`}
            />
            <div className="flex items-center gap-3 pt-1">
              <span className="text-xs text-[#888878]">0</span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={cfgScale}
                onChange={(e) => setCfgScale(parseFloat(e.target.value))}
                className="flex-1 h-2 rounded-full cursor-pointer"
              />
              <span className="text-xs text-[#888878]">1</span>
            </div>
          </div>
        </div>

        {errorMessage && (
          <div className="card border-red-900/60 bg-red-950/30 px-4 py-3 text-red-400 text-sm">
            {errorMessage}
          </div>
        )}

        {isProcessing && (
          <div className="card card-yellow p-4 space-y-2">
            <div className="flex items-center gap-2 mb-2">
              <PulseDots />
              <span className="text-xs text-[#888878]">
                {progressLabel.replace(/\s*\d+%$/, "")}
              </span>
            </div>
            <div className="progress-bar-track">
              <div className="progress-bar-indeterminate" />
            </div>
          </div>
        )}

        {status === "done" && (
          <div className="card card-yellow p-4 space-y-2">
            <span className="text-xs text-[#F5C518] font-medium">
              Video ready!
            </span>
            <div className="progress-bar-track">
              <div className="progress-bar-fill" />
            </div>
          </div>
        )}

        <button
          onClick={handleGenerate}
          disabled={isProcessing}
          className="w-full py-4 rounded-xl font-black text-sm tracking-wide transition-all bg-[#F5C518] hover:bg-[#FFD84D] disabled:opacity-40 disabled:cursor-not-allowed text-black shadow-lg shadow-[#F5C518]/10"
        >
          {isProcessing ? "Processing..." : "Generate Video"}
        </button>

        {resultUrl && <ResultPanel url={resultUrl} />}

        {rawResponse !== null && (
          <div className="card overflow-hidden">
            <button
              onClick={() => setShowRaw((v) => !v)}
              className="w-full flex items-center justify-between px-4 py-3 text-xs text-[#888878] hover:text-[#F5C518] transition-colors"
            >
              <span>Raw API Response</span>
              <span>{showRaw ? "▲ Hide" : "▼ Show"}</span>
            </button>
            {showRaw && (
              <pre className="px-4 pb-4 text-xs text-[#888878] overflow-x-auto scrollbar-thin whitespace-pre-wrap break-all max-h-64">
                {JSON.stringify(rawResponse, null, 2)}
              </pre>
            )}
          </div>
        )}

        <div className="pb-4" />
      </div>
      <style jsx global>{`
        .pulse-dot {
          animation: pulse 1.2s ease-in-out infinite;
        }
      `}</style>
    </main>
  );
}

function Label({ text, hint }: { text: string; hint?: string }) {
  return (
    <div className="flex items-baseline gap-2">
      <span className="text-xs font-bold text-[#888878] uppercase tracking-wider">
        {text}
      </span>
      {hint && <span className="text-xs text-[#444438]">{hint}</span>}
    </div>
  );
}

function Chevron() {
  return (
    <div className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2">
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
        <path
          d="M2 4L6 8L10 4"
          stroke="#888878"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </div>
  );
}

function UploadIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="28"
      height="28"
      viewBox="0 0 24 24"
      fill="none"
      stroke="#3a3200"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
    </svg>
  );
}

function PulseDots() {
  return (
    <span className="flex gap-1 items-center">
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="w-1.5 h-1.5 rounded-full bg-[#F5C518]"
          style={{
            animation: `pulse 1.2s ease-in-out ${i * 0.2}s infinite`,
          }}
        />
      ))}
    </span>
  );
}

function DropZone({
  accept,
  preview,
  previewType,
  label,
  onChange,
  inputRef,
  fileName,
}: {
  accept: string;
  preview: string | null;
  previewType: "image" | "video";
  label: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  inputRef: React.RefObject<HTMLInputElement>;
  fileName?: string;
}) {
  return (
    <div
      className="relative group cursor-pointer rounded-xl border border-dashed border-[#2a2a1a] hover:border-[#F5C518]/50 transition-colors overflow-hidden bg-[#0f0f0f]"
      style={{ minHeight: 140 }}
      onClick={() => inputRef.current?.click()}
    >
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        onChange={onChange}
        className="hidden"
      />
      {preview ? (
        previewType === "image" ? (
          <div
            className="relative w-full h-full"
            style={{ minHeight: 140 }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={preview}
              alt="Preview"
              className="w-full h-full object-cover"
              style={{ maxHeight: 200 }}
            />
            <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
              <span className="text-xs text-[#F5C518] font-bold">Change</span>
            </div>
          </div>
        ) : (
          <div className="relative w-full" style={{ minHeight: 140 }}>
            <video
              src={preview}
              className="w-full"
              style={{ maxHeight: 200 }}
              muted
              playsInline
            />
            <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
              <span className="text-xs text-[#F5C518] font-bold">Change</span>
            </div>
          </div>
        )
      ) : (
        <div className="flex flex-col items-center justify-center h-full py-8 gap-2">
          <UploadIcon />
          <p className="text-xs text-[#444438] text-center px-2">{label}</p>
        </div>
      )}
      {fileName && (
        <div className="absolute bottom-0 left-0 right-0 bg-black/70 px-2 py-1">
          <p className="text-xs text-[#888878] truncate">{fileName}</p>
        </div>
      )}
    </div>
  );
}

function ResultPanel({ url }: { url: string }) {
  const [tab, setTab] = useState<"preview" | "download">("preview");
  const [downloading, setDownloading] = useState(false);

  const download = async () => {
    setDownloading(true);
    try {
      const res = await fetch(url);
      const blob = await res.blob();
      const ext = url.split("?")[0].split(".").pop() || "mp4";
      const name = `saken-geal-geol-${Date.now()}.${ext}`;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch {
      window.open(url, "_blank");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="card card-yellow overflow-hidden">
      <div className="flex border-b border-[#2a2a1a]">
        {(["preview", "download"] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`flex-1 py-3 text-xs font-bold uppercase tracking-wider transition-colors ${
              tab === t
                ? "text-[#F5C518] border-b-2 border-[#F5C518] bg-[#1c1c0a]"
                : "text-[#888878] hover:text-[#F5C518]"
            }`}
          >
            {t === "preview" ? "Preview" : "Download Media"}
          </button>
        ))}
      </div>
      <div className="p-4">
        {tab === "preview" && (
          <video
            src={url}
            controls
            playsInline
            className="w-full rounded-xl bg-black"
          />
        )}
        {tab === "download" && (
          <div className="flex flex-col items-center gap-4 py-6">
            <div className="w-16 h-16 rounded-2xl bg-[#1c1c0a] border border-[#3a3200] flex items-center justify-center">
              <svg
                width="28"
                height="28"
                viewBox="0 0 24 24"
                fill="none"
                stroke="#F5C518"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
            </div>
            <div className="text-center">
              <p className="text-sm font-bold text-[#f5f5f0] mb-1">
                Download Result Video
              </p>
              <p className="text-xs text-[#888878]">
                Video will be saved to your device
              </p>
            </div>
            <div className="flex flex-col gap-2 w-full max-w-xs">
              <button
                onClick={download}
                disabled={downloading}
                className="w-full py-3 rounded-xl font-black text-sm bg-[#F5C518] hover:bg-[#FFD84D] disabled:opacity-50 text-black transition-colors flex items-center justify-center gap-2"
              >
                {downloading ? (
                  <>
                    <PulseDots />
                    <span>Downloading...</span>
                  </>
                ) : (
                  "Download Video"
                )}
              </button>
              <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="w-full py-3 rounded-xl font-bold text-xs text-center text-[#888878] hover:text-[#F5C518] border border-[#2a2a1a] hover:border-[#F5C518] transition-colors"
              >
                Open in New Tab ↗
              </a>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
