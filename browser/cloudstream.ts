// Collect a download into one Uint8Array, reporting byte progress.
//
// Shared by every connector: Mega's events feed byteCollector directly, the REST
// ones (Drive, OneDrive, Dropbox) read a fetch Response through streamToBytes.
// Each must report progress — a silent multi-hundred-megabyte transfer is
// exactly what the UI must not do.

type Progress = (loaded: number, total: number) => void;

/** Preallocates to the known size (0 = unknown) and clamps writes, so peak
 *  memory is 1x the file (matters on a phone) rather than 2x from concatenating
 *  chunks, and a size mismatch can never overflow the buffer. */
export function byteCollector(total: number, onProgress?: Progress) {
  const buf = total > 0 ? new Uint8Array(total) : null;
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  return {
    add(chunk: Uint8Array): void {
      if (buf) {
        const c = loaded + chunk.length > total ? chunk.subarray(0, total - loaded) : chunk;
        buf.set(c, loaded);
        loaded += c.length;
      } else {
        chunks.push(chunk);
        loaded += chunk.length;
      }
      onProgress?.(loaded, total || loaded);
    },
    bytes(): Uint8Array {
      if (buf) return loaded === total ? buf : buf.subarray(0, loaded);
      const bytes = new Uint8Array(loaded);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.length;
      }
      return bytes;
    },
  };
}

export async function streamToBytes(
  res: Response,
  declaredSize: number,
  onProgress?: Progress,
): Promise<Uint8Array> {
  const total = Number(res.headers.get("content-length") ?? 0) || declaredSize;
  if (!res.body) return new Uint8Array(await res.arrayBuffer());

  const out = byteCollector(total, onProgress);
  const reader = res.body.getReader();
  onProgress?.(0, total);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out.add(value);
  }
  return out.bytes();
}
