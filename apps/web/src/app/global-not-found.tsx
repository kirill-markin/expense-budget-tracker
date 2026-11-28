import type { ReactElement } from "react";

import PublicRootLayout from "./(public)/layout";

export { metadata, viewport } from "./documentMetadata";

export default function GlobalNotFound(): ReactElement {
  return (
    <PublicRootLayout>
      <main className="container">
        <section className="panel" lang="en">
          <h1 className="title">404</h1>
          <p>This page could not be found.</p>
          <a href="/">Return to the app</a>
        </section>
      </main>
    </PublicRootLayout>
  );
}
