import { put } from "@vercel/blob";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
// Allow large video uploads (up to ~100 MB on the form). Note: Vercel Hobby
// serverless functions have a hard request-body limit of 4.5 MB. For files
// above that, switch to client-side uploads via @vercel/blob/client.
export const maxDuration = 60;

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

export async function POST(request: Request) {
  try {
    if (!process.env.BLOB_READ_WRITE_TOKEN) {
      return NextResponse.json(
        {
          error:
            "BLOB_READ_WRITE_TOKEN is not configured. Add a Vercel Blob store to this project.",
        },
        { status: 500 },
      );
    }

    const form = await request.formData();
    const file = form.get("file");
    const fileType = (form.get("fileType") as string | null) ?? "image";

    if (!(file instanceof File)) {
      return NextResponse.json(
        { error: "No file provided." },
        { status: 400 },
      );
    }

    const limit = fileType === "video" ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
    if (file.size > limit) {
      const mb = Math.round(limit / (1024 * 1024));
      return NextResponse.json(
        { error: `File too large. Max ${mb} MB for ${fileType}.` },
        { status: 413 },
      );
    }

    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
    const key = `${fileType}/${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}-${safeName}`;

    const blob = await put(key, file, {
      access: "public",
      contentType: file.type || undefined,
      addRandomSuffix: false,
    });

    return NextResponse.json({ url: blob.url });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Upload failed.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
