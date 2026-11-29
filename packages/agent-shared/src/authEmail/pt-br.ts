import type { OtpEmailCopy } from "../authEmailCopy.js";

export const signInEmail = {
  subject: "Seu código para entrar no Nentaf",
  headline: "Use este código para entrar no Nentaf:",
  expiry: "O código expira em breve. Se não solicitou o código, pode ignorar este e-mail.",
} satisfies OtpEmailCopy;
