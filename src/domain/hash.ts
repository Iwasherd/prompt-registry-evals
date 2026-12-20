import { createHash } from 'node:crypto';

/** Lowercase hex sha256 of the UTF-8 text. */
export function promptSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The 12-hex-char short form used in labels and quality events. */
export function sha12(sha256Hex: string): string {
  return sha256Hex.slice(0, 12);
}
