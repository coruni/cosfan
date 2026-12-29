import { sha256 } from '@noble/hashes/sha2.js';
import { meetsTarget } from '../lib/download-proof';

self.onmessage = ({ data: { id, difficulty } }) => {
  const encoder = new TextEncoder();
  for (let nonce = 0; ; nonce++) {
    if (meetsTarget(sha256(encoder.encode(id + ':' + nonce)), difficulty)) {
      self.postMessage(nonce);
      return;
    }
  }
};
