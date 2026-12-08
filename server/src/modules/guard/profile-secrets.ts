// A Laptop profile's Application key, sealed at rest (Guard Local spec #562, story 1; #807). The pair is sealed with
// AES-256-GCM under WARDEN_PROFILE_SECRETS_KEY (Config.profileSecretsKey), with a fresh 12-byte IV per seal and the
// Team id and the profile id as additional data, so a sealed pair copied onto another profile's row, or another
// Team's, doesn't open. What's stored is IV, then auth tag, then ciphertext. No dashboard answer ever carries it; it's
// opened only for a Company device's `GET /api/v1/device/profile` (#1093).
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { ApplicationKey } from "@warden/contracts";

// Where a sealed pair belongs: the Team and the Laptop profile whose row holds it.
export type SealedAt = { team: string; profile: string };

const CIPHER = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;

// The additional data: both ids as a JSON array, so no two (team, profile) pairs share one encoding.
const additionalData = (at: SealedAt) => Buffer.from(JSON.stringify([at.team, at.profile]), "utf8");

export const sealApplicationKey = (key: Buffer, at: SealedAt, pair: ApplicationKey): Buffer => {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(CIPHER, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(additionalData(at));
  const plain = Buffer.from(
    JSON.stringify({ publicKey: pair.publicKey, secretKey: pair.secretKey }),
    "utf8",
  );
  const sealed = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]);
};

// Throws when the key, the Team, the profile or a byte of the sealed pair is wrong.
export const openApplicationKey = (key: Buffer, at: SealedAt, sealed: Buffer): ApplicationKey => {
  if (sealed.length < IV_BYTES + TAG_BYTES)
    throw new Error("A sealed Application key is too short");
  const decipher = createDecipheriv(CIPHER, key, sealed.subarray(0, IV_BYTES), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(additionalData(at));
  decipher.setAuthTag(sealed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  const plain = Buffer.concat([
    decipher.update(sealed.subarray(IV_BYTES + TAG_BYTES)),
    decipher.final(),
  ]);
  const { publicKey, secretKey } = JSON.parse(plain.toString("utf8")) as ApplicationKey;
  return { publicKey, secretKey };
};
