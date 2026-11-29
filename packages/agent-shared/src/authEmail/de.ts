import type { OtpEmailCopy } from "../authEmailCopy.js";

export const signInEmail = {
  subject: "Dein Anmeldecode für Nentaf",
  headline: "Gib diesen Code ein, um dich bei Nentaf anzumelden:",
  expiry: "Dieser Code läuft in Kürze ab. Wenn du ihn nicht angefordert hast, kannst du diese E-Mail ignorieren.",
} satisfies OtpEmailCopy;
