/** The picture a drop's collectibles show, and the metadata address that names it. */
export interface Picture {
  /** The metadata address every collectible of the drop carries. */
  uri: string;
  image: string;
}

/** A metadata file is a few hundred bytes of JSON; anything much longer is not one. */
export const MAX_METADATA_BYTES = 65_536;

// The picture's address is written into a Content-Security-Policy header, so it may hold
// only characters that cannot end or extend a source there: no space, quote, comma or semicolon.
const PLAIN_HTTPS = /^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._~-]+)+$/;

/**
 * The picture named by a drop's metadata file, or null when the page should show none.
 *
 * The page loads a picture from one place only: the folder the drop's own
 * metadata file is in. A metadata file that names a picture anywhere else, or
 * that cannot be read, gives no picture.
 */
export async function pictureAt(uri: string, read: (url: string) => Promise<string>): Promise<Picture | null> {
  if (!PLAIN_HTTPS.test(uri)) return null;
  let image: unknown;
  try {
    image = (JSON.parse(await read(uri)) as { image?: unknown } | null)?.image;
  } catch {
    return null;
  }
  if (typeof image !== "string" || !PLAIN_HTTPS.test(image)) return null;
  const folder = uri.slice(0, uri.lastIndexOf("/") + 1);
  return image.startsWith(folder) ? { uri, image } : null;
}

/** Fetch a small text file, following no redirect and waiting at most five seconds. */
export async function readText(url: string): Promise<string> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`status ${response.status}`);
  const text = await response.text();
  if (text.length > MAX_METADATA_BYTES) throw new Error("too long to be a metadata file");
  return text;
}
