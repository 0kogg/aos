const ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Generate a lexicographically sortable ULID (48-bit ms timestamp + 80 bits random). */
export function ulid(now = Date.now()): string {
  let time = Math.max(0, Math.floor(now));
  const timeChars = new Array<string>(10);
  for (let i = 9; i >= 0; i--) {
    timeChars[i] = ENCODING[time % 32];
    time = Math.floor(time / 32);
  }

  const random = new Uint8Array(16);
  crypto.getRandomValues(random);
  let randomChars = "";
  for (let i = 0; i < 16; i++) {
    randomChars += ENCODING[random[i] & 31];
  }
  return timeChars.join("") + randomChars;
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}
