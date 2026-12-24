// Export pleine résolution de l'onglet Recolorer, hors du fil principal (l'onglet ne fige pas sur une grande image).
import { traiter, type Params } from "./recolorEngine";

self.onmessage = (e: MessageEvent<{ buf: ArrayBuffer; params: Params; masque: ArrayBuffer | null }>) => {
  const src = new Uint8ClampedArray(e.data.buf);
  const dst = new Uint8ClampedArray(src.length);
  traiter(src, dst, e.data.params, null, e.data.masque ? new Uint8Array(e.data.masque) : null);
  (self as unknown as Worker).postMessage({ buf: dst.buffer }, [dst.buffer]);
};
