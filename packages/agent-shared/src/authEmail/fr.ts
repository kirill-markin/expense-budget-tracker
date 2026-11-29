import type { OtpEmailCopy } from "../authEmailCopy.js";

export const signInEmail = {
  subject: "Votre code de connexion à Nentaf",
  headline: "Saisissez ce code pour vous connecter à Nentaf :",
  expiry: "Ce code expire bientôt. Si vous ne l’avez pas demandé, vous pouvez ignorer ce message.",
} satisfies OtpEmailCopy;
