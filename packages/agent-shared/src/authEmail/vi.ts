import type { OtpEmailCopy } from "../authEmailCopy.js";

export const signInEmail = {
  subject: "Mã đăng nhập Nentaf",
  headline: "Nhập mã sau để đăng nhập vào Nentaf:",
  expiry: "Mã này sắp hết hạn. Bạn có thể bỏ qua email này nếu không yêu cầu mã.",
} satisfies OtpEmailCopy;
