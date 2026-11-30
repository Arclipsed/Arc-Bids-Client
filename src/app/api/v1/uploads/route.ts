import { NextRequest, NextResponse } from "next/server";
import { del, list, put } from "@vercel/blob";
import { authenticateSpacetimeApiKey } from "@/lib/spacetime-http";

const ALLOWED_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

const MAX_BYTES = 4 * 1024 * 1024; // 4 MB (fits within Vercel's 4.5 MB serverless body limit)
const MAX_LIST_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 50;
const MAX_DELETE_URLS = 50;

function getOwnerPrefix(identity: string): string {
  const safeId = identity.replace(/[^a-zA-Z0-9_-]/g, "");
  return `lots/${safeId}/`;
}

function isOwnedBlobUrl(rawUrl: string, ownerPrefix: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== "https:" ||
      !parsed.hostname.endsWith(".blob.vercel-storage.com")
    ) {
      return false;
    }
    const normalizedPath = parsed.pathname.replace(/^\/+/, "");
    return normalizedPath.startsWith(ownerPrefix);
  } catch {
    return false;
  }
}

export async function GET(req: NextRequest) {
  const auth = await authenticateSpacetimeApiKey(req);
  if (!auth.ok) return auth.response;

  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return NextResponse.json(
      { error: "Blob storage is not configured." },
      { status: 500 }
    );
  }

  const limitParam = req.nextUrl.searchParams.get("limit");
  let limit = DEFAULT_LIST_LIMIT;
  if (limitParam !== null) {
    const parsed = Number.parseInt(limitParam, 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > MAX_LIST_LIMIT) {
      return NextResponse.json(
        { error: `limit must be an integer between 1 and ${MAX_LIST_LIMIT}.` },
        { status: 400 }
      );
    }
    limit = parsed;
  }

  const cursor = req.nextUrl.searchParams.get("cursor") || undefined;
  const ownerPrefix = getOwnerPrefix(auth.identity);

  try {
    const result = await list({
      prefix: ownerPrefix,
      limit,
      cursor,
    });

    return NextResponse.json({
      uploads: result.blobs.map((blob) => ({
        url: blob.url,
        pathname: blob.pathname,
        size: blob.size,
        uploadedAt: blob.uploadedAt.toISOString(),
      })),
      hasMore: result.hasMore,
      cursor: result.cursor ?? null,
    });
  } catch {
    return NextResponse.json(
      { error: "Failed to list uploaded images." },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const auth = await authenticateSpacetimeApiKey(req);
  if (!auth.ok) return auth.response;

  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return NextResponse.json(
      { error: "Blob storage is not configured." },
      { status: 500 }
    );
  }

  let formData: FormData;
  try {
    formData = await req.formData();
  } catch {
    return NextResponse.json(
      { error: "Expected multipart/form-data request body with a 'file' field." },
      { status: 400 }
    );
  }

  const file = formData.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json(
      { error: "No file uploaded. Provide an image in the 'file' form field." },
      { status: 400 }
    );
  }

  if (file.size === 0) {
    return NextResponse.json(
      { error: "Uploaded file is empty." },
      { status: 400 }
    );
  }

  const defaultExt = ALLOWED_TYPES[file.type];
  if (!defaultExt) {
    return NextResponse.json(
      { error: "Unsupported image type. Use JPEG, PNG, WebP, GIF, or AVIF." },
      { status: 400 }
    );
  }

  if (file.size > MAX_BYTES) {
    return NextResponse.json(
      { error: "Image must be 4 MB or smaller." },
      { status: 413 }
    );
  }

  const nameExt = file.name
    .split(".")
    .pop()
    ?.toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  const ext = nameExt && nameExt.length <= 5 ? nameExt : defaultExt;
  const pathname = `${getOwnerPrefix(auth.identity)}${crypto.randomUUID()}.${ext}`;

  try {
    const blob = await put(pathname, file, {
      access: "public",
      contentType: file.type,
    });

    return NextResponse.json(
      {
        url: blob.url,
        pathname: blob.pathname,
        contentType: blob.contentType,
        size: file.size,
      },
      { status: 201 }
    );
  } catch {
    return NextResponse.json(
      { error: "Failed to upload image to storage." },
      { status: 500 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await authenticateSpacetimeApiKey(req);
  if (!auth.ok) return auth.response;

  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return NextResponse.json(
      { error: "Blob storage is not configured." },
      { status: 500 }
    );
  }

  let rawUrls: unknown[] = [];
  const queryUrl = req.nextUrl.searchParams.get("url");

  if (queryUrl) {
    rawUrls = [queryUrl];
  } else {
    try {
      const body = (await req.json()) as { urls?: unknown };
      if (!Array.isArray(body.urls)) {
        return NextResponse.json(
          { error: "Request body must include a 'urls' array of image URLs." },
          { status: 400 }
        );
      }
      rawUrls = body.urls;
    } catch {
      return NextResponse.json(
        { error: "Provide a JSON body with { \"urls\": [...] } or a ?url=... query parameter." },
        { status: 400 }
      );
    }
  }

  const urls = rawUrls.filter((u): u is string => typeof u === "string" && u.trim().length > 0);
  if (urls.length === 0) {
    return NextResponse.json(
      { error: "At least one image URL is required." },
      { status: 400 }
    );
  }

  if (urls.length > MAX_DELETE_URLS) {
    return NextResponse.json(
      { error: `You can delete at most ${MAX_DELETE_URLS} images per request.` },
      { status: 400 }
    );
  }

  const ownerPrefix = getOwnerPrefix(auth.identity);
  const unowned = urls.filter((u) => !isOwnedBlobUrl(u, ownerPrefix));
  if (unowned.length > 0) {
    return NextResponse.json(
      { error: "One or more URLs do not belong to the authenticated account." },
      { status: 403 }
    );
  }

  try {
    await del(urls);
    return NextResponse.json({ deleted: urls.length, urls });
  } catch {
    return NextResponse.json(
      { error: "Failed to delete images from storage." },
      { status: 500 }
    );
  }
}
