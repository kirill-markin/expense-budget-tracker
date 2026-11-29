import { headers } from "next/headers";

import { extractWorkspaceIdFromHeaders } from "@/server/userId";
import { ChatPanel } from "@/ui/chat";

import { loadTrackerFilteredModeSettings } from "../trackerFilteredModeSettings";
import { WorkspaceLoadError } from "../WorkspaceLoadError";

export default async function ChatPage() {
  if (await loadTrackerFilteredModeSettings() === null) return <WorkspaceLoadError />;

  const headersList = await headers();
  const workspaceId = extractWorkspaceIdFromHeaders(headersList);

  return (
    <main className="container" style={{ display: "flex", justifyContent: "center", blockSize: "100%", minBlockSize: 0 }}>
      <ChatPanel key={`fullscreen-${workspaceId}`} mode="fullscreen" workspaceId={workspaceId} />
    </main>
  );
}
