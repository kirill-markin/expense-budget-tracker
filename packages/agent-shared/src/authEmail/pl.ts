import type { OtpEmailCopy } from "../authEmailCopy.js";

export const signInEmail = {
  subject: "Kod logowania do Nentaf",
  headline: "Aby zalogować się do Nentaf, wpisz poniższy kod:",
  expiry: "Kod wkrótce wygaśnie. Jeśli prośba o kod nie pochodzi od Ciebie, możesz zignorować tę wiadomość.",
} satisfies OtpEmailCopy;
