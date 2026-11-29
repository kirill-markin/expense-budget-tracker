import type { OtpEmailCopy } from "../authEmailCopy.js";

export const signInEmail = {
  subject: "Kode untuk masuk ke Nentaf",
  headline: "Gunakan kode ini untuk masuk ke Nentaf:",
  expiry: "Kode ini akan segera kedaluwarsa. Jika Anda tidak meminta kode ini, Anda dapat mengabaikan email ini.",
} satisfies OtpEmailCopy;
