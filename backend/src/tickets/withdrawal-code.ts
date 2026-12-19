import { randomInt } from 'node:crypto';

// Without I, O, 0 or 1, so it can be read out or copied without mistakes.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const LENGTH = 6;

// The code of a withdrawal, the buyer's receipt: ARR-7K2M9Q.
export function withdrawalCode() {
  let code = '';
  for (let i = 0; i < LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return `ARR-${code}`;
}
