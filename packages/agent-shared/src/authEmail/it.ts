import type { OtpEmailCopy } from "../authEmailCopy.js";

export const signInEmail = {
  subject: "Codice di accesso a Nentaf",
  headline: "Usa questo codice per accedere a Nentaf.",
  expiry: "Il codice scadrà tra poco. Se non l’hai richiesto, puoi ignorare questa email.",
} satisfies OtpEmailCopy;
