import { getLocaleCookie } from "@/lib/localeCookie";
import { t } from "@/i18n/serverT";
import settingsStyles from "@/ui/settings/SettingsForm.module.css";

export const dynamic = "force-dynamic";

export default async function AccountDeletedPage() {
  const locale = await getLocaleCookie();

  return (
    <main className={`container ${settingsStyles.page}`} data-testid="account-deletion-receipt">
      <section className="panel">
        <h1 className="title">{t(locale, "accountDeletion.requested")}</h1>
        <p className={settingsStyles.accessText}>{t(locale, "accountDeletion.requestedDetail")}</p>
      </section>
    </main>
  );
}
