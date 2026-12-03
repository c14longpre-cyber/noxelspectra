// Export pleine résolution de l'onglet Recolorer, hors du fil principal (l'onglet ne fige pas sur une grande image).
import { recolorer, type Methode, type Regle } from "./recolorEngine";

self.onmessage = (e: MessageEvent<{ buf: ArrayBuffer; regles: Regle[]; methode: Methode }>) => {
  const src = new Uint8ClampedArray(e.data.buf);
  const dst = new Uint8ClampedArray(src.length);
  recolorer(src, dst, e.data.regles, e.data.methode);
  (self as unknown as Worker).postMessage({ buf: dst.buffer }, [dst.buffer]);
};
