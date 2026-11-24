import { useMemo, useState } from "react";
import { thumbHashToDataURL } from "thumbhash";

interface ThumbImageProps {
  src: string;
  alt: string;
  thumbhash?: string | null;
}

function decodeThumbHashSafe(b64: string | null | undefined): string | undefined {
  if (!b64) return undefined;
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return thumbHashToDataURL(bytes);
  } catch {
    return undefined;
  }
}

export function ThumbImage({ src, alt, thumbhash }: ThumbImageProps) {
  const [loaded, setLoaded] = useState(false);
  const placeholder = useMemo(() => decodeThumbHashSafe(thumbhash), [thumbhash]);

  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        position: "relative",
        backgroundImage: placeholder ? `url(${placeholder})` : undefined,
        backgroundSize: "cover",
        backgroundPosition: "center",
      }}
    >
      {src && <img
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        onLoad={() => setLoaded(true)}
        style={{
          opacity: loaded || !placeholder ? 1 : 0,
          transition: "opacity 0.22s ease",
        }}
      />}
    </div>
  );
}
