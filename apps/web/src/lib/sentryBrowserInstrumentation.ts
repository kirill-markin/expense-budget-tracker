import { initNextBrowserSentry } from "./sentryBrowser";
import { makeSentryBrowserChatTransport } from "./sentryBrowserChatTransport";
import { readBrowserSentryConfig } from "./sentryBrowserConfig";

const config = readBrowserSentryConfig();
if (config) initNextBrowserSentry(config, window, makeSentryBrowserChatTransport(config));
