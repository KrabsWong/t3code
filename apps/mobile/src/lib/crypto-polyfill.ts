import { getRandomValues } from "expo-crypto";

// Hermes does not expose globalThis.crypto.getRandomValues natively; @t3tools/shared/e2ee needs it.
const g = globalThis as unknown as {
  crypto?: { getRandomValues?: typeof getRandomValues };
};
if (typeof g.crypto !== "object" || g.crypto === null) {
  g.crypto = { getRandomValues };
} else if (typeof g.crypto.getRandomValues !== "function") {
  g.crypto.getRandomValues = getRandomValues;
}
