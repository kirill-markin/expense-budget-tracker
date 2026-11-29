import { makeFetchTransport } from "@sentry/nextjs";

import { initNextBrowserSentry } from "./sentryBrowser";
import { readBrowserSentryConfig } from "./sentryBrowserConfig";

const config = readBrowserSentryConfig();
if (config) initNextBrowserSentry(config, window.location.origin, makeFetchTransport);
