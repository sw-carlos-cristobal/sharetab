/**
 * The largest receipt photo ShareTab accepts, in MB (MAX_UPLOAD_SIZE_MB). `/api/upload` enforces it,
 * and `guest.getUploadStatus` tells the pages, which check a photo before sending it (#569).
 *
 * Falls back to 10 MB when the variable is unset, not a number or not positive: a NaN limit would
 * make every size comparison false and turn the check off.
 */
export function maxUploadSizeMb(): number {
  const parsed = parseInt(process.env.MAX_UPLOAD_SIZE_MB ?? '10', 10);
  return parsed > 0 ? parsed : 10;
}
