import { headers } from "next/headers";
import type { ReactNode } from "react";

import { I18nProvider } from "@/i18n/I18nProvider";
import { getMessages } from "@/i18n/serverT";
import { LOCALE_REGISTRY } from "@/lib/locale";
import { getLocaleCookie } from "@/lib/localeCookie";
import { getLowercaseCookie } from "@/lib/lowercaseCookie";
import { SYSTEM_THEME_INIT_SCRIPT } from "@/lib/theme";
import { getThemeCookie } from "@/lib/themeCookie";
import { LowercaseProvider } from "@/ui/LowercaseProvider";
import { ThemeProvider } from "@/ui/ThemeProvider";

import "../globals.css";

export { metadata, viewport } from "../documentMetadata";

// A separate root forces document navigation from the tracker to the deletion receipt.
export default async function PublicRootLayout({ children }: Readonly<{ children: ReactNode }>) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const locale = await getLocaleCookie();
  const theme = await getThemeCookie();
  const lowercase = await getLowercaseCookie();

  return (
    <html
      lang={LOCALE_REGISTRY[locale].tag}
      dir={LOCALE_REGISTRY[locale].direction}
      data-lowercase={String(lowercase)}
      data-theme={theme === "system" ? undefined : theme}
      suppressHydrationWarning
    >
      <head>
        {theme === "system" && (
          <script nonce={nonce} dangerouslySetInnerHTML={{ __html: SYSTEM_THEME_INIT_SCRIPT }} />
        )}
      </head>
      <body>
        <ThemeProvider initialPreference={theme} canPersist={false} canAdopt={false}>
          <LowercaseProvider initialLowercase={lowercase}>
            <I18nProvider locale={locale} messages={getMessages(locale)}>
              {children}
            </I18nProvider>
          </LowercaseProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
