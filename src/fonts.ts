import bricolage from "../fonts/bricolage.ttf";
import dmMono from "../fonts/dm-mono.ttf";
import instrument from "../fonts/instrument.ttf";

const FONTS: Record<string, ArrayBuffer> = {
  "/fonts/bricolage.ttf": bricolage,
  "/fonts/dm-mono.ttf": dmMono,
  "/fonts/instrument.ttf": instrument,
};

export function fontResponse(path: string): Response | null {
  const data = FONTS[path];
  if (!data) return null;
  return new Response(data, {
    headers: {
      "content-type": "font/ttf",
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    },
  });
}
