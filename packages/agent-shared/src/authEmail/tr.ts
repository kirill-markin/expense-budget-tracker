import type { OtpEmailCopy } from "../authEmailCopy.js";

export const signInEmail = {
  subject: "Nentaf oturum açma kodunuz",
  headline: "Nentaf’ta oturum açmak için bu kodu kullanın:",
  expiry: "Bu kodun süresi kısa süre içinde dolacak. Kodu siz istemediyseniz bu e-postayı dikkate almayabilirsiniz.",
} satisfies OtpEmailCopy;
