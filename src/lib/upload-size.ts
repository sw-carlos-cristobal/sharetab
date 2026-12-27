/**
 * Whether a file is over the server's limit (`maxSizeMb` of `guest.getUploadStatus`). False when the
 * limit isn't known: the server still checks. Pages ask before uploading, because a proxy in front of
 * ShareTab may never pass on the refusal of a request the browser is still sending (#569).
 */
export function isOverUploadLimit(file: { size: number }, maxSizeMb: number | undefined): maxSizeMb is number {
  return maxSizeMb !== undefined && file.size > maxSizeMb * 1024 * 1024;
}
